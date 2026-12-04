/**
 * 화면 (MCP Apps) 쪽 feedback 연결 (specs/feedback.md §9.2). 브라우저 전용, 의존 없음.
 * mext 가 화면 번들에 넣은 조기 포착기 (window.__mextFeedback) 의 큐를 비우고, 이후 오류를 feedback.view 로 보낸다.
 * mext.config.ts feedback.view 가 없으면 포착기가 없고 아래 함수는 아무것도 하지 않는다
 */

/** ext-apps App 중 쓰는 부분 (구조 타입. @modelcontextprotocol/ext-apps 에 의존하지 않는다) */
export interface FeedbackApp {
  callServerTool(params: { name: string; arguments?: Record<string, unknown> }, options?: unknown): Promise<ToolResultLike>
  getHostCapabilities?(): object | undefined
  getHostVersion?(): { name?: string; version?: string } | undefined
  getHostContext?(): object | undefined
  sendLog?(params: { level: string; logger?: string; data: unknown }): Promise<void>
  updateModelContext?(params: { content: { type: "text"; text: string }[] }): Promise<unknown>
  /** 매개변수 never = 호스트 SDK 의 구체 타입을 받는다 (그대로 넘기기만 한다) */
  onteardown?: ((params: never, extra: never) => unknown) | undefined
}

/** ext-apps CallToolResult 와 호환되도록 필드는 unknown (아래에서 좁힌다) */
interface ToolResultLike {
  isError?: unknown
  structuredContent?: unknown
  content?: unknown
}

type Kind = "error" | "rejection" | "tool" | "csp" | "user"

interface Entry {
  kind: Kind
  message: string
  stack?: string
  ref?: string
  count: number
  /** 보낸 뒤 더 생긴 수 (teardown 때 보낸다) */
  extra?: number
  sent?: boolean
}

interface Catcher {
  v: string
  u: string
  t: string
  c: string[]
  s: boolean
  m: number
  n: boolean
  q: Entry[]
  add(kind: Kind, message: unknown, stack?: unknown, ref?: string): void
  on?: (entry: Entry, repeat: boolean) => void
}

const installed = new WeakMap<FeedbackApp, Sender>()

interface Sender {
  send(entry: Entry): void
  flush(): void
}

function catcher(): Catcher | undefined {
  return typeof window === "undefined" ? undefined : (window as unknown as { __mextFeedback?: Catcher }).__mextFeedback
}

/**
 * ext-apps App 연결 (app.connect()) 뒤 1회. 쌓인 오류를 보내고 이후 오류를 바로 보낸다.
 * callServerTool 을 감싸 isError 결과 · 호출 예외를 kind tool 로 보고 (결과의 feedback.ref 를 함께).
 * app.onteardown 에 남은 반복 횟수 비우기를 잇는다 (onteardown 을 설정한 뒤에 부른다). 반환 = 해제
 */
export function installFeedback(app: FeedbackApp): () => void {
  const f = catcher()
  if (!f || installed.has(app)) return () => {}
  const call = app.callServerTool.bind(app)
  let sent = 0
  const host = () => hostOf(app)
  const transmit = (entry: Entry, count: number): void => {
    if (sent >= f.m) return
    sent++
    const args: Record<string, unknown> = {
      kind: entry.kind,
      message: entry.message,
      ...(entry.stack !== undefined ? { stack: entry.stack } : {}),
      ...(entry.ref !== undefined ? { ref: entry.ref } : {}),
      count,
      viewHash: f.v,
      resourceUri: f.u,
    }
    const h = host()
    if (h) args.host = h
    const caps = safe(() => app.getHostCapabilities?.()) as Record<string, unknown> | undefined
    // 호스트가 화면의 도구 호출을 중계하지 않는다 = 호스트 로그로만 (개발자 도구용), 없으면 버림
    if (caps && caps.serverTools === undefined) {
      if (caps.logging !== undefined) void app.sendLog?.({ level: "error", logger: "mext.feedback", data: args })?.catch(() => {})
      return
    }
    void call({ name: f.t, arguments: args }).catch(() => {})
    if (f.n) {
      void app.updateModelContext?.({ content: [{ type: "text", text: `The view hit an error: ${entry.kind} ${entry.message.slice(0, 120)}` }] })?.catch(() => {})
    }
  }
  const sender: Sender = {
    send(entry) {
      if (entry.sent) return
      entry.sent = true
      entry.extra = 0
      transmit(entry, entry.count)
    },
    flush() {
      for (const entry of f.q) {
        if (entry.sent && (entry.extra ?? 0) > 0) {
          const extra = entry.extra!
          entry.extra = 0
          transmit({ ...entry }, extra)
        } else if (!entry.sent) sender.send(entry)
      }
    },
  }
  installed.set(app, sender)
  f.on = (entry, repeat) => {
    if (!repeat) sender.send(entry)
  }
  for (const entry of f.q) sender.send(entry)

  if (f.c.includes("tool")) {
    app.callServerTool = async (params, options) => {
      try {
        const result = await call(params, options)
        if (result?.isError === true && params.name !== f.t) {
          const body = errorBody(result)
          const code = typeof body?.code === "string" ? `${body.code}: ` : ""
          const text = typeof body?.message === "string" ? body.message : textOf(result)
          const ref = (body?.feedback as { ref?: unknown } | undefined)?.ref
          f.add("tool", `${params.name}: ${code}${text}`, undefined, typeof ref === "string" ? ref : undefined)
        }
        return result
      } catch (error) {
        if (params.name !== f.t) f.add("tool", `${params.name}: ${error instanceof Error ? error.message : String(error)}`)
        throw error
      }
    }
  }
  const previous = app.onteardown
  app.onteardown = (params, extra) => {
    sender.flush()
    return previous ? previous(params, extra) : {}
  }
  return () => {
    f.on = undefined
    installed.delete(app)
    app.callServerTool = call
    app.onteardown = previous
  }
}

