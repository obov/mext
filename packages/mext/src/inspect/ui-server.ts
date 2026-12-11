import { randomBytes, timingSafeEqual } from "node:crypto"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { join, resolve } from "node:path"
import type { AuditEvent } from "../audit.ts"
import type { EventObservation } from "../events/observe.ts"
import { CallError } from "../client/typed.ts"
import type { CommandInfo, CommandList, InputAnswer, InputRequestInfo } from "../client/types.ts"
import type { RemoteTool } from "../remote/client.ts"
import { advertisedSettings } from "../settings.ts"
import { OPENAI_UI_META_KEY } from "../ui.ts"
import { VERSION } from "../version-constant.ts"
import type { AgentClient } from "./agent.ts"
import { isViewTool, readViewResource, resourceWarnings } from "./app.ts"
import { startSandboxServer, viewCsp, type SandboxServer, type UiApps } from "./apps.ts"
import { permissionsAllow } from "./apps-sandbox.ts"
import { InspectUsageError, orderedBody, toolResultOf, type ErrorBody, type InspectCallOptions, type Inspector, type InspectorEvent, type InspectTarget } from "./inspector.ts"
import { INSPECT_DIR } from "./profiles.ts"
import { appendStep, listErrorBody, loadScenario, runScenario, ScenarioFileError, SCENARIOS_DIR, stepFromRecord } from "./scenario.ts"

/**
 * 웹 UI 의 중계 서버 (specs/inspector.md §5). 페이지 하나 (ui.html) 와 /api 를 127.0.0.1 에서만 제공한다.
 * 브라우저는 대상 서버를 직접 호출하지 않는다: 호출은 이 프로세스의 Inspector 가 보낸다 (프로필의 토큰은 브라우저로 가지 않는다).
 * 보호 = Host 검사 (DNS rebinding) · Origin 검사 · 페이지에 심은 세션 토큰 헤더.
 * 대상에 화면 명령어가 있으면 (apps) Apps 패널 스크립트 · sandbox 포트를 더한다 (specs/apps.md §10). 없으면 페이지 · 포트가 지금과 같다
 */

export const UI_DEFAULT_PORT = 4747
/** 세션 토큰 헤더 */
export const UI_TOKEN_HEADER = "x-mext-inspect"
const UI_HOST = "127.0.0.1"
const MAX_BODY = 1024 * 1024
const KEEPALIVE_MS = 15_000
/** GET /api/audit 의 마지막 seq 헤더 (specs/inspector.md §6 seq) */
const UI_AUDIT_SEQ_HEADER = "x-mext-audit-seq"
/** GET /api/deliveries 의 마지막 seq 헤더 (specs/inspector.md §6.1 seq) */
const UI_EVENTS_SEQ_HEADER = "x-mext-events-seq"
/** seq 를 붙여 보관하는 감사 이벤트 · 관측 레코드 수 (Inspector 보관 상한과 같다) */
const AUDIT_KEEP = 500
/** inspect/scenarios 안의 파일 이름만 (경로 구분자 · 상위 폴더 없음) */
const SCENARIO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/

export interface UiServerOptions {
  inspector: Inspector
  target: InspectTarget
  /** 프로젝트 루트 (inspect/scenarios 의 기준) */
  cwd: string
  /** 기본 4747. 0 = 빈 포트 */
  port?: number
  /** 감사 이벤트를 받을 수 없는 이유 (Inspector 에 감사 출처가 없을 때 화면에 표시) */
  auditReason?: string
  /** 이벤트 관측 출처가 없을 때의 이유 (§6.1). 웹 UI 이벤트 탭 "사용 불가" */
  eventsReason?: string
  /** 시나리오의 agent 단계가 지시할 에이전트 (§7). 없음 = agent 단계 실패 (AGENT_UNAVAILABLE). close 는 만든 쪽이 한다 */
  agent?: AgentClient
  /** Apps 패널 (prepareApps). 없음 = 대상에 화면 명령어 없음 */
  apps?: UiApps
  /** sandbox 포트. 기본 = 페이지 포트 + 1 (페이지 포트 0 = 빈 포트) */
  sandboxPort?: number
}

