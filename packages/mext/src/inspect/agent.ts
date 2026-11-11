import type { AuditEvent } from "../audit.ts"
import { matches, type Failure } from "./compare.ts"
import type { Inspector } from "./inspector.ts"

/**
 * 에이전트 plugin 계약 (specs/inspector.md §7): 에이전트에게 말로 지시하고, 서버에 남은 감사 이벤트로 판정한다.
 * inspector 는 에이전트 종류를 모른다. 에이전트별 연결 방법은 AgentClient 를 만드는 모듈 (plugin) 안에만 있다
 */

/** 에이전트 쪽에서 일어난 일. 판정에는 쓰지 않는다 (판정 = 서버의 감사 이벤트). idle · error 만 단계의 끝을 정한다 */
export type AgentEvent =
  /** 에이전트가 한 말 */
  | { type: "text"; text: string }
  /** 에이전트 쪽에서 본 도구 호출 (선택) */
  | { type: "tool"; name: string; input?: unknown; output?: unknown; ok?: boolean }
  /** 보낸 지시의 처리를 마쳤다 (더 올 호출이 없다). plugin 이 반드시 알린다 */
  | { type: "idle" }
  /** 연결 끊김 · 에이전트 실행 실패 */
  | { type: "error"; message: string }

export interface AgentMessage {
  text: string
}

export interface AgentClient {
  /** 표시 이름 (결과 · 로그) */
  readonly name?: string
  /** 연결하고 지시를 받을 수 있는지 확인. 실패 = throw (사람이 읽을 이유) */
  connect(options?: { signal?: AbortSignal }): Promise<void>
  /** 지시 하나를 보낸다. 전달이 확인되면 끝난다 (에이전트의 일이 끝나기를 기다리지 않는다) */
  send(message: AgentMessage): Promise<void>
  /** 반환 = 해제 */
  onEvent(listener: (event: AgentEvent) => void): () => void
  close?(): Promise<void>
}

/** --agent 모듈의 default export: AgentClient, 또는 그것을 만드는 함수 */
export type AgentPlugin = AgentClient | ((context: AgentPluginContext) => AgentClient | Promise<AgentClient>)

export interface AgentPluginContext {
  cwd: string
  env: Record<string, string | undefined>
}

export function isAgentClient(value: unknown): value is AgentClient {
  if (typeof value !== "object" || value === null) return false
  const v = value as Record<string, unknown>
  return typeof v.connect === "function" && typeof v.send === "function" && typeof v.onEvent === "function"
}

/** agent 단계의 기대 (각 항목 = 감사 이벤트의 일부) */
export interface AgentExpect {
  /** 순서대로 있어야 하는 이벤트 (사이에 다른 이벤트가 있어도 된다) */
  audit?: Record<string, unknown>[]
  /** 있으면 안 되는 이벤트 */
  none?: Record<string, unknown>[]
}

export interface AgentToolCall {
  name: string
  input?: unknown
  output?: unknown
  ok?: boolean
}

export interface AgentObservation {
  /** idle 까지 갔는가 (false = timeout · error · 취소) */
  ok: boolean
  /** ok 아님 = 이유 ("timeout" · error 이벤트의 메시지 · "cancelled") */
  problem?: string
  /** 보낸 지시문 */
  instruction: string
  /** 관찰 구간에 온 이 에이전트의 감사 이벤트 (오래된 것부터) */
  events: AuditEvent[]
  /** 에이전트가 한 말 */
  messages: string[]
  /** 에이전트 쪽에서 본 도구 호출 */
  tools: AgentToolCall[]
}

export const AGENT_TIMEOUT_MS = 120_000
/** idle 뒤 늦게 오는 감사 이벤트를 기다리는 시간 */
export const AGENT_SETTLE_MS = 500

export interface InstructOptions {
  text: string
  /** 이 에이전트의 호출을 가려내는 조건 (이벤트의 일부) */
  from?: Record<string, unknown>
  timeoutMs?: number
  settleMs?: number
  signal?: AbortSignal
}

const connections = new WeakMap<AgentClient, Promise<void>>()

/** connect 한 번 (같은 AgentClient 로 여러 번 불러도). 실패하면 다음 호출이 다시 시도한다 */
export function connectAgent(agent: AgentClient, signal?: AbortSignal): Promise<void> {
  let connected = connections.get(agent)
  if (!connected) {
    connected = agent.connect(signal ? { signal } : {})
    connections.set(agent, connected)
    connected.catch(() => connections.delete(agent))
  }
  return connected
}

