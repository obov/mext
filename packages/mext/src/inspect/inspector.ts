import { AsyncLocalStorage } from "node:async_hooks"
import { randomBytes } from "node:crypto"
import type { AuditEvent } from "../audit.ts"
import { readDevLock } from "../cli/dev-lock.ts"
import { VERSION } from "../version-constant.ts"
import { CallError, createClient, type MextClient } from "../client/typed.ts"
import type { CallOptions, CommandInfo, CommandList, InputAnswer, InputRequestInfo, ProgressUpdate, ServerInfo, TaskStatus } from "../client/types.ts"
import { compareApps, createAppsClient, UI_EXTENSIONS, type AppsClient, type AppsComparison } from "./app.ts"
import type { AuditSource } from "./audit.ts"
import type { EventObservation } from "../events/observe.ts"
import type { EventsSource } from "./events.ts"
import {
  describeProfiles,
  findProfile,
  ProfileUnavailableError,
  REDACTED,
  redact,
  resolveProfile,
  type Profile,
  type ProfileSet,
  type ProfileView,
} from "./profiles.ts"

/**
 * Inspector (specs/inspector.md): 호출자 프로필별 타입 client · 호출 기록 (원시 요청 · 응답, 비밀 값 가림).
 * CLI · 웹 UI · 시나리오 실행이 같은 객체를 쓴다. 호출 코드는 타입 client 하나 (별도 MCP 클라이언트 구현 없음)
 */

/* 대상 서버 */

export interface InspectTarget {
  url: string
  /** flag = --url · env = MEXT_URL · dev = 이 프로젝트의 mext dev (.mext/dev/lock) */
  source: "flag" | "env" | "dev"
}

/** 대상 서버를 정할 수 없다 · URL 형식 오류 · 없는 프로필 (CLI = exit 2) */
export class InspectUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "InspectUsageError"
  }
}