export interface UiServer {
  /** http://127.0.0.1:<port>/ */
  url: string
  port: number
  /** /api 요청의 X-Mext-Inspect 값 (페이지에 심는 값. 테스트용으로 노출) */
  token: string
  /** Apps 패널이 켜졌을 때의 sandbox 출처 (http://127.0.0.1:<port>) */
  sandbox?: { origin: string; port: number }
  close(): Promise<void>
}

class HttpError extends Error {
  readonly status: number
  readonly body: Record<string, unknown>
  constructor(status: number, message: string, body: Record<string, unknown> = {}) {
    super(message)
    this.status = status
    this.body = { code: status === 404 ? "NOT_FOUND" : "BAD_REQUEST", message, ...body }
  }
}

/** 호출 스트림이 호출에 넘기는 것 (취소 · 진행 · 입력 요청 중계) */
type StreamOptions = Required<Pick<InspectCallOptions, "signal" | "onProgress" | "onTask" | "onInput">>

interface ActiveCall {
  controller: AbortController
  /** 대기 중인 입력 요청 → 답 */
  inputs: Map<string, { resolve: (answer: InputAnswer) => void; reject: (error: Error) => void }>
}

export async function startUiServer(options: UiServerOptions): Promise<UiServer> {
  const { inspector } = options
  const token = randomBytes(24).toString("base64url")
  const expected = Buffer.from(token)
  const page = readFileSync(new URL("./ui.html", import.meta.url), "utf8")
  const scenariosDir = join(resolve(options.cwd), INSPECT_DIR, SCENARIOS_DIR)
  const calls = new Map<string, ActiveCall>()
  const streams = new Set<ServerResponse>()
  /** 열린 /api/events 스트림의 한 줄 쓰기 */
  const eventSinks = new Set<(line: unknown) => void>()
  /**
   * 감사 이벤트 + seq (프로세스 안 단조 증가, 1부터). AuditEvent 에 ID 가 없어 화면의 고유 ID · 커서로 쓴다 (§6 seq).
   * GET /api/audit 본문 · X-Mext-Audit-Seq 와 스트림 줄이 같은 보관분에서 나온다
   */
  const audits: { seq: number; event: AuditEvent }[] = []
  let auditSeq = 0
  const keepAudit = (event: AuditEvent): number => {
    audits.push({ seq: ++auditSeq, event })
    if (audits.length > AUDIT_KEEP) audits.splice(0, audits.length - AUDIT_KEEP)
    return auditSeq
  }
  /** 이벤트 관측 레코드 + seq (감사와 별개 카운터). GET /api/deliveries 본문 · X-Mext-Events-Seq 와 스트림 줄이 같은 보관분에서 나온다 (§6.1 seq) */
  const observations: { seq: number; record: EventObservation }[] = []
  let observationSeq = 0
  const keepObservation = (record: EventObservation): number => {
    observations.push({ seq: ++observationSeq, record })
    if (observations.length > AUDIT_KEEP) observations.splice(0, observations.length - AUDIT_KEEP)
    return observationSeq
  }
  let callSeq = 0
  let port = 0
  const apps = options.apps
  let sandbox: SandboxServer | undefined

  const authorized = (req: IncomingMessage): boolean => {
    const header = req.headers[UI_TOKEN_HEADER]
    const given = Buffer.from(typeof header === "string" ? header : "")
    return given.length === expected.length && timingSafeEqual(given, expected)
  }
  /** Host · Origin = 이 서버의 주소만 */
  const sameSite = (req: IncomingMessage): boolean => {
    const hosts = [`${UI_HOST}:${port}`, `localhost:${port}`]
    if (!hosts.includes(req.headers.host ?? "")) return false
    const origin = req.headers.origin
    return origin === undefined || hosts.some((host) => origin === `http://${host}`)
  }

  const scenarioPath = (name: unknown): string => {
    if (typeof name !== "string" || !SCENARIO_NAME.test(name)) {
      throw new HttpError(400, `file must be a scenario file name inside ${INSPECT_DIR}/${SCENARIOS_DIR} (<name>.json)`)
    }
    return join(scenariosDir, name)
  }

  const profileNames = (value: string | null): string[] => {
    const names = (value ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "")
    return (names.length > 0 ? names : [inspector.profileSet.default]).map((name) => inspector.profile(name).name)
  }

  /**
   * 호출 스트림 (NDJSON): start → progress · task · input (답 = POST /api/call/input) → run 이 보내는 끝 줄.
   * 브라우저가 스트림을 닫음 = 취소
   */
  const streamCall = async (res: ServerResponse, run: (o: StreamOptions, send: (line: unknown) => void) => Promise<void>): Promise<void> => {
    const call = String(++callSeq)
    const active: ActiveCall = { controller: new AbortController(), inputs: new Map() }
    calls.set(call, active)
    let finished = false
    let requestSeq = 0
    const send = ndjson(res)
    res.on("close", () => {
      if (finished) return
      active.controller.abort(new Error("Cancelled."))
      for (const pending of active.inputs.values()) pending.reject(new Error("Cancelled."))
      active.inputs.clear()
    })
    send({ type: "start", call })
    try {
      await run(
        {
          signal: active.controller.signal,
          onProgress: (update) => send({ type: "progress", update }),
          onTask: (task) => send({ type: "task", task }),
          onInput: (request: InputRequestInfo) =>
            new Promise<InputAnswer>((resolveAnswer, reject) => {
              const id = String(++requestSeq)
              active.inputs.set(id, { resolve: resolveAnswer, reject })
              send({
                type: "input",
                request: {
                  id,
                  kind: request.kind,
                  message: request.message,
                  ...(request.schema ? { schema: request.schema } : {}),
                  ...(request.url !== undefined ? { url: request.url } : {}),
                },
              })
            }),
        },
        send,
      )
    } finally {
      finished = true
      calls.delete(call)
      res.end()
    }
  }

  /** UI 자원 read + 렌더 전 정적 점검 (mext inspect app 과 같은 경고) · 적용할 CSP · iframe allow (§10.5) */
  const viewResource = async (profile: string, uri: unknown): Promise<Record<string, unknown>> => {
    let read
    try {
      read = await readViewResource(inspector.apps(profile), uri)
    } catch (error) {
      read = { errors: [listErrorBody(error).message] }
    }
    const meta = read.content?.meta
    return {
      ok: read.errors.length === 0,
      errors: read.errors,
      ...read.content,
      ...(read.html !== undefined ? { html: read.html } : {}),
      ...(read.content ? { warnings: resourceWarnings(meta, read.html), csp: viewCsp(meta?.csp), allow: permissionsAllow(meta?.permissions) } : {}),
    }
  }

  const routes: Record<string, (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void> | void> = {
    "GET /api/state": async (_req, res) => {
      let server: unknown
      try {
        server = await inspector.server()
      } catch (error) {
        server = { error: listErrorBody(error) }
      }
      json(res, 200, {
        version: VERSION,
        target: options.target,
        server,
        default: inspector.profileSet.default,
        profiles: inspector.profiles(),
        audit: inspector.auditConnected ? { available: true } : { available: false, reason: options.auditReason ?? "No audit source is connected." },
        events: inspector.eventsConnected ? { available: true } : { available: false, reason: options.eventsReason ?? "No event delivery source is connected." },
        agent: options.agent ? { available: true, ...(options.agent.name !== undefined ? { name: options.agent.name } : {}) } : { available: false },
        apps: !apps
          ? { available: false, reason: "No view commands on this server (no tool in tools/list has _meta.ui)." }
          : apps.available
            ? { available: true, ...(apps.extAppsVersion !== undefined ? { extAppsVersion: apps.extAppsVersion } : {}) }
            : { available: false, reason: apps.reason },
      })
    },
    "GET /api/apps/views": async (_req, res, url) => {
      const profile = inspector.profile(url.searchParams.get("as") ?? undefined).name
      try {
        const tools = (await inspector.apps(profile).tools()).filter(isViewTool)
        // fileExtensions = file entrypoint (specs/extensions.md §7: 패널의 파일 열기)
        json(res, 200, { profile, ok: true, views: tools.map((tool) => ({ tool: tool.name, ...(tool._meta!.ui as Record<string, unknown>), ...fileExtensionsOf(tool) })) })
      } catch (error) {
        json(res, 200, { profile, ok: false, error: listErrorBody(error) })
      }
    },
    "POST /api/apps/compare": async (req, res) => {
      const body = await readJson(req)
      if (typeof body.tool !== "string" || body.tool === "") throw new HttpError(400, "tool must be a tool name")
      if (body.input !== undefined && !isRecord(body.input)) throw new HttpError(400, "input must be an object")
      const profile = inspector.profile(typeof body.as === "string" ? body.as : undefined).name
      try {
        json(res, 200, { profile, ok: true, ...inspector.redact(await inspector.compareApps(body.tool, body.input ?? {}, profile)) })
      } catch (error) {
        json(res, 200, { profile, ok: false, error: listErrorBody(error) })
      }
    },
    "GET /api/apps/resource": async (_req, res, url) => {
      const profile = inspector.profile(url.searchParams.get("as") ?? undefined).name
      json(res, 200, { profile, ...(await viewResource(profile, url.searchParams.get("uri") ?? "")) })
    },
    // 프로필별 미리보기 (specs/apps.md §10.6): 프로필마다 tools/list → 없음 = "없는 도구" (호출 · 렌더 없음), 있음 = 호출 (기록) + UI 자원
    "POST /api/apps/preview": async (req, res) => {
      const body = await readJson(req)
      if (typeof body.tool !== "string" || body.tool === "") throw new HttpError(400, "tool must be a tool name")
      if (body.input !== undefined && !isRecord(body.input)) throw new HttpError(400, "input must be an object")
      if (body.as !== undefined && !(typeof body.as === "string" || (Array.isArray(body.as) && body.as.every((n) => typeof n === "string")))) {
        throw new HttpError(400, "as must be a profile name or a list of profile names")
      }
      const tool = body.tool
      const input = isRecord(body.input) ? body.input : {}
      const previews: Record<string, unknown>[] = []
      for (const profile of profileNames(Array.isArray(body.as) ? body.as.join(",") : (body.as ?? null))) {
        let listed
        try {
          listed = (await inspector.apps(profile).tools()).find((t) => t.name === tool)
        } catch (error) {
          previews.push({ profile, listed: false, error: listErrorBody(error) })
          continue
        }
        if (!listed) {
          previews.push({ profile, listed: false, reason: `No tool named ${tool} in tools/list for ${profile}: hidden from this caller. Nothing to render.` })
          continue
        }
        const ui = isRecord(listed._meta?.ui) ? listed._meta.ui : undefined
        const record = await inspector.call(tool, input, { profile, apps: true, ...(body.confirmed === true ? { confirmed: true } : {}) })
        const preview: Record<string, unknown> = { profile, listed: true, ...(ui ? { ui } : {}), record, result: toolResultOf(record) }
        if (ui?.resourceUri !== undefined) preview.resource = await viewResource(profile, ui.resourceUri)
        previews.push(preview)
      }
      json(res, 200, { tool, previews })
    },
    "GET /api/commands": async (_req, res, url) => {
      const out: ({ profile: string; ok: true; list: CommandList } | { profile: string; ok: false; error: ErrorBody })[] = []
      for (const profile of profileNames(url.searchParams.get("as"))) {
        try {
          out.push({ profile, ok: true, list: await inspector.commands(profile) })
        } catch (error) {
          out.push({ profile, ok: false, error: listErrorBody(error) })
        }
      }
      json(res, 200, out)
    },
    "GET /api/command": async (_req, res, url) => {
      const id = url.searchParams.get("id") ?? ""
      let info: CommandInfo | undefined
      let firstError: ErrorBody | undefined
      const visibleTo: Record<string, boolean> = {}
      for (const profile of profileNames(url.searchParams.get("as"))) {
        try {
          const found = await inspector.describe(id, profile)
          info ??= found
          visibleTo[profile] = true
        } catch (error) {
          firstError ??= listErrorBody(error)
          visibleTo[profile] = false
        }
      }
      if (!info) return json(res, 404, { error: firstError, visibleTo })
      json(res, 200, { info, visibleTo })
    },
    "POST /api/call": async (req, res) => {
      const body = await readJson(req)
      if (typeof body.id !== "string" || body.id === "") throw new HttpError(400, "id must be a command ID")
      if (body.input !== undefined && !isRecord(body.input)) throw new HttpError(400, "input must be an object")
      const profile = inspector.profile(typeof body.as === "string" ? body.as : undefined).name
      const id = body.id
      const input = isRecord(body.input) ? body.input : {}
      await streamCall(res, async (o, send) => {
        const record = await inspector.call(id, input, {
          profile,
          ...(body.confirmed === true ? { confirmed: true } : {}),
          ...(body.apps === true ? { apps: true } : {}),
          ...o,
        })
        send({ type: "record", record })
      })
    },
    // 화면발 tools/call (specs/apps.md §10.4): 패널이 화면의 요청을 넘긴다. 끝 = record + result (화면에 줄 CallToolResult)
    "POST /api/apps/call": async (req, res) => {
      const body = await readJson(req)
      if (typeof body.tool !== "string" || body.tool === "") throw new HttpError(400, "tool must be a tool name")
      if (body.arguments !== undefined && !isRecord(body.arguments)) throw new HttpError(400, "arguments must be an object")
      if (body.parent !== undefined && !(Number.isInteger(body.parent) && (body.parent as number) > 0)) throw new HttpError(400, "parent must be a call record id")
      const profile = inspector.profile(typeof body.as === "string" ? body.as : undefined).name
      const tool = body.tool
      const args = isRecord(body.arguments) ? body.arguments : {}
      await streamCall(res, async (o, send) => {
        const { record, result } = await inspector.viewCall(tool, args, {
          profile,
          ...(body.confirmed === true ? { confirmed: true } : {}),
          ...(body.parent !== undefined ? { parent: body.parent as number } : {}),
          ...o,
        })
        send({ type: "record", record })
        send({ type: "result", result })
      })
    },
    "POST /api/call/input": async (req, res) => {
      const body = await readJson(req)
      const pending = calls.get(String(body.call))?.inputs.get(String(body.request))
      if (!pending) throw new HttpError(404, "No input request is waiting for this answer.")
      const answer = body.answer
      const valid =
        typeof answer === "boolean" ||
        (isRecord(answer) &&
          (answer.action === "decline" || answer.action === "cancel" || (answer.action === "accept" && (answer.content === undefined || isRecord(answer.content)))))
      if (!valid) throw new HttpError(400, 'answer must be true, false, or { "action": "accept" | "decline" | "cancel", "content"?: object }')
      calls.get(String(body.call))!.inputs.delete(String(body.request))
      pending.resolve(answer as InputAnswer)
      json(res, 200, { ok: true })
    },
    // Settings 탭 (specs/extensions.md §6): ChatGPT plugin 상세 화면 모의. capability 없음 = null
    "GET /api/settings": async (_req, res, url) => {
      const profile = inspector.profile(url.searchParams.get("as") ?? undefined).name
      const capability = await settingsCapability(profile)
      if (!capability) return json(res, 200, { capability: null })
      const read = await inspector.settingsCall(capability.readTool, {}, { profile })
      json(res, 200, { capability, read, tools: await layoutTools(profile, read.value) })
    },
    "POST /api/settings": async (req, res) => {
      const body = await readJson(req)
      if (!isRecord(body.set)) throw new HttpError(400, "set must be an object of the changed values")
      const profile = inspector.profile(typeof body.as === "string" ? body.as : undefined).name
      const capability = await settingsCapability(profile)
      if (!capability) throw new HttpError(404, "The target does not advertise openai/settings.")
      json(res, 200, { record: await inspector.settingsCall(capability.updateTool, { set: body.set }, { profile }) })
    },
    "POST /api/settings/tool": async (req, res) => {
      const body = await readJson(req)
      if (typeof body.tool !== "string" || body.tool === "") throw new HttpError(400, "tool must be a tool name")
      const profile = inspector.profile(typeof body.as === "string" ? body.as : undefined).name
      json(res, 200, { record: await inspector.settingsCall(body.tool, {}, { profile }) })
    },
    "GET /api/history": (_req, res) => json(res, 200, inspector.history()),
    "DELETE /api/history": (_req, res) => {
      inspector.clearHistory()
      json(res, 200, { ok: true })
    },
    "GET /api/audit": (_req, res) =>
      json(
        res,
        200,
        audits.map((a) => a.event),
        { [UI_AUDIT_SEQ_HEADER]: String(audits.length ? audits[audits.length - 1]!.seq : 0) },
      ),
    "GET /api/deliveries": (_req, res) =>
      json(
        res,
        200,
        observations.map((o) => o.record),
        { [UI_EVENTS_SEQ_HEADER]: String(observations.length ? observations[observations.length - 1]!.seq : 0) },
      ),
    "GET /api/scenarios": (_req, res) => {
      const names = existsSync(scenariosDir)
        ? readdirSync(scenariosDir)
            .filter((name) => SCENARIO_NAME.test(name))
            .sort()
        : []
      json(
        res,
        200,
        names.map((file) => {
          try {
            const scenario = loadScenario(join(scenariosDir, file), inspector.profileSet)
            return {
              file,
              name: scenario.name,
              ...(scenario.description !== undefined ? { description: scenario.description } : {}),
              steps: scenario.steps.length,
              agentSteps: scenario.steps.filter((step) => "agent" in step).length,
            }
          } catch (error) {
            return { file, name: file, steps: 0, error: error instanceof ScenarioFileError ? [...error.issues] : [String(error)] }
          }
        }),
      )
    },
    "POST /api/scenarios/run": async (req, res) => {
      const body = await readJson(req)
      const file = scenarioPath(body.file)
      if (!existsSync(file)) throw new HttpError(404, `No scenario ${String(body.file)}.`)
      let scenario
      try {
        scenario = loadScenario(file, inspector.profileSet)
      } catch (error) {
        if (error instanceof ScenarioFileError) throw new HttpError(400, "Invalid scenario file.", { issues: [...error.issues] })
        throw error
      }
      const controller = new AbortController()
      let finished = false
      res.on("close", () => {
        if (!finished) controller.abort(new Error("Cancelled."))
      })
      const send = ndjson(res)
      try {
        const result = await runScenario(inspector, scenario, {
          bail: body.bail === true,
          signal: controller.signal,
          ...(options.agent ? { agent: options.agent } : {}),
          onStepStart: (info) => send({ type: "step-start", ...info }),
          onStep: (step) => send({ type: "step", step }),
        })
        send({ type: "result", result: { ...result, file: body.file } })
      } finally {
        finished = true
        res.end()
      }
    },
    "POST /api/scenarios/append": async (req, res) => {
      const body = await readJson(req)
      const file = scenarioPath(body.file)
      const record = inspector.history().find((r) => r.id === body.record)
      if (!record) throw new HttpError(404, "No such call in the history.")
      try {
        json(res, 200, { file: body.file, steps: appendStep(file, stepFromRecord(record)) })
      } catch (error) {
        if (error instanceof ScenarioFileError) throw new HttpError(400, "The existing scenario file is invalid.", { issues: [...error.issues] })
        throw error
      }
    },
    "GET /api/events": (_req, res) => {
      const send = ndjson(res)
      eventSinks.add(send)
      streams.add(res)
      res.on("close", () => {
        eventSinks.delete(send)
        streams.delete(res)
      })
    },
  }

  /** 광고된 settings 도구 이름 (extensions, 없으면 experimental). 없음 · 이름이 문자열 아님 = undefined */
  const settingsCapability = async (profile: string): Promise<{ readTool: string; updateTool: string } | undefined> => {
    const advertised = advertisedSettings(await inspector.apps(profile).capabilities().catch(() => undefined))
    if (typeof advertised?.readTool !== "string" || typeof advertised.updateTool !== "string") return undefined
    return { readTool: advertised.readTool, updateTool: advertised.updateTool }
  }
  /** read 결과 layout 의 tool 항목 표시 (ChatGPT 이름 순서 title → annotations.title → name · MCP App 도구 여부) */
  const layoutTools = async (profile: string, read: unknown): Promise<{ name: string; title: string; app: boolean; listed: boolean }[]> => {
    const layout = isRecord(read) && Array.isArray(read.layout) ? read.layout : []
    const names = layout.flatMap((g) => (isRecord(g) && Array.isArray(g.items) ? g.items : [])).flatMap((i) => (isRecord(i) && i.kind === "tool" && typeof i.tool === "string" ? [i.tool] : []))
    if (names.length === 0) return []
    const tools = await inspector
      .apps(profile)
      .tools()
      .catch(() => [] as RemoteTool[])
    return names.map((name) => {
      const tool = tools.find((t) => t.name === name)
      const title = typeof tool?.title === "string" ? tool.title : typeof tool?.annotations?.title === "string" ? tool.annotations.title : name
      return { name, title, app: isRecord(tool?._meta?.ui) && tool._meta.ui.resourceUri !== undefined, listed: tool !== undefined }
    })
  }

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("cache-control", "no-store")
    res.setHeader("x-content-type-options", "nosniff")
    if (!sameSite(req)) return json(res, 403, { code: "FORBIDDEN", message: "Forbidden." })
    const url = new URL(req.url ?? "/", `http://${UI_HOST}:${port}`)
    if (url.pathname === "/" && (req.method === "GET" || req.method === "HEAD")) {
      const nonce = randomBytes(16).toString("base64")
      // Apps 패널: sandbox 출처 = 페이지를 연 이름 (127.0.0.1 · localhost) 과 같은 이름
      const frames = sandbox ? `http://${(req.headers.host ?? UI_HOST).replace(/:\d+$/, "")}:${sandbox.port}` : undefined
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; ${frames ? `frame-src ${frames}; ` : ""}base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        "referrer-policy": "no-referrer",
      })
      let html = page.replaceAll("__MEXT_INSPECT_NONCE__", nonce).replaceAll("__MEXT_INSPECT_TOKEN__", token)
      if (frames) {
        const at = html.lastIndexOf("</body>")
        html = `${html.slice(0, at)}<script type="module" nonce="${nonce}" src="/apps.js" data-mext-apps data-sandbox="${frames}"></script>\n${html.slice(at)}`
      }
      res.end(req.method === "HEAD" ? undefined : html)
      return
    }
    if (url.pathname === "/apps.js" && req.method === "GET" && apps?.available && sandbox) {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" })
      res.end(apps.script)
      return
    }
    if (!url.pathname.startsWith("/api/")) return json(res, 404, { code: "NOT_FOUND", message: "Not found." })
    if (url.pathname.startsWith("/api/apps/") && !(apps?.available && sandbox)) return json(res, 404, { code: "NOT_FOUND", message: "Not found." })
    if (!authorized(req)) return json(res, 403, { code: "FORBIDDEN", message: "Forbidden." })
    const route = routes[`${req.method} ${url.pathname}`]
    if (!route) return json(res, 404, { code: "NOT_FOUND", message: "Not found." })
    await route(req, res, url)
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      const [status, body] =
        error instanceof HttpError
          ? [error.status, error.body]
          : error instanceof CallError
            ? [502, orderedBody(error)]
            : [error instanceof InspectUsageError ? 400 : 500, { code: "INSPECT_ERROR", message: error instanceof Error ? error.message : String(error) }]
      if (res.headersSent) res.end()
      else json(res, status, body)
    })
  })
  await new Promise<void>((done, reject) => {
    server.once("error", reject)
    server.listen(options.port ?? UI_DEFAULT_PORT, UI_HOST, () => {
      server.off("error", reject)
      done()
    })
  })
  port = (server.address() as AddressInfo).port
  if (apps?.available) {
    try {
      sandbox = await startSandboxServer({ port: options.sandboxPort ?? (options.port === 0 ? 0 : port + 1), pagePort: port, host: UI_HOST })
    } catch (error) {
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
      throw Object.assign(error as Error, { sandbox: true })
    }
  }
  // 보관분에 차례로 seq 를 붙이고 같은 차례 (동기) 에 구독해 빈틈이 없다. 스트림마다 같은 seq 를 받는다
  for (const event of inspector.auditEvents().slice(-AUDIT_KEEP)) keepAudit(event)
  for (const record of inspector.eventObservations().slice(-AUDIT_KEEP)) keepObservation(record)
  const unsubscribeInspector = inspector.subscribe((event: InspectorEvent) => {
    const line =
      event.type === "audit"
        ? { type: "audit", event: event.event, seq: keepAudit(event.event) }
        : event.type === "events"
          ? { type: "events", record: event.record, seq: keepObservation(event.record) }
          : event
    for (const send of eventSinks) {
      // 한 스트림의 실패가 다른 스트림의 줄을 막지 않는다
      try {
        send(line)
      } catch {
        /* 그 스트림은 close 에서 정리된다 */
      }
    }
  })
  const keepalive = setInterval(() => {
    for (const res of streams) res.write("\n")
  }, KEEPALIVE_MS)
  keepalive.unref()

  return {
    url: `http://${UI_HOST}:${port}/`,
    port,
    token,
    ...(sandbox ? { sandbox: { origin: sandbox.origin, port: sandbox.port } } : {}),
    async close() {
      clearInterval(keepalive)
      unsubscribeInspector()
      await sandbox?.close()
      for (const active of calls.values()) active.controller.abort(new Error("Cancelled."))
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
    },
  }
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { ...headers, "content-type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(body))
}

