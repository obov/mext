import { createHmac, randomBytes } from "node:crypto"
import { isIP } from "node:net"
import { httpServerOptions, mcpDeclarations, projectVersion, resolveCommandsDir, startApp, type MextConfig } from "../config.ts"
import { MextBuildError } from "../errors.ts"
import type { DeliveryWorker } from "../events/worker.ts"
import { memoryEventStore } from "../events/store.ts"
import { createInspector, type CallRecord, type Inspector } from "../inspect/inspector.ts"
import { resolveProfile, ProfileUnavailableError, type Profile, type ProfileSet } from "../inspect/profiles.ts"
import { createMcpFetchHandler, type McpFetchHandler } from "../mcp/http.ts"
import { memoryState } from "../state.ts"
import { createRemoteClient, isRecord, RemoteRpcError, RemoteUnauthorizedError, type RemoteClient } from "../remote/client.ts"
import type { Registry } from "../registry.ts"
import { loadRegistry } from "../scan.ts"
import type { TestItem, TestStep } from "./test.ts"

/**
 * mext test 의 events 단계 (specs/extensions.md §6 '5. events'). 이 프로젝트의 서버를 프로세스 안에서 띄우고 가상 callback 호스트를 붙인다
 * (네트워크 · 터널 없음: 서버의 callback 요청 = 주입 fetch, 이름 해석 = 주입 resolve 가 공개 IP).
 * 주체 A · B 가 구독 (challenge 응답) → A 로 이벤트를 일으키는 명령어 실행 → A 의 callback 수신 (Standard Webhooks 서명 검증) · B 미수신 (격리).
 * 판정 = received (callback 2xx) 까지. 실서버 · 실호스트 실측을 대체하지 않는다
 */

/** 가상 callback 호스트 이름 해석 결과 (공개 IP. 연결하지 않는다: 요청은 주입 fetch 로 간다) */
const VIRTUAL_ADDRESS = "93.184.216.34"
/** in-process 서버 주소 (Host 검사 = loopback) */
const IN_PROCESS_URL = "http://127.0.0.1/mcp"
/** A 의 callback 수신을 기다리는 상한 */
const DELIVERY_WAIT_MS = 5_000
/** Standard Webhooks 시각 허용 범위 (초) */
const TIMESTAMP_TOLERANCE_S = 300
/** 이벤트 구독 오류: Forbidden = 서버가 정한 경계 (거부) */
const FORBIDDEN = -32024

export interface EventsStepInput {
  cwd: string
  config: MextConfig
  profiles: ProfileSet
  env: Record<string, string | undefined>
  /** --events-as <a>,<b>. 없음 = A = primary · B = A 가 아닌 첫 토큰 프로필 (값 있음) */
  subjects?: readonly [string, string]
  /** --as (없음 = 프로필 파일 default) */
  primary: string
  /** 시험 주입 (공개 아님): 서버 → 가상 호스트 요청 경로 */
  intercept?: (send: typeof fetch) => typeof fetch
  /** 시험 주입: 수신 대기 상한 (ms) */
  waitMs?: number
}

export function eventsSkipped(reason: string): TestStep {
  return { name: "events", status: "skip", items: [{ status: "info", message: reason }] }
}