/** --url > MEXT_URL > 실행 중인 mext dev. 셋 다 없음 = InspectUsageError */
export function resolveTarget(options: { url?: string; env?: Record<string, string | undefined>; cwd: string }): InspectTarget {
  const env = options.env ?? process.env
  const pick = (url: string, source: InspectTarget["source"]): InspectTarget => {
    if (!/^https?:\/\//i.test(url)) throw new InspectUsageError(`${source === "env" ? "MEXT_URL" : "--url"} must be an http(s) URL (got "${url}")`)
    return { url, source }
  }
  if (options.url !== undefined) return pick(options.url, "flag")
  if (env.MEXT_URL !== undefined && env.MEXT_URL !== "") return pick(env.MEXT_URL, "env")
  const lock = readDevLock(options.cwd)
  if (lock?.url) return { url: lock.url, source: "dev" }
  throw new InspectUsageError('No server to inspect. Start "mext dev" in this project, or pass --url <url> (or set MEXT_URL).')
}

/* 호출 기록 */

/** HTTP 왕복 하나 (원시 요청 · 응답). 비밀 값은 [redacted] */
export interface Exchange {
  /** JSON-RPC method (tools/call · tools/list · server/discover · tasks/get …) */
  rpc?: string
  request: { method: string; url: string; headers: Record<string, string>; body: unknown }
  /** body = JSON 응답 · SSE 메시지 배열 (text/event-stream) · 그 외 텍스트 */
  response?: { status: number; headers: Record<string, string>; body: unknown }
  /** 응답을 받지 못함 (연결 실패 · 취소) */
  error?: string
  durationMs: number
}

/** 오류 본문 { code, message, ...details } */
export type ErrorBody = Record<string, unknown> & { code: string; message: string }

export type CallOutcome = { ok: true; value: unknown } | { ok: false; error: ErrorBody }

export interface InputRecord {
  kind: InputRequestInfo["kind"]
  message: string
  /** 보낸 답 (true · false · { action, content }). 답 없음 = undefined */
  answer?: InputAnswer
}

/** 호출 하나의 기록 */
export interface CallRecord {
  /** 이 Inspector 안에서 1부터 */
  id: number
  /** 시작 시각 (ISO) */
  at: string
  profile: string
  command: string
  input: Record<string, unknown>
  confirmed: boolean
  ok: boolean
  /** ok = 반환값 */
  value?: unknown
  /** ok 아님 = 오류 본문 */
  error?: ErrorBody
  durationMs: number
  progress: ProgressUpdate[]
  inputs: InputRecord[]
  /** task 로 실행됐으면 마지막 상태 */
  task?: TaskStatus
  /**
   * 이 호출의 tools/call 요청에 실은 trace ID (params._meta.traceparent, W3C trace context).
   * 서버의 감사 이벤트 traceId 와 같다 = 호출과 이벤트를 잇는 값
   */
  traceId: string
  exchanges: Exchange[]
  /** 화면이 부른 호출 (specs/apps.md §10.4) · Settings 탭의 호출 (specs/extensions.md §6). 없음 = inspector 에서 부른 호출 */
  via?: ViewOrigin | SettingsOrigin
}

/** Settings 탭 (ChatGPT plugin 상세 화면 모의) 의 호출 */
export interface SettingsOrigin {
  kind: "settings"
  /** 부른 도구 이름 (readTool · updateTool) */
  tool: string
}

/** 화면발 호출의 출처 */
export interface ViewOrigin {
  kind: "view"
  /** 화면이 부른 도구 이름 (dispatcher 경유 = execute · query · mutate) */
  tool: string
  /** 화면을 띄운 호출의 기록 id */
  parent?: number
  /** 패널 표시 (dispatcher 경유 = visibility 판정 기준) */
  note?: string
}

/** 입력 요청의 답 (종류별). 적지 않은 종류 = INPUT_UNAVAILABLE */
export interface Answers {
  confirm?: boolean
  /** 값 객체 = 수락 · false = 거절 */
  form?: Record<string, unknown> | false
  url?: boolean
}

export interface InspectCallOptions {
  /** 프로필 이름. 생략 = 프로필 파일의 default */
  profile?: string
  /** 사람이 확인했다는 표시 (client.md §2.2): 확인 표시 전송 + confirm 입력 요청 승인 */
  confirmed?: boolean
  answers?: Answers
  /** 입력 · 확인 요청을 모두 거절 */
  decline?: boolean
  /** 이 호출의 요청에 MCP Apps 확장을 선언한다 (specs/apps.md §10.3 선언 제어). 기본 = 선언하지 않음 */
  apps?: boolean
  /**
   * id = 도구 이름. dispatcher 를 거치지 않고 그 도구를 직접 부른다 (호스트가 entrypoint 를 여는 경로, specs/extensions.md §6).
   * MCP Apps 선언 포함
   */
  exact?: boolean
  /** 입력 요청을 직접 처리 (웹 UI). answers · decline 보다 먼저 */
  onInput?: (request: InputRequestInfo) => InputAnswer | Promise<InputAnswer>
  onProgress?: (update: ProgressUpdate) => void
  onTask?: (task: TaskStatus) => void
  signal?: AbortSignal
}

/** 화면발 호출 = 항상 MCP Apps 선언 (apps 없음) */
export interface ViewCallOptions extends Omit<InspectCallOptions, "apps"> {
  /** 화면을 띄운 호출의 기록 id */
  parent?: number
}

export interface ViewCallResult {
  record: CallRecord
  /** 화면에 줄 CallToolResult (거부 · 오류 = isError) */
  result: Record<string, unknown>
}

export interface InspectorOptions {
  /** 대상 서버의 MCP 엔드포인트 */
  url: string
  profiles: ProfileSet
  /** 프로필 값을 읽을 환경변수 (기본 process.env) */
  env?: Record<string, string | undefined>
  fetch?: typeof fetch
  /** 보관할 호출 기록 수 (기본 200. 넘으면 오래된 것부터 버린다) */
  historyLimit?: number
  /** 호출 기록이 추가될 때 */
  onRecord?: (record: CallRecord) => void
  /** 감사 출처 (§6). 없음 = 감사 이벤트 없음 */
  audit?: AuditSource
  /** 보관할 감사 이벤트 수 (기본 500) */
  auditLimit?: number
  /** 이벤트 전달 관측 출처 (§6.1). 없음 = 관측 레코드 없음 */
  events?: EventsSource
  /** 보관할 관측 레코드 수 (기본 500) */
  eventsLimit?: number
}

/** Inspector 가 알리는 일: 호출 기록 추가 · 감사 이벤트 수신 */
export type InspectorEvent = { type: "record"; record: CallRecord } | { type: "audit"; event: AuditEvent } | { type: "events"; record: EventObservation }

export interface Inspector {
  readonly url: string
  readonly profileSet: ProfileSet
  /** 표시용 프로필 목록 (값 없음) */
  profiles(): ProfileView[]
  /** 이름 확인 (생략 = default). 없는 이름 = InspectUsageError */
  profile(name?: string): Profile
  /** 그 프로필에게 보이는 목록 (매번 서버에서 다시 읽는다). 실패 = CallError · ProfileUnavailableError */
  commands(profile?: string): Promise<CommandList>
  describe(id: string, profile?: string): Promise<CommandInfo>
  server(profile?: string): Promise<ServerInfo>
  /**
   * MCP Apps 를 선언한 그 프로필의 클라이언트 (specs/apps.md §10): 화면 도구 목록 · UI 자원 read. 호출 기록에 남지 않는다.
   * 프로필 값 없음 = ProfileUnavailableError
   */
  apps(profile?: string, options?: { declare?: boolean }): AppsClient
  /** 호출. 호출 오류 · 프로필 값 없음 · 취소도 던지지 않고 기록 (ok: false) 으로 돌려준다 */
  call(id: string, input?: Record<string, unknown>, options?: InspectCallOptions): Promise<CallRecord>
  /**
   * 화면발 tools/call (specs/apps.md §10.4). inspector 가 호스트로서 visibility 를 지킨다: 그 프로필의 tools/list 에서
   * _meta.ui.visibility 에 app 이 없는 도구 = 서버로 보내지 않고 거부 기록. 그 외 = call 과 같은 호출 (MCP Apps 선언, 새 trace ID).
   * 기록 = via view. dispatcher (execute · query · mutate) = 인자의 command · args 로 호출
   */
  viewCall(tool: string, args?: Record<string, unknown>, options?: ViewCallOptions): Promise<ViewCallResult>
  /** Settings 탭의 도구 호출 (도구 이름 · 인자 그대로, MCP Apps 선언). 호출 기록 via = { kind: "settings", tool } */
  settingsCall(tool: string, args?: Record<string, unknown>, options?: Omit<InspectCallOptions, "apps" | "exact">): Promise<CallRecord>
  /**
   * MCP Apps 를 선언하지 않은 클라이언트와 나란히 (specs/apps.md §10.3): 같은 프로필 · 같은 입력의 tools/list · tools/call.
   * 호출 기록에 남지 않는다 (명령어는 선언 · 미선언 각각 한 번 실행된다)
   */
  compareApps(tool: string, input?: Record<string, unknown>, profile?: string): Promise<AppsComparison>
  /** 오래된 것부터 */
  history(): CallRecord[]
  clearHistory(): void
  /** 감사 출처가 연결돼 있는지 */
  readonly auditConnected: boolean
  /** 받은 감사 이벤트 (오래된 것부터, 프로필의 비밀 값은 [redacted]) */
  auditEvents(): AuditEvent[]
  /** 이벤트 전달 관측 출처가 연결돼 있는지 */
  readonly eventsConnected: boolean
  /** 받은 이벤트 전달 관측 레코드 (오래된 것부터, 프로필의 비밀 값은 [redacted]) */
  eventObservations(): EventObservation[]
  /** 값 안의 문자열에서 지금 읽을 수 있는 모든 프로필의 비밀 값을 가린다 (기록 · 이벤트와 같은 규칙) */
  redact<T>(value: T): T
  /** 호출 기록 · 감사 이벤트 구독. 반환 = 해제 */
  subscribe(listener: (event: InspectorEvent) => void): () => void
  /** 감사 출처 연결 해제 */
  close(): void
}

const DEFAULT_CLIENT_INFO = { name: "mext-inspect", version: VERSION }
/** 기록에 남기는 본문 길이 상한 (문자) */
const BODY_LIMIT = 256 * 1024
/** 호출이 끝난 뒤 응답 본문 수집을 기다리는 시간 */
const DRAIN_MS = 500
const SECRET_HEADERS = new Set(["authorization", "cookie", "proxy-authorization"])

interface Recording {
  exchanges: Exchange[]
  traceparent: string
  secrets: readonly string[]
  pending: Capture[]
}

interface Capture {
  done: Promise<void>
  stop(): void
}

export function createInspector(options: InspectorOptions): Inspector {
  const env = options.env ?? process.env
  const baseFetch: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init))
  const limit = options.historyLimit ?? 200
  const recording = new AsyncLocalStorage<Recording>()
  const clients = new Map<string, MextClient>()
  const appsClients = new Map<string, AppsClient>()
  const records: CallRecord[] = []
  const listeners = new Set<(event: InspectorEvent) => void>()
  const notify = (event: InspectorEvent): void => {
    for (const listener of listeners) {
      try {
        listener(event)
      } catch {
        // 구독자의 예외는 호출 · 수신에 영향을 주지 않는다
      }
    }
  }
  let seq = 0

  /* 감사 이벤트 (§6) */
  const audits: AuditEvent[] = []
  const auditLimit = options.auditLimit ?? 500
  /** 지금 읽을 수 있는 모든 프로필의 비밀 값 (이벤트의 입력 · 요약에 섞여 있으면 가린다) */
  const allSecrets = (): string[] =>
    options.profiles.profiles.flatMap((profile) => {
      try {
        return resolveProfile(profile, env).secrets
      } catch {
        return []
      }
    })
  const unsubscribeAudit = options.audit?.subscribe((raw) => {
    const event = redactValue(raw, allSecrets()) as AuditEvent
    audits.push(event)
    if (audits.length > auditLimit) audits.splice(0, audits.length - auditLimit)
    notify({ type: "audit", event })
  })

  /* 이벤트 전달 관측 (§6.1) */
  const observations: EventObservation[] = []
  const eventsLimit = options.eventsLimit ?? 500
  const unsubscribeEvents = options.events?.subscribe((raw) => {
    const record = redactValue(raw, allSecrets()) as EventObservation
    observations.push(record)
    if (observations.length > eventsLimit) observations.splice(0, observations.length - eventsLimit)
    notify({ type: "events", record })
  })

  const recordingFetch = (async (input, init) => {
    const store = recording.getStore()
    if (!store) return baseFetch(input, init)
    init = withTrace(init, store.traceparent)
    const started = Date.now()
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const body = typeof init?.body === "string" ? parseBody(redact(init.body, store.secrets), "application/json") : undefined
    const exchange: Exchange = {
      request: { method: init?.method ?? "GET", url, headers: headersOf(new Headers(init?.headers), store.secrets), body },
      durationMs: 0,
    }
    if (isRecord(body) && typeof body.method === "string") exchange.rpc = body.method
    store.exchanges.push(exchange)
    let response: Response
    try {
      response = await baseFetch(input, init)
    } catch (error) {
      exchange.error = redact(error instanceof Error ? error.message : String(error), store.secrets)
      exchange.durationMs = Date.now() - started
      throw error
    }
    const type = response.headers.get("content-type") ?? ""
    const captured = { status: response.status, headers: headersOf(response.headers, store.secrets), body: undefined as unknown }
    exchange.response = captured
    exchange.durationMs = Date.now() - started
    if (response.body) {
      const copy = response.clone()
      let text = ""
      const finish = (): void => {
        captured.body = parseBody(redact(text, store.secrets), type)
        exchange.durationMs = Date.now() - started
      }
      const reader = copy.body!.getReader()
      const decoder = new TextDecoder()
      const done = (async () => {
        try {
          for (;;) {
            const chunk = await reader.read()
            if (chunk.done) break
            if (text.length < BODY_LIMIT) text += decoder.decode(chunk.value, { stream: true })
          }
        } catch {
          // 취소 · 연결 종료 = 받은 데까지
        }
        finish()
      })()
      store.pending.push({ done, stop: () => void reader.cancel().catch(() => {}) })
    }
    return response
  }) as typeof fetch

  const profileOf = (name?: string): Profile => {
    const profile = findProfile(options.profiles, name)
    if (!profile) {
      const names = options.profiles.profiles.map((p) => p.name).join(", ")
      throw new InspectUsageError(`Unknown profile "${name}". Profiles: ${names}`)
    }
    return profile
  }

  /**
   * 프로필별 client. 토큰 · 헤더는 요청마다 환경변수에서 읽는다 (저장하지 않는다).
   * exact = 도구 이름 그대로 부르는 client (command 노출로 취급, 화면발 호출 §10.4: 화면이 부른 도구 · 인자 그대로)
   */
  const clientOf = (profile: Profile, apps = false, exact = false): MextClient => {
    const key = `${profile.name}${apps ? "\0apps" : ""}${exact ? "\0exact" : ""}`
    let client = clients.get(key)
    if (!client) {
      client = createClient({
        url: options.url,
        token: () => resolveProfile(profile, env).token,
        headers: () => resolveProfile(profile, env).headers,
        clientInfo: profile.clientInfo ?? DEFAULT_CLIENT_INFO,
        ...(apps ? { extensions: UI_EXTENSIONS } : {}),
        ...(exact ? { tools: "command" as const } : {}),
        fetch: recordingFetch,
      })
      clients.set(key, client)
    }
    return client
  }

  const appsOf = (name?: string, o: { declare?: boolean } = {}): AppsClient => {
    const profile = profileOf(name)
    resolveProfile(profile, env)
    const declare = o.declare !== false
    const key = declare ? profile.name : `${profile.name}\0plain`
    let client = appsClients.get(key)
    if (!client) {
      client = createAppsClient({
        url: options.url,
        token: () => resolveProfile(profile, env).token,
        headers: () => resolveProfile(profile, env).headers,
        fetch: baseFetch,
        declare,
      })
      appsClients.set(key, client)
    }
    return client
  }

  const push = (record: CallRecord): CallRecord => {
    records.push(record)
    if (records.length > limit) records.splice(0, records.length - limit)
    options.onRecord?.(record)
    notify({ type: "record", record })
    return record
  }

  /**
   * 호출 1건 → 기록. view = 화면발 호출 (§10.4): MCP Apps 선언. view.args 있음 = 요청은 화면이 부른 도구 · 인자 그대로 (기록은 id · input).
   * 없음 (dispatcher 경유) = 명령어 id · input 을 서버의 노출 방식대로 (dispatcher 도구의 Mcp-Param-Command 헤더를 client 가 싣는다)
   */
  const call = async (
    id: string,
    input: Record<string, unknown>,
    o: InspectCallOptions,
    view?: { via: ViewOrigin | SettingsOrigin; args?: Record<string, unknown> },
  ): Promise<CallRecord> => {
    const profile = profileOf(o.profile)
    const started = Date.now()
    const traceId = randomBytes(16).toString("hex")
    const record: CallRecord = {
      id: ++seq,
      at: new Date(started).toISOString(),
      profile: profile.name,
      command: id,
      input,
      confirmed: o.confirmed === true,
      ok: false,
      durationMs: 0,
      progress: [],
      inputs: [],
      traceId,
      exchanges: [],
      ...(view ? { via: view.via } : {}),
    }
    const fail = (error: ErrorBody): CallRecord => {
      record.error = error
      record.durationMs = Date.now() - started
      return push(record)
    }
    // 가릴 값 = 이 프로필뿐 아니라 읽을 수 있는 모든 프로필의 비밀 값 (다른 프로필의 토큰이 입력 · 결과에 섞여도 가린다)
    let secrets: readonly string[]
    try {
      secrets = [...new Set([...resolveProfile(profile, env).secrets, ...allSecrets()])]
    } catch (error) {
      if (!(error instanceof ProfileUnavailableError)) throw error
      return fail({ code: error.code, message: error.message, profile: error.profile, missing: [...error.missing] })
    }
    // 입력에 비밀 값이 그대로 들어온 경우 (환경변수와 같은 값) 도 기록에서 가린다
    record.input = redactValue(input, secrets) as Record<string, unknown>
    const store: Recording = { exchanges: record.exchanges, traceparent: `00-${traceId}-${randomBytes(8).toString("hex")}-01`, secrets, pending: [] }
    const callOptions: CallOptions = {
      onProgress: (update) => {
        record.progress.push(update)
        o.onProgress?.(update)
      },
      onTask: (task) => {
        record.task = task
        o.onTask?.(task)
      },
      ...(o.confirmed === true ? { confirmed: true } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
    }
    const answer = inputAnswerer(id, o)
    if (answer) {
      callOptions.onInput = async (request) => {
        const entry: InputRecord = { kind: request.kind, message: request.message }
        record.inputs.push(entry)
        entry.answer = await answer(request)
        return entry.answer
      }
    }
    try {
      const value = await recording.run(store, () =>
        view?.args
          ? clientOf(profile, true, true).call(view.via.tool, view.args, callOptions)
          : o.exact === true
            ? clientOf(profile, true, true).call(id, input, callOptions)
            : clientOf(profile, view !== undefined || o.apps === true).call(id, input, callOptions),
      )
      record.ok = true
      record.value = redactValue(value, secrets)
    } catch (error) {
      record.error = redactValue(errorBodyOf(error, o.signal), secrets) as ErrorBody
    }
    await settle(store.pending)
    record.durationMs = Date.now() - started
    return push(record)
  }

  const viewCall = async (tool: string, args: Record<string, unknown> = {}, o: ViewCallOptions = {}): Promise<ViewCallResult> => {
    const { parent, ...rest } = o
    const via: ViewOrigin = { kind: "view", tool, ...(parent !== undefined ? { parent } : {}) }
    const dispatcher = DISPATCHERS.has(tool) && typeof args.command === "string"
    const command = dispatcher ? (args.command as string) : tool
    const input = dispatcher ? (isRecord(args.args) ? args.args : {}) : args
    let listed: unknown
    try {
      listed = (await appsOf(o.profile).tools()).find((t) => t.name === tool)
    } catch {
      // 목록을 못 읽음 (프로필 값 없음 · 연결 실패) = 판정 없이 호출 (호출 기록에 이유가 남는다)
    }
    const visibility = visibilityOf(listed)
    if (visibility && !visibility.includes("app")) {
      const profile = profileOf(o.profile)
      // 호스트 (inspector) 의 거부: 서버로 보내지 않는다 = 요청 · trace ID · 감사 이벤트 없음
      const record = push({
        id: ++seq,
        at: new Date().toISOString(),
        profile: profile.name,
        command,
        input: redactValue(input, allSecrets()) as Record<string, unknown>,
        confirmed: o.confirmed === true,
        ok: false,
        error: {
          code: "PERMISSION_DENIED",
          message: `${tool} is not callable from views: its _meta.ui.visibility is ${JSON.stringify(visibility)} (no "app"). The inspector, as the host, did not send the call.`,
          reason: "visibility",
          source: "host",
          command,
          visibility,
        },
        durationMs: 0,
        progress: [],
        inputs: [],
        traceId: "",
        exchanges: [],
        via,
      })
      return { record, result: toolResultOf(record) }
    }
    if (dispatcher) via.note = `Called through ${tool}: visibility is checked on the ${tool} tool, not on ${command}.`
    const record = await call(command, input, rest, dispatcher ? { via } : { via, args })
    return { record, result: toolResultOf(record) }
  }

  return {
    url: options.url,
    profileSet: options.profiles,
    profiles: () => describeProfiles(options.profiles, env),
    profile: profileOf,
    async commands(name) {
      const profile = profileOf(name)
      resolveProfile(profile, env)
      const client = clientOf(profile)
      client.refresh()
      return client.commands()
    },
    async describe(id, name) {
      const profile = profileOf(name)
      resolveProfile(profile, env)
      return clientOf(profile).describe(id)
    },
    async server(name) {
      const profile = profileOf(name)
      resolveProfile(profile, env)
      return clientOf(profile).server()
    },
    apps: appsOf,
    compareApps: (tool, input = {}, name) => compareApps(tool, input, { declared: appsOf(name), plain: appsOf(name, { declare: false }) }),
    call: (id, input = {}, o = {}) => call(id, input, o),
    viewCall,
    settingsCall: (tool, args = {}, o = {}) => call(tool, args, { ...o, exact: true }, { via: { kind: "settings", tool } }),
    history: () => [...records],
    clearHistory: () => void (records.length = 0),
    auditConnected: options.audit !== undefined,
    auditEvents: () => [...audits],
    eventsConnected: options.events !== undefined,
    eventObservations: () => [...observations],
    redact: <T>(value: T): T => redactValue(value, allSecrets()) as T,
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    close: () => {
      unsubscribeAudit?.()
      unsubscribeEvents?.()
    },
  }
}

