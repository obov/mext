import { isDeclaredError, MextError } from "../errors.ts"
import { invoke, type InvokeOptions } from "../invoke.ts"
import type { JsonSchema, RegisteredCommand, Registry } from "../registry.ts"
import { formatHelp, help, HELP_COMMAND } from "./help.ts"
import {
  createAskSession,
  hasPending,
  inputRequiredResult,
  type InputRequiredResult,
  type InputRound,
  type RequestStateBinding,
  type RequestStateSigner,
} from "./mrtr.ts"

/**
 * MCP 어댑터의 transport 무관 부분: dispatcher 도구 정의 · tools/call 실행 · help · 오류 → 결과 변환.
 * SDK · HTTP 에 의존하지 않는다 (HTTP · stdio 가 공유).
 */

/** execute = 도구 1개 (기본), split = query (readOnly · help) + mutate (그 외) */
export type ToolExposure = "execute" | "split"

export type DispatcherToolName = "execute" | "query" | "mutate"

/** MCP ToolAnnotations 중 mext 가 쓰는 항목 */
export interface DispatcherAnnotations {
  title?: string
  readOnlyHint: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface DispatcherTool {
  name: DispatcherToolName
  description: string
  /** JSON Schema 2020-12. command 에 x-mcp-header: "Command" */
  inputSchema: JsonSchema
  annotations: DispatcherAnnotations
  /** readOnly 명령어만 실행 (split 의 query). 그 외 = PERMISSION_DENIED */
  readOnly: boolean
}

export interface TextContent {
  type: "text"
  text: string
}

/** MCP CallToolResult 와 같은 형태 (SDK 타입 비의존) */
export interface ToolCallResult {
  content: TextContent[]
  /** 성공 = 핸들러 반환값 (undefined 는 null), 오류 = { error: MextError.toJSON() } */
  structuredContent: unknown
  isError?: true
}

/** 핸들러 예외 (MextError 외) 의 결과 code. CLI --json 과 같음 */
export const EXECUTION_ERROR = "EXECUTION_ERROR"

/** 도구 설명에 나열할 명령어 수 상한. 넘으면 help 안내만 */
const DESCRIPTION_COMMAND_LIMIT = 50

/** 노출 방식별 dispatcher 도구 (정렬 순서 고정: execute · query, mutate) */
export function dispatcherTools(registry: Registry, exposure: ToolExposure = "execute"): DispatcherTool[] {
  const all = [...registry.commands.values()]
  if (exposure === "split") {
    const reads = all.filter((e) => e.command.readOnly)
    const writes = all.filter((e) => !e.command.readOnly)
    return [
      {
        name: "query",
        description: describeTool(
          "query",
          "Run a read-only command.",
          reads,
          'Commands that are not read-only are rejected here; call them with the "mutate" tool.',
        ),
        inputSchema: dispatcherInputSchema(),
        annotations: { title: "Query", readOnlyHint: true, destructiveHint: false, idempotentHint: true },
        readOnly: true,
      },
      {
        name: "mutate",
        description: describeTool("mutate", "Run a command that changes state.", writes),
        inputSchema: dispatcherInputSchema(),
        annotations: { title: "Mutate", readOnlyHint: false, destructiveHint: true },
        readOnly: false,
      },
    ]
  }
  const readOnly = all.every((e) => e.command.readOnly)
  return [
    {
      name: "execute",
      description: describeTool("execute", "Run a command.", all),
      inputSchema: dispatcherInputSchema(),
      // 단일 dispatcher 는 최악값 (researches/others.md 9)
      annotations: readOnly
        ? { title: "Execute", readOnlyHint: true, destructiveHint: false }
        : { title: "Execute", readOnlyHint: false, destructiveHint: all.some((e) => e.command.destructive) },
      readOnly: false,
    },
  ]
}

export function findDispatcherTool(tools: readonly DispatcherTool[], name: string): DispatcherTool | undefined {
  return tools.find((t) => t.name === name)
}

export interface DispatchOptions extends Omit<InvokeOptions, "readOnly"> {
  /** help 의 tool 표시용. dispatcherTools 결과 */
  tools?: readonly DispatcherTool[]
  /**
   * MRTR (MCP 2026-07-28). 지정하면 ctx.ask = InputRequiredResult 반환 · 재시도의 inputResponses 로 resolve
   * (ask 옵션 무시). requiresConfirmation 확인도 이 경로
   */
  input?: InputRound & { signer: RequestStateSigner }
}

/** tools/call 결과: 완료 (CallToolResult 형태) 또는 입력 요청 (InputRequiredResult) */
export type DispatchResult = ToolCallResult | InputRequiredResult

/**
 * dispatcher 도구 호출: { command, args } → help 또는 invoke.
 * MextError · 핸들러 예외는 isError 결과로 (throw 하지 않음). 인증 (UNAUTHENTICATED → 401) 은 transport 몫.
 * options.input 이 있으면 ctx.ask 가 InputRequiredResult 를 돌려준다 (mrtr.ts).
 */
export async function callDispatcher(
  registry: Registry,
  tool: DispatcherTool,
  rawArguments: unknown,
  options: DispatchOptions,
): Promise<DispatchResult> {
  try {
    const { command, args } = parseDispatcherArguments(tool, rawArguments)
    if (command === HELP_COMMAND) {
      const target = (args as { target?: unknown } | undefined)?.target
      if (target !== undefined && typeof target !== "string") {
        throw dispatcherArgumentError(tool, "help", "args.target must be a string", [], {
          path: "args.target",
          code: "invalid_type",
          message: "expected string",
        })
      }
      const toolFor = splitToolFor(options.tools)
      const value = help(registry, target, toolFor ? { toolFor } : {})
      return { content: [{ type: "text", text: formatHelp(value, tool.name) }], structuredContent: value }
    }
    const { input, tools: _tools, ...invokeOptions } = options
    const result = input
      ? await invokeRound(registry, tool, command, args, invokeOptions, input)
      : await invoke(registry, command, args, { ...invokeOptions, readOnly: tool.readOnly })
    if ("resultType" in result) return result
    const value = result.value === undefined ? null : result.value
    return { content: [{ type: "text", text: stringify(value) }], structuredContent: value }
  } catch (error) {
    return errorResult(error)
  }
}

/**
 * MRTR 한 라운드: requestState 검증 → ask 세션으로 invoke. 답 없는 ask 가 있으면 (핸들러가 오류를 삼켜도)
 * 결과를 버리고 InputRequiredResult. elicitation 미선언 클라이언트 = ask 미주입 (INPUT_UNAVAILABLE).
 * 선언한 mode 만 요청 (form · url). 미선언 mode 의 ask = INPUT_UNAVAILABLE
 */
async function invokeRound(
  registry: Registry,
  tool: DispatcherTool,
  command: string,
  args: unknown,
  options: Omit<InvokeOptions, "readOnly">,
  input: NonNullable<DispatchOptions["input"]>,
): Promise<{ command: string; value: unknown } | InputRequiredResult> {
  const { ask: _ask, ...rest } = options
  const modes = { form: input.elicitation, url: input.urlElicitation === true }
  if (!modes.form && !modes.url) return invoke(registry, command, args, { ...rest, readOnly: tool.readOnly })
  const binding: RequestStateBinding = {
    principal: `${options.principal.kind}:${options.principal.id}`,
    tool: tool.name,
    command,
    args: args ?? {},
  }
  let answers: Record<string, unknown> = { ...input.inputResponses }
  if (input.requestState !== undefined) {
    const prior = input.signer.verify(input.requestState, binding)
    if (!prior) throw invalidRequestState(tool, command)
    answers = { ...answers, ...prior }
  }
  const session = createAskSession(answers, modes)
  const signal = options.signal ? AbortSignal.any([options.signal, session.signal]) : session.signal
  try {
    const result = await invoke(registry, command, args, { ...rest, signal, ask: session.ask, readOnly: tool.readOnly })
    return hasPending(session) ? inputRequiredResult(session, input.signer, binding) : result
  } catch (error) {
    if (hasPending(session)) return inputRequiredResult(session, input.signer, binding)
    throw error
  }
}

/** 서명 · 만료 · 바인딩 검증 실패한 requestState. 처음부터 다시 호출하도록 안내 */
function invalidRequestState(tool: DispatcherTool, command: string): MextError<"INVALID_ARGUMENT"> {
  return new MextError(
    "INVALID_ARGUMENT",
    `Invalid arguments for ${command}: requestState is invalid or expired. Call ${tool.name} again without requestState and inputResponses.`,
    {
      command,
      missing_fields: [],
      issues: [
        {
          path: "requestState",
          code: "invalid_request_state",
          message: "requestState failed verification (tampered, expired, or for a different call or server key)",
        },
      ],
      expected_schema: tool.inputSchema,
      examples: [],
    },
  )
}

/** 오류 → isError 결과. MextError · CommandError = toJSON, 그 외 = EXECUTION_ERROR (message 만) */
export function errorResult(error: unknown): ToolCallResult {
  const body: Record<string, unknown> & { code: string; message: string } = isDeclaredError(error)
    ? error.toJSON()
    : { code: EXECUTION_ERROR, message: error instanceof Error ? error.message : String(error) }
  return {
    content: [{ type: "text", text: `${body.code}: ${body.message}\n${stringify(body)}` }],
    structuredContent: { error: body },
    isError: true,
  }
}

/** dispatcher 도구 inputSchema. command 를 Mcp-Param-Command 헤더로 복사 (SEP-2243) */
export function dispatcherInputSchema(): JsonSchema {
  return {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: 'Command ID (e.g. "users.get"), or "help" to list namespaces and commands.',
        "x-mcp-header": "Command",
      },
      args: {
        type: "object",
        description: 'Command input. For "help": { "target": "<namespace or command ID>" }.',
        additionalProperties: true,
      },
    },
    required: ["command"],
    additionalProperties: false,
  }
}

