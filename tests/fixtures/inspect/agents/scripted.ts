import { createClient } from "@obov/mext/client"
import type { AgentClient, AgentEvent, AgentPluginContext } from "@obov/mext/inspect"

/**
 * 테스트용 에이전트 (LLM 없음): 지시문을 줄마다 읽어 자기 토큰 · 자기 MCP client 로 서버를 호출한다.
 *   call <명령어 ID> [<JSON 입력>]   서버 호출 (실패해도 계속)
 *   say <말>                        말만 한다 (호출 없음)
 *   hang                            idle 을 알리지 않는다
 *   crash <메시지>                   error 이벤트
 * 그 외 줄 = 무시 (에이전트가 알아듣지 못한 말). 다 읽으면 idle
 */
export interface ScriptedAgent extends AgentClient {
  /** 받은 지시문 */
  readonly sent: string[]
  connects: number
  closes: number
}

export function scriptedAgent(options: { url: string; token?: string; failConnect?: string; beforeIdle?: () => Promise<void> }): ScriptedAgent {
  const listeners = new Set<(event: AgentEvent) => void>()
  const emit = (event: AgentEvent): void => {
    for (const listener of listeners) listener(event)
  }
  const client = createClient({
    url: options.url,
    ...(options.token !== undefined ? { token: options.token } : {}),
    clientInfo: { name: "scripted-agent", version: "1.0.0" },
  })
  const work = async (text: string): Promise<void> => {
    for (const line of text.split("\n").map((l) => l.trim())) {
      if (line === "hang") return
      if (line.startsWith("crash")) return emit({ type: "error", message: line.slice(5).trim() || "crashed" })
      if (line.startsWith("say ")) emit({ type: "text", text: line.slice(4) })
      const call = /^call (\S+)(?: (.+))?$/.exec(line)
      if (!call) continue
      const input = call[2] !== undefined ? (JSON.parse(call[2]) as Record<string, unknown>) : {}
      try {
        const output = await client.call(call[1]!, input)
        emit({ type: "tool", name: call[1]!, input, output, ok: true })
      } catch (error) {
        emit({ type: "tool", name: call[1]!, input, output: error instanceof Error ? error.message : String(error), ok: false })
      }
    }
    await options.beforeIdle?.()
    emit({ type: "idle" })
  }
  const agent: ScriptedAgent = {
    name: "scripted",
    sent: [],
    connects: 0,
    closes: 0,
    async connect() {
      agent.connects++
      if (options.failConnect !== undefined) throw new Error(options.failConnect)
    },
    async send(message) {
      agent.sent.push(message.text)
      // 전달만 확인하고 돌아간다 (일은 그 뒤에 한다)
      setTimeout(() => void work(message.text), 0)
    },
    onEvent(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    async close() {
      agent.closes++
    },
  }
  return agent
}

/** mext inspect run --agent tests/fixtures/inspect/agents/scripted.ts */
export default (context: AgentPluginContext): AgentClient => {
  const url = context.env.SCRIPTED_AGENT_URL
  if (url === undefined || url === "") throw new Error("SCRIPTED_AGENT_URL is not set")
  const token = context.env.SCRIPTED_AGENT_TOKEN
  return scriptedAgent({ url, ...(token !== undefined ? { token } : {}) })
}