/** 결과 요약 (기록 → 성공 값 또는 오류 본문) */
export function outcomeOf(record: CallRecord): CallOutcome {
  return record.ok ? { ok: true, value: record.value } : { ok: false, error: record.error ?? { code: "UNKNOWN", message: "No result." } }
}

/**
 * 기록 → 화면에 줄 CallToolResult: 기록의 tools/call 응답 그대로 (마지막 라운드, 오류 결과 포함).
 * 응답이 없으면 (task · 서버로 보내지 않음 · JSON-RPC 오류) 값 · 오류 본문으로 만든다 (오류 = isError)
 */
export function toolResultOf(record: CallRecord): Record<string, unknown> {
  for (const exchange of [...record.exchanges].reverse()) {
    if (exchange.rpc !== "tools/call" || !exchange.response) continue
    const body = exchange.response.body
    for (const message of (Array.isArray(body) ? [...body] : [body]).reverse()) {
      const result = isRecord(message) ? message.result : undefined
      if (isRecord(result) && result.resultType !== "input_required" && result.resultType !== "task") return result
    }
  }
  if (record.ok) {
    const structured = isRecord(record.value)
    return { content: [{ type: "text", text: JSON.stringify(record.value ?? null) }], ...(structured ? { structuredContent: record.value } : {}) }
  }
  // 서버의 오류 결과와 같은 모양 (code: message + 본문, structuredContent.error)
  const error = record.error ?? { code: "UNKNOWN", message: "No result." }
  return { content: [{ type: "text", text: `${error.code}: ${error.message}\n${JSON.stringify(error, null, 2)}` }], structuredContent: { error }, isError: true }
}