function parseDispatcherArguments(tool: DispatcherTool, raw: unknown): { command: string; args: unknown } {
  const input = raw === undefined ? {} : raw
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw dispatcherArgumentError(tool, tool.name, "arguments must be an object", [], {
      path: "",
      code: "invalid_type",
      message: "expected object",
    })
  }
  const { command, args, ...rest } = input as Record<string, unknown>
  if (command === undefined) {
    throw dispatcherArgumentError(tool, tool.name, "missing required: command", ["command"], {
      path: "command",
      code: "invalid_type",
      message: "expected string, received undefined",
    })
  }
  if (typeof command !== "string") {
    throw dispatcherArgumentError(tool, tool.name, "command must be a string", [], {
      path: "command",
      code: "invalid_type",
      message: "expected string",
    })
  }
  const unknownKeys = Object.keys(rest)
  if (unknownKeys.length > 0) {
    throw dispatcherArgumentError(tool, tool.name, `unrecognized keys: ${unknownKeys.join(", ")}`, [], {
      path: "",
      code: "unrecognized_keys",
      message: `Unrecognized keys: ${unknownKeys.join(", ")}. Put command input under "args".`,
    })
  }
  if (args !== undefined && (args === null || typeof args !== "object" || Array.isArray(args))) {
    throw dispatcherArgumentError(tool, command, "args must be an object", [], {
      path: "args",
      code: "invalid_type",
      message: "expected object",
    })
  }
  return { command, args }
}