/** NDJSON 스트림 시작. 반환 = 한 줄 쓰기 (닫힌 뒤에는 무시) */
function ndjson(res: ServerResponse): (value: unknown) => void {
  res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "x-accel-buffering": "no" })
  res.flushHeaders()
  return (value) => {
    if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(value)}\n`)
  }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!(req.headers["content-type"] ?? "").startsWith("application/json")) throw new HttpError(400, "Content-Type must be application/json")
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY) throw new HttpError(400, "Request body too large.")
    chunks.push(chunk as Buffer)
  }
  let value: unknown
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    throw new HttpError(400, "Request body must be JSON.")
  }
  if (!isRecord(value)) throw new HttpError(400, "Request body must be a JSON object.")
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** _meta["openai/ui"].entrypoints 의 file 항목 확장자 (문자열만). 없음 = {} */
function fileExtensionsOf(tool: RemoteTool): { fileExtensions?: string[] } {
  const openai = tool._meta?.[OPENAI_UI_META_KEY]
  const list = isRecord(openai) && Array.isArray(openai.entrypoints) ? openai.entrypoints : []
  const file = list.find((e): e is Record<string, unknown> => isRecord(e) && e.type === "file")
  const extensions = Array.isArray(file?.extensions) ? file.extensions.filter((e): e is string => typeof e === "string") : []
  return extensions.length > 0 ? { fileExtensions: extensions } : {}
}