/** 화면이 dispatcher 로 부른 호출 = 인자의 command · args */
const DISPATCHERS = new Set(["execute", "query", "mutate"])

/** 도구의 _meta.ui.visibility (배열일 때만). 없음 = 사양 기본 (model · app) */
function visibilityOf(tool: unknown): unknown[] | undefined {
  if (!isRecord(tool) || !isRecord(tool._meta) || !isRecord(tool._meta.ui)) return undefined
  return Array.isArray(tool._meta.ui.visibility) ? tool._meta.ui.visibility : undefined
}

/** answers · decline · onInput → 입력 요청 처리기. 셋 다 없음 = undefined (client 가 INPUT_UNAVAILABLE) */
function inputAnswerer(command: string, o: InspectCallOptions): ((request: InputRequestInfo) => InputAnswer | Promise<InputAnswer>) | undefined {
  if (o.onInput) return o.onInput
  if (o.decline === true) return () => false
  const answers = o.answers
  if (!answers) return undefined
  return (request) => {
    const given = answers[request.kind]
    if (given === undefined) {
      throw new CallError(
        {
          code: "INPUT_UNAVAILABLE",
          message: `${command} asked "${request.message}" (${request.kind}), but no answer was given for ${request.kind} requests.`,
          command,
          kind: request.kind,
        },
        command,
      )
    }
    if (typeof given === "boolean") return given
    return { action: "accept", content: given }
  }
}