export async function eventsStep(input: EventsStepInput): Promise<TestStep> {
  const { config, env } = input
  const mcp = config.events?.mcp
  if (mcp === undefined) return eventsSkipped("no events.mcp in mext.config.ts")
  const chosen = chooseSubjects(input.profiles, input.subjects, input.primary, env)
  if ("skip" in chosen) return eventsSkipped(chosen.skip)
  const [a, b] = chosen.subjects
  let registry: Registry
  try {
    registry = await loadRegistry(resolveCommandsDir(input.cwd, config), { features: config.features })
  } catch (error) {
    if (!(error instanceof MextBuildError)) throw error
    return eventsSkipped("commands failed to load (see artifacts)")
  }
  const items: TestItem[] = []
  const plans: { event: string; command: string; example: Record<string, unknown> }[] = []
  for (const def of mcp.expose) {
    const trigger = triggerOf(registry, def.name)
    if (trigger === undefined) items.push({ status: "info", message: `${def.name}: no command declares it with examples (nothing to trigger)` })
    else if (requiredArguments(def)) items.push({ status: "info", message: `${def.name}: subscription arguments are required (not checked)` })
    else plans.push({ event: def.name, ...trigger })
  }
  if (plans.length === 0) return { name: "events", status: "skip", items }

  const host = virtualHost(callbackHost(mcp.callbackHosts))
  let worker: DeliveryWorker | undefined
  // 서버의 events 보고 (전달 실패 · hook 예외) = stderr 대신 모아서 미수신 항목에 붙인다
  const reports: string[] = []
  const { maxBodyBytes } = httpServerOptions(config)
  const declarations = withoutAudit(mcpDeclarations(config, env, projectVersion(input.cwd)))
  const started = await startApp(config, "http", () => {})
  let handler: McpFetchHandler | undefined
  let inspector: Inspector | undefined
  try {
    handler = createMcpFetchHandler({
      registry,
      ...(started.app ? { app: started.app } : {}),
      ...(config.auth ? { auth: config.auth } : {}),
      ...(config.tools ? { tools: config.tools } : {}),
      ...declarations,
      // state = 이 실행의 메모리 (callback 검증 캐시 · settings 를 프로젝트 영속 · 공유 state 에 쓰지 않고, 이전 실행의 검증 캐시로 challenge 를 건너뛰지 않게)
      ...(declarations.state !== undefined ? { state: memoryState() } : {}),
      // 시험 구독 · 이벤트 = 이 실행의 메모리 store (프로젝트 공유 store 의 다른 worker 가 가상 URL 로 보내지 않게)
      events: { ...config.events, store: memoryEventStore(), onerror: (error) => void reports.push(describeReport(error)) },
      eventsRuntime: {
        fetch: input.intercept ? input.intercept(host.fetch) : host.fetch,
        resolve: async () => [VIRTUAL_ADDRESS],
        worker: (w) => void (worker = w),
      },
      // Host · Origin 은 in-process 주소 (loopback) 기준. 본문 상한만 프로젝트 값
      server: { ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}) },
    })
    const mcpHandler = handler
    const inProcess: typeof fetch = (url, init) => mcpHandler.fetch(new Request(url, init))
    inspector = createInspector({ url: IN_PROCESS_URL, profiles: input.profiles, env, fetch: inProcess })
    const clients = new Map([a, b].map((p) => [p.name, subjectClient(p, env, inProcess)]))
    for (const plan of plans) items.push(...(await scenario(plan, a.name, b.name, clients, host, inspector, () => worker, input.waitMs ?? DELIVERY_WAIT_MS, reports)))
  } finally {
    inspector?.close()
    await handler?.close()
    await started.close()
  }
  return { name: "events", status: statusOf(items), items }
}

type Chosen = { subjects: [Profile, Profile] } | { skip: string }

/** 주체 A · B. 토큰 없음 · 값 없음 = 미검증 (skip) */
function chooseSubjects(set: ProfileSet, subjects: readonly [string, string] | undefined, primary: string, env: Record<string, string | undefined>): Chosen {
  const find = (name: string) => set.profiles.find((p) => p.name === name)!
  const a = find(subjects?.[0] ?? primary)
  const problem = (p: Profile): string | undefined => {
    if (!hasCredentials(p)) return `profile ${p.name} has no token: not verified (subscriptions need an authenticated subject)`
    try {
      resolveProfile(p, env)
      return undefined
    } catch (error) {
      if (error instanceof ProfileUnavailableError) return `profile ${p.name} needs ${error.missing.join(", ")}: not verified`
      throw error
    }
  }
  const aProblem = problem(a)
  if (aProblem) return { skip: aProblem }
  if (subjects !== undefined) {
    const b = find(subjects[1])
    const bProblem = problem(b)
    return bProblem ? { skip: bProblem } : { subjects: [a, b] }
  }
  const others = set.profiles.filter((p) => p.name !== a.name && hasCredentials(p))
  const b = others.find((p) => problem(p) === undefined)
  if (b !== undefined) return { subjects: [a, b] }
  if (others.length > 0) return { skip: `${problem(others[0]!)} (second subject; or --events-as <a>,<b>)` }
  return { skip: "needs a second profile with a token: not verified (inspect/profiles.json, --events-as <a>,<b>)" }
}