function dispatcherArgumentError(
  tool: DispatcherTool,
  command: string,
  summary: string,
  missing: string[],
  issue: { path: string; code: string; message: string },
): MextError<"INVALID_ARGUMENT"> {
  return new MextError("INVALID_ARGUMENT", `Invalid arguments for ${command}: ${summary}`, {
    command,
    missing_fields: missing,
    issues: [issue],
    expected_schema: tool.inputSchema,
    examples: [{ command: HELP_COMMAND }],
  })
}

function splitToolFor(tools: readonly DispatcherTool[] | undefined): ((e: RegisteredCommand) => string) | undefined {
  if (!tools || tools.length < 2) return undefined
  const query = tools.find((t) => t.readOnly)?.name
  const mutate = tools.find((t) => !t.readOnly)?.name
  if (query === undefined || mutate === undefined) return undefined
  return (e) => (e.command.readOnly ? query : mutate)
}

function describeTool(name: string, lead: string, commands: readonly RegisteredCommand[], note?: string): string {
  const lines = [
    lead,
    `Arguments: { "command": "<command ID>", "args": { ...input } }. ` +
      `Call ${name}({ "command": "help" }) to list namespaces and commands, ` +
      `${name}({ "command": "help", "args": { "target": "<namespace or command ID>" } }) for input schemas and examples.`,
  ]
  if (note) lines.push(note)
  if (commands.length > 0 && commands.length <= DESCRIPTION_COMMAND_LIMIT) {
    lines.push("", "Commands:")
    for (const e of commands) lines.push(`- ${e.id}: ${firstLine(e.command.description)}`)
  }
  return lines.join("\n")
}

function firstLine(text: string): string {
  return text.split("\n", 1)[0]!.trim()
}

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "null"
  } catch {
    return String(value)
  }
}