function errorBodyOf(error: unknown, signal: AbortSignal | undefined): ErrorBody {
  if (error instanceof CallError) return orderedBody(error)
  const message = error instanceof Error ? error.message : String(error)
  if (signal?.aborted) return { code: "CANCELLED", message: message || "Cancelled." }
  return { code: "CLIENT_ERROR", message }
}

/** 오류 본문. code · message 를 앞에 (출력 · 기록에서 먼저 보이게) */
export function orderedBody(error: CallError): ErrorBody {
  const { code: _code, message: _message, ...details } = error.body
  return { code: error.code, message: error.message, ...details }
}

/** 수집 중인 응답 본문을 잠깐 기다리고, 끝나지 않은 것은 받은 데까지로 끊는다 */
async function settle(pending: readonly Capture[]): Promise<void> {
  if (pending.length === 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  const all = Promise.all(pending.map((p) => p.done))
  const timedOut = await Promise.race([
    all.then(() => false),
    new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(true), DRAIN_MS))),
  ])
  clearTimeout(timer)
  if (timedOut) {
    for (const p of pending) p.stop()
    await all
  }
}

function headersOf(headers: Headers, secrets: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {}
  headers.forEach((value, name) => {
    if (SECRET_HEADERS.has(name.toLowerCase())) {
      const scheme = /^(Bearer|Basic)\s+/i.exec(value)?.[0] ?? ""
      out[name] = name.toLowerCase() === "authorization" ? `${scheme}${REDACTED}` : REDACTED
    } else out[name] = redact(value, secrets)
  })
  return out
}