/** 화면 코드가 직접 잡은 오류 (결과 모양 불일치 등). extra.ref = 도구 결과의 feedback.ref */
export function reportViewError(app: FeedbackApp, error: unknown, extra: { ref?: string } = {}): void {
  const f = catcher()
  if (!f) return
  const message = error instanceof Error ? error.message : String(error)
  const stack = error instanceof Error ? error.stack : undefined
  f.add("error", message, stack, extra.ref)
  void app
}

/** 사람이 겪은 불편 (화면의 신고 버튼). kind user, stack 없음. 로드당 상한에 함께 센다 */
export function reportProblem(app: FeedbackApp, problem: { message: string }): void {
  const f = catcher()
  if (!f) return
  f.add("user", problem.message)
  void app
}

/** viewTransport envelope 상한 (base64 면 인코딩 후 길이). 서버 VIEW_ENVELOPE_MAX 와 같다 */
const ENVELOPE_MAX = 65_536

/** Sentry 등 SDK transport 의 makeRequest 모양 (구조 타입) */
export type ViewTransport = (request: { body: string | Uint8Array }) => Promise<{ statusCode?: number }>

/**
 * 화면 SDK 의 전송을 feedback.view 로 바꾼다 (§9.3). CSP connectDomains 없이 서버 sink (relay) 가 원래 수집 서버로 보낸다.
 * Sentry: transport: (options) => createTransport(options, viewTransport(app)).
 * 응답 = 200 (서버 수신) · 413 (64KB 초과, 보내지 않음) · 500 (도구 오류 · 예외). feedback.view 설정이 없으면 보내지 않고 statusCode 없음
 */
export function viewTransport(app: FeedbackApp): ViewTransport {
  return async (request) => {
    const f = catcher()
    if (!f) return {}
    const binary = typeof request.body !== "string"
    const envelope = binary ? base64(request.body as Uint8Array) : (request.body as string)
    if (envelope.length > ENVELOPE_MAX) return { statusCode: 413 }
    const args: Record<string, unknown> = {
      kind: "envelope",
      message: "envelope",
      envelope,
      ...(binary ? { encoding: "base64" } : {}),
      count: 1,
      viewHash: f.v,
      resourceUri: f.u,
    }
    const h = hostOf(app)
    if (h) args.host = h
    try {
      const result = await app.callServerTool({ name: f.t, arguments: args })
      return { statusCode: result?.isError === true ? 500 : 200 }
    } catch {
      return { statusCode: 500 }
    }
  }
}

function base64(bytes: Uint8Array): string {
  let text = ""
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(text)
}

function hostOf(app: FeedbackApp): Record<string, unknown> | undefined {
  const version = safe(() => app.getHostVersion?.())
  const caps = safe(() => app.getHostCapabilities?.())
  const ctx = (safe(() => app.getHostContext?.()) ?? {}) as Record<string, unknown>
  const out: Record<string, unknown> = {
    ...(typeof version?.name === "string" ? { name: version.name } : {}),
    ...(typeof version?.version === "string" ? { version: version.version } : {}),
    ...(caps ? { capabilities: Object.keys(caps).slice(0, 50) } : {}),
  }
  for (const k of ["displayMode", "theme", "locale", "platform"]) if (typeof ctx[k] === "string") out[k] = ctx[k]
  return Object.keys(out).length > 0 ? out : undefined
}

function errorBody(result: ToolResultLike): Record<string, unknown> | undefined {
  const structured = (result.structuredContent as { error?: unknown } | null | undefined)?.error
  if (typeof structured === "object" && structured !== null) return structured as Record<string, unknown>
  try {
    const parsed = JSON.parse(textOf(result)) as unknown
    if (typeof parsed === "object" && parsed !== null) {
      const p = parsed as Record<string, unknown>
      return typeof p.error === "object" && p.error !== null ? (p.error as Record<string, unknown>) : p
    }
  } catch {
    // 본문이 JSON 이 아니다
  }
  return undefined
}

function textOf(result: ToolResultLike): string {
  const content = Array.isArray(result.content) ? (result.content as { type?: unknown; text?: unknown }[]) : []
  const text = content.find((c) => c?.type === "text" && typeof c.text === "string")?.text
  return typeof text === "string" ? text : "tool error"
}

function safe<T>(run: () => T): T | undefined {
  try {
    return run()
  } catch {
    return undefined
  }
}
