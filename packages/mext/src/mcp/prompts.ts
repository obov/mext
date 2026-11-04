import { ProtocolError, ProtocolErrorCode, type McpServer, type ServerContext } from "@modelcontextprotocol/server"
import { invalidArgument } from "../invoke.ts"
import { hasScope, type Principal } from "../principal.ts"
import type { PromptMessage, PromptSet, RegisteredPrompt } from "../prompt.ts"
import type { RegisteredResource, ResourceSet } from "../resource.ts"
import { PERMISSION_DENIED_RPC_CODE, runHandler, runResourceHandler, type HandlerRunOptions } from "./resources.ts"

/**
 * MCP prompts · completion (§12.3): prompts/list · prompts/get · completion/complete (ref/prompt · ref/resource).
 * SDK McpServer.registerPrompt 는 쓰지 않는다 (인자 completion = completable() 스키마 래퍼, ctx 없음 · 목록 미정렬 ·
 * capability listChanged 기본 true · ref/resource completion = SDK 에 등록한 템플릿만). 저수준 Server.setRequestHandler 로 직접 처리한다
 */

/** completion/complete 결과 최대 값 수 (MCP 사양) */
export const COMPLETION_MAX_VALUES = 100

export interface PromptHandlerOptions extends HandlerRunOptions {
  prompts: PromptSet
}

export interface CompletionHandlerOptions extends HandlerRunOptions {
  prompts?: PromptSet
  resources?: ResourceSet
}

/** server 에 prompts capability { listChanged: false } 선언 + prompts/list · get (프롬프트 없음 = 아무것도 안 함). transport 연결 전에 호출 */
export function installPromptHandlers(server: McpServer, options: PromptHandlerOptions): void {
  if (options.prompts.size === 0) return
  const inner = server.server
  inner.registerCapabilities({ prompts: { listChanged: false } })
  // 목록 = 주체 무관 (tools/list 와 같은 public 캐시). scopes 는 get · completion 에서 검사
  inner.setRequestHandler("prompts/list", () => ({
    prompts: [...options.prompts.values()].map((entry) => ({
      name: entry.name,
      ...(entry.title !== undefined ? { title: entry.title } : {}),
      description: entry.description,
      ...(entry.arguments.length > 0 ? { arguments: entry.arguments.map((a) => ({ ...a })) } : {}),
    })),
  }))
  inner.setRequestHandler("prompts/get", async (request, ctx) => {
    const entry = findPrompt(options.prompts, request.params.name)
    authorize(entry, options.principal)
    const raw = request.params.arguments ?? {}
    // 모듈 로드 · 인자 검증 = render span 밖 (INVALID_ARGUMENT = -32602, 보고 없음)
    const prompt = await entry.load()
    let args: Record<string, unknown> = {}
    if (prompt.args) {
      const parsed = await prompt.args.safeParseAsync(raw)
      if (!parsed.success) {
        const error = invalidArgument(entry.name, raw, parsed.error.issues, entry.argsSchema ?? {}, [])
        const { command: _command, examples: _examples, ...body } = error.toJSON()
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message, { ...body, prompt: entry.name })
      }
      args = parsed.data
    }
    const messages = await runPromptHandler(options, entry, ctx, async (pctx) => toMessages(entry.name, await prompt.render(args, pctx)))
    return { description: entry.description, messages }
  })
}

/**
 * server 에 completions capability + completion/complete. complete 를 가진 프롬프트 · 자원 템플릿이 없으면 아무것도 안 함 (§12 표).
 * 결과 = 앞 100개 + total · hasMore. 없는 인자 · complete 없는 인자 = 빈 결과
 */
export function installCompletionHandler(server: McpServer, options: CompletionHandlerOptions): void {
  if (!hasCompletion(options)) return
  const inner = server.server
  inner.registerCapabilities({ completions: {} })
  inner.setRequestHandler("completion/complete", async (request, ctx) => {
    const { ref, argument } = request.params
    const others = request.params.context?.arguments ?? {}
    if (ref.type === "ref/prompt") {
      if (!options.prompts) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Prompt ${ref.name} not found`, { name: ref.name })
      const entry = findPrompt(options.prompts, ref.name)
      authorize(entry, options.principal)
      if (!entry.complete.includes(argument.name)) return EMPTY_COMPLETION
      return runPromptHandler(options, entry, ctx, async (pctx) => {
        const prompt = await entry.load()
        return completionResult(entry.name, await prompt.complete[argument.name]!(argument.value, { ...pctx, arguments: { ...others } }))
      })
    }
    const uri = ref.uri
    const entry = options.resources?.templates.find((t) => t.uri === uri)
    if (!entry) {
      if (options.resources?.fixed.has(uri)) return EMPTY_COMPLETION
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Resource template ${uri} not found`, { uri })
    }
    authorizeResource(entry, options.principal)
    if (!entry.complete.includes(argument.name)) return EMPTY_COMPLETION
    return runResourceHandler(options, entry, ctx, async (rctx) => {
      const resource = await entry.load()
      return completionResult(entry.uri, await resource.complete[argument.name]!(argument.value, { ...rctx, arguments: { ...others } }))
    })
  })
}