/** 본문 텍스트 → JSON · SSE 메시지 배열 · 텍스트 (해석할 수 없으면 텍스트 그대로) */
function parseBody(text: string, contentType: string): unknown {
  if (text === "") return undefined
  if (contentType.includes("text/event-stream")) {
    const messages: unknown[] = []
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n")
      if (data !== "") messages.push(tryJson(data))
    }
    return messages
  }
  return tryJson(text)
}

/**
 * tools/call 요청에 traceparent 를 싣는다 (요청에 이미 있으면 그대로). 서버는 이 trace ID 를 감사 이벤트의 traceId 로 남긴다.
 * 다른 요청 (discover · tasks/* 등) · JSON 이 아닌 본문은 건드리지 않는다
 */
function withTrace(init: RequestInit | undefined, traceparent: string): RequestInit | undefined {
  if (typeof init?.body !== "string") return init
  const message = tryJson(init.body)
  if (!isRecord(message) || message.method !== "tools/call" || !isRecord(message.params)) return init
  const meta = isRecord(message.params._meta) ? message.params._meta : {}
  if (meta.traceparent !== undefined) return init
  return { ...init, body: JSON.stringify({ ...message, params: { ...message.params, _meta: { ...meta, traceparent } } }) }
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** 값 안의 문자열에서 비밀 값을 가린다 (객체 · 배열 재귀) */
export function redactValue(value: unknown, secrets: readonly string[]): unknown {
  if (secrets.length === 0) return value
  if (typeof value === "string") return redact(value, secrets)
  if (Array.isArray(value)) return value.map((v) => redactValue(v, secrets))
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValue(v, secrets)]))
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