function hasCredentials(profile: Profile): boolean {
  return profile.token !== undefined || Object.keys(profile.headers).length > 0
}

/** 이벤트를 일으키는 명령어 = 그 이벤트를 선언하고 examples 가 있는 첫 명령어 (Registry 순서) · 첫 예시 */
function triggerOf(registry: Registry, event: string): { command: string; example: Record<string, unknown> } | undefined {
  for (const entry of registry.commands.values()) {
    const example = entry.command.examples[0]
    if (entry.eventSchemas?.[event] !== undefined && isRecord(example)) return { command: entry.id, example }
  }
  return undefined
}

function requiredArguments(def: { arguments?: { safeParse(value: unknown): { success: boolean } } }): boolean {
  return def.arguments !== undefined && !def.arguments.safeParse({}).success
}

/** 가상 callback URL 의 호스트 = callbackHosts 의 첫 이름 (IP 리터럴이 아닌 것, 없으면 첫 항목). allowlist 정확 일치 */
function callbackHost(hosts: readonly string[]): string {
  return hosts.find((h) => isIP(h.replace(/^\[|\]$/g, "")) === 0) ?? hosts[0]!
}

function withoutAudit<T extends { audit?: unknown }>(declarations: T): Omit<T, "audit"> {
  const { audit: _audit, ...rest } = declarations
  return rest
}

/** 주체의 JSON-RPC 클라이언트 (프로필 토큰 · 헤더 · clientInfo, events/* = Mcp-Name) */
function subjectClient(profile: Profile, env: Record<string, string | undefined>, send: typeof fetch): RemoteClient {
  const resolved = resolveProfile(profile, env)
  const fetchWith: typeof fetch = (url, init) => {
    const headers = new Headers(init?.headers)
    for (const [name, value] of Object.entries(resolved.headers)) headers.set(name, value)
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { params?: { name?: unknown } }) : undefined
    if (typeof body?.params?.name === "string") headers.set("Mcp-Name", body.params.name)
    return send(url, { ...init, headers })
  }
  return createRemoteClient({ url: IN_PROCESS_URL, fetch: fetchWith, token: () => resolved.token, ...(profile.clientInfo ? { clientInfo: profile.clientInfo } : {}) })
}

interface Received {
  subject: string
  /** 구독한 이벤트 (URL 단위) */
  event: string
  kind: "verification" | "event"
  /** 본문 name (이벤트 전달) */
  name?: string
}