function hasCompletion(options: CompletionHandlerOptions): boolean {
  for (const entry of options.prompts?.values() ?? []) if (entry.complete.length > 0) return true
  return (options.resources?.templates ?? []).some((t) => t.complete.length > 0)
}

const EMPTY_COMPLETION = { completion: { values: [], total: 0, hasMore: false } }

/** complete 반환 → 결과 (앞 100개 + total · hasMore). 문자열 배열 아님 = TypeError (핸들러 오류) */
function completionResult(owner: string, values: unknown): { completion: { values: string[]; total: number; hasMore: boolean } } {
  if (!Array.isArray(values) || values.some((v) => typeof v !== "string")) {
    throw new TypeError(`${owner}: complete must return an array of strings`)
  }
  return {
    completion: {
      values: values.slice(0, COMPLETION_MAX_VALUES) as string[],
      total: values.length,
      hasMore: values.length > COMPLETION_MAX_VALUES,
    },
  }
}

/** 프롬프트 핸들러 (render · complete) 1회: `mext.prompt <이름>` span + 오류 변환 */
function runPromptHandler<T>(
  options: HandlerRunOptions,
  entry: RegisteredPrompt,
  ctx: ServerContext,
  fn: Parameters<typeof runHandler<T>>[3],
): Promise<T> {
  const target = { span: `mext.prompt ${entry.name}`, attributes: { "mext.prompt.name": entry.name }, name: entry.name, info: { prompt: entry.name } }
  return runHandler(options, target, ctx, fn)
}

function findPrompt(prompts: PromptSet, name: string): RegisteredPrompt {
  const entry = prompts.get(name)
  if (!entry) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Prompt ${name} not found`, { name })
  return entry
}

/** scopes 부족 = -32001 + PERMISSION_DENIED 본문 (자원과 같은 형식, prompt = 이름) */
function authorize(entry: RegisteredPrompt, principal: Principal): void {
  const missing = entry.scopes.filter((s) => !hasScope(principal, s))
  if (missing.length === 0) return
  const message = `${entry.name} requires scopes: ${missing.join(", ")}.`
  throw new ProtocolError(PERMISSION_DENIED_RPC_CODE, message, {
    code: "PERMISSION_DENIED",
    message,
    prompt: entry.name,
    reason: "scope",
    required_scopes: [...entry.scopes],
    held_scopes: [...principal.scopes],
  })
}

function authorizeResource(entry: RegisteredResource, principal: Principal): void {
  const missing = entry.scopes.filter((s) => !hasScope(principal, s))
  if (missing.length === 0) return
  const message = `${entry.uri} requires scopes: ${missing.join(", ")}.`
  throw new ProtocolError(PERMISSION_DENIED_RPC_CODE, message, {
    code: "PERMISSION_DENIED",
    message,
    resource: entry.uri,
    reason: "scope",
    required_scopes: [...entry.scopes],
    held_scopes: [...principal.scopes],
  })
}

/** render 반환: string = user 텍스트 메시지 1개, 배열 = 그대로 (role · content 형식 검사). 그 외 = TypeError (핸들러 오류) */
function toMessages(name: string, value: unknown): PromptMessage[] {
  if (typeof value === "string") return [{ role: "user", content: { type: "text", text: value } }]
  if (Array.isArray(value) && value.every(isMessage)) return value as PromptMessage[]
  throw new TypeError(`${name}: render must return a string or an array of { role, content } messages`)
}

function isMessage(value: unknown): boolean {
  const m = value as Partial<PromptMessage> | null
  return (
    typeof m === "object" &&
    m !== null &&
    (m.role === "user" || m.role === "assistant") &&
    typeof m.content === "object" &&
    m.content !== null &&
    typeof m.content.type === "string"
  )
}