/**
 * 지시 하나를 보내고 idle 까지 서버의 감사 이벤트를 모은다.
 * 관찰 = send 직전부터 idle (+ settleMs) 까지 온 이벤트 중 inspector 자신의 호출 (trace ID) 이 아니고 from 에 맞는 것.
 * 시작 시각 (at) 이 send 보다 이른 이벤트는 뺀다: 감사 출처가 연결할 때 다시 보내 주는 예전 이벤트 (서버와 시계가 같다고 본다)
 */
export async function instructAgent(inspector: Inspector, agent: AgentClient, options: InstructOptions): Promise<AgentObservation> {
  const started = Date.now()
  const received: AuditEvent[] = []
  const messages: string[] = []
  const tools: AgentToolCall[] = []
  let finish: (problem: string | undefined) => void = () => {}
  const finished = new Promise<string | undefined>((resolve) => (finish = resolve))
  const stopAudit = inspector.subscribe((event) => {
    if (event.type === "audit") received.push(event.event)
  })
  const stopAgent = agent.onEvent((event) => {
    if (event.type === "text") messages.push(event.text)
    else if (event.type === "tool") {
      const { type: _type, ...call } = event
      tools.push(call)
    } else if (event.type === "idle") finish(undefined)
    else if (event.type === "error") finish(event.message)
  })
  const timer = setTimeout(() => finish("timeout"), options.timeoutMs ?? AGENT_TIMEOUT_MS)
  const onAbort = (): void => finish("cancelled")
  options.signal?.addEventListener("abort", onAbort, { once: true })
  if (options.signal?.aborted) finish("cancelled")
  let problem: string | undefined
  try {
    try {
      await agent.send({ text: options.text })
    } catch (error) {
      finish(`send failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    problem = await finished
    // 감사 이벤트는 호출보다 늦게 올 수 있다 (감사 출처의 전달 지연)
    if (problem === undefined) await new Promise((resolve) => setTimeout(resolve, options.settleMs ?? AGENT_SETTLE_MS))
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener("abort", onAbort)
    stopAgent()
    stopAudit()
  }
  const own = new Set(inspector.history().map((record) => record.traceId))
  const events = received.filter((event) => {
    if (event.traceId !== undefined && own.has(event.traceId)) return false
    const at = Date.parse(event.at)
    if (Number.isFinite(at) && at < started) return false
    return options.from === undefined || matches(options.from, event)
  })
  // 에이전트가 한 말 · 도구 호출에 프로필의 비밀 값이 섞여 있으면 가린다 (감사 이벤트는 받을 때 이미 가렸다)
  return inspector.redact({
    ok: problem === undefined,
    ...(problem !== undefined ? { problem } : {}),
    instruction: options.text,
    events,
    messages,
    tools,
  })
}

/** 기대와 관찰한 이벤트 비교. 못 찾은 audit 항목 · 걸린 none 항목 = failures */
export function checkAudit(expect: AgentExpect | undefined, events: readonly AuditEvent[], failures: Failure[]): void {
  let next = 0
  for (const [i, pattern] of (expect?.audit ?? []).entries()) {
    const found = events.findIndex((event, index) => index >= next && matches(pattern, event))
    if (found >= 0) {
      next = found + 1
      continue
    }
    // 같은 명령어의 이벤트를 보여 준다 (무엇이 달랐는지). 순서만 틀린 경우도 여기에 나온다
    const same = typeof pattern.command === "string" ? events.filter((event) => event.command === pattern.command) : events
    failures.push({ path: `audit.${i}`, expected: pattern, actual: same.map(summarizeAudit) })
  }
  for (const [i, pattern] of (expect?.none ?? []).entries()) {
    const hit = events.find((event) => matches(pattern, event))
    if (hit) failures.push({ path: `none.${i}`, expected: pattern, actual: summarizeAudit(hit) })
  }
}

/** 실패 항목에 싣는 이벤트 요약 (입력 · 요약문 제외) */
export function summarizeAudit(event: AuditEvent): Record<string, unknown> {
  return {
    command: event.command,
    outcome: event.outcome,
    ...(event.error ? { error: event.error.code } : {}),
    surface: event.surface,
    ...(event.actor ? { actor: event.actor } : {}),
    ...(event.client ? { client: event.client.name } : {}),
    ...(event.approval ? { approval: event.approval } : {}),
    at: event.at,
  }
}