/** 가상 callback 호스트: URL 경로 = (주체, 이벤트), secret = 그 구독에 보낸 값. 서명 · 시각 검증, challenge 응답 */
function virtualHost(hostname: string) {
  const subjects = new Map<string, { subject: string; event: string; secret: string }>()
  const received: Received[] = []
  const problems: { subject: string; event: string; kind: Received["kind"]; problem: string }[] = []
  const urlOf = (subject: string, event: string) => `https://${hostname}/mext-test/${encodeURIComponent(subject)}/${encodeURIComponent(event)}`
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString()
    const headers = new Headers(init?.headers)
    const body = typeof init?.body === "string" ? init.body : ""
    const target = subjects.get(url)
    if (target === undefined) return new Response(null, { status: 404 })
    let json: Record<string, unknown> | undefined
    try {
      const value: unknown = JSON.parse(body)
      json = isRecord(value) ? value : undefined
    } catch {
      json = undefined
    }
    const kind: Received["kind"] = json?.type === "verification" ? "verification" : "event"
    const problem = signatureProblem(target.secret, headers, body)
    if (problem !== undefined) {
      problems.push({ subject: target.subject, event: target.event, kind, problem })
      return new Response(null, { status: 401 })
    }
    if (kind === "verification") {
      received.push({ subject: target.subject, event: target.event, kind })
      return Response.json({ challenge: json?.challenge })
    }
    received.push({ subject: target.subject, event: target.event, kind, ...(typeof json?.name === "string" ? { name: json.name } : {}) })
    return new Response(null, { status: 204 })
  }
  return {
    fetch,
    received,
    problems,
    /** (주체, 이벤트) 의 callback URL · 새 secret 등록 */
    register(subject: string, event: string): { url: string; secret: string } {
      const secret = `whsec_${randomBytes(32).toString("base64")}`
      subjects.set(urlOf(subject, event), { subject, event, secret })
      return { url: urlOf(subject, event), secret }
    },
  }
}

/** Standard Webhooks 검증 (수신기 쪽): webhook-id · webhook-timestamp (±5분) · webhook-signature v1 */
function signatureProblem(secret: string, headers: Headers, body: string): string | undefined {
  const id = headers.get("webhook-id")
  const timestamp = headers.get("webhook-timestamp")
  const signature = headers.get("webhook-signature")
  if (!id || !timestamp || !signature) return "missing webhook-id · webhook-timestamp · webhook-signature"
  if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > TIMESTAMP_TOLERANCE_S) return "webhook-timestamp outside 5 minutes"
  const key = Buffer.from(secret.slice("whsec_".length), "base64")
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")
  return signature.split(" ").includes(`v1,${expected}`) ? undefined : "signature mismatch"
}

async function scenario(
  plan: { event: string; command: string; example: Record<string, unknown> },
  a: string,
  b: string,
  clients: ReadonlyMap<string, RemoteClient>,
  host: ReturnType<typeof virtualHost>,
  inspector: ReturnType<typeof createInspector>,
  worker: () => DeliveryWorker | undefined,
  waitMs: number,
  reports: readonly string[],
): Promise<TestItem[]> {
  const { event } = plan
  const items: TestItem[] = []
  const problemsOf = (subject: string, kind: Received["kind"]) => host.problems.filter((p) => p.subject === subject && p.event === event && p.kind === kind)
  const challenged = (subject: string) => host.received.some((r) => r.subject === subject && r.event === event && r.kind === "verification")
  // 1. 구독 (둘 다). challenge 응답 = 가상 호스트가 서명 검증 후 echo
  const subscribed = new Set<string>()
  for (const subject of [a, b]) {
    const { url, secret } = host.register(subject, event)
    const outcome = await subscribe(clients.get(subject)!, { name: event, arguments: {}, delivery: { mode: "webhook", url, secret }, cursor: null })
    const bad = problemsOf(subject, "verification")
    if (bad.length > 0) items.push({ status: "fail", message: `${event}: subscribe as ${subject}: verification request ${bad[0]!.problem}` })
    else if (outcome.ok && !challenged(subject)) items.push({ status: "fail", message: `${event}: subscribe as ${subject}: subscribed without a verification request` })
    else if (outcome.ok) {
      subscribed.add(subject)
      items.push({ status: "pass", message: `${event}: subscribe as ${subject}: challenge answered (signature ok)` })
    } else items.push({ status: outcome.rejected ? "warn" : "fail", message: `${event}: subscribe as ${subject}: ${outcome.message}${outcome.rejected ? " (rejected by the server; not verified)" : ""}` })
  }
  if (!subscribed.has(a)) return items
  // 2. A 로 이벤트 발행 (명령어 실행, 실서버 경로)
  const label = `${plan.command} ${JSON.stringify(plan.example)} as ${a}`
  const record = await inspector.call(plan.command, plan.example, { profile: a })
  if (!record.ok) {
    items.push(triggerError(record, `${event}: ${label}`))
    return items
  }
  // 3. 전달: worker 를 돌려 A 의 수신 (2xx) 까지, 그 뒤 한 번 더 (같은 fan-out 의 B 전달 마무리)
  const deliveredTo = (subject: string) => host.received.some((r) => r.subject === subject && r.event === event && r.kind === "event")
  const deadline = Date.now() + waitMs
  while (!deliveredTo(a) && problemsOf(a, "event").length === 0 && Date.now() < deadline) {
    await worker()?.tick()
    if (!deliveredTo(a)) await new Promise((resolve) => setTimeout(resolve, 20))
  }
  await worker()?.tick()
  const badA = problemsOf(a, "event")
  if (badA.length > 0) items.push({ status: "fail", message: `${event}: ${label}: callback to ${a}: ${badA[0]!.problem}` })
  else if (deliveredTo(a)) items.push({ status: "pass", message: `${event}: ${label}: ${a} received it (signature ok, 2xx)` })
  else {
    const why = reports.find((r) => r.includes(event))
    items.push({ status: "fail", message: `${event}: ${label}: ${a} did not receive it within ${waitMs / 1000}s${why ? ` (server: ${why})` : ""}` })
  }
  // 4. 격리: B 는 A 의 이벤트를 받지 않는다 (canReceive)
  if (subscribed.has(b)) {
    const leaked = deliveredTo(b) || problemsOf(b, "event").length > 0
    items.push(
      leaked
        ? { status: "fail", message: `${event}: ${b} received ${a}'s event (canReceive lets another subject receive it)` }
        : { status: "pass", message: `${event}: ${b} did not receive ${a}'s event (canReceive)` },
    )
  }
  return items
}

async function subscribe(client: RemoteClient, params: Record<string, unknown>): Promise<{ ok: true } | { ok: false; rejected: boolean; message: string }> {
  try {
    await client.request("events/subscribe", params)
    return { ok: true }
  } catch (error) {
    if (error instanceof RemoteRpcError) {
      const reason = isRecord(error.data) && typeof error.data.reason === "string" ? ` (${error.data.reason})` : ""
      return { ok: false, rejected: error.code === FORBIDDEN, message: `${error.code} ${error.message}${reason}` }
    }
    if (error instanceof RemoteUnauthorizedError) return { ok: false, rejected: true, message: `401 ${error.message}` }
    return { ok: false, rejected: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/** 발행 명령어 실패: 거부 = warn (미검증) · 그 외 = fail */
function triggerError(record: CallRecord, label: string): TestItem {
  const code = record.error?.code ?? "ERROR"
  const rejected = ["UNAUTHENTICATED", "PERMISSION_DENIED", "APPROVAL_REQUIRED", "INPUT_UNAVAILABLE", "INPUT_DECLINED", "RATE_LIMITED"].includes(code)
  return { status: rejected ? "warn" : "fail", code, message: `${label}: ${code}${rejected ? " (rejected by the server; not verified)" : ""}: ${record.error?.message ?? ""}` }
}

/** onerror 값 → 한 줄 (원인 포함, 접두 "mext: mcp events: " 제외) */
function describeReport(error: unknown): string {
  const message = error instanceof Error ? `${error.message}${error.cause instanceof Error ? ` (${error.cause.message})` : ""}` : String(error)
  return message.replace(/^mext: mcp events: /, "")
}

function statusOf(items: readonly TestItem[]): TestStep["status"] {
  if (items.some((i) => i.status === "fail")) return "fail"
  if (items.some((i) => i.status === "warn")) return "warn"
  if (!items.some((i) => i.status === "pass")) return "skip"
  return "pass"
}
