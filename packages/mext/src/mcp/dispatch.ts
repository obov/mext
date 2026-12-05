import { surfaceOf } from "../caller.ts"
import type { ContentBlock } from "../content.ts"
import { exposedRegistry } from "../expose.ts"
import { errorExtras, isDeclaredError, MextError } from "../errors.ts"
import { feedbackHint, feedbackRuntime } from "../feedback.ts"
import { mergeFeatureMeta, toolFeatureMeta, type FeatureMetaEntry } from "../features.ts"
import { randomUUID } from "node:crypto"
import { UrlElicitationRequiredError } from "@modelcontextprotocol/server"
import { approvalLinkOf, invoke, type InvokeOptions, type InvokeResult } from "../invoke.ts"
import type { JsonSchema, RegisteredCommand, Registry } from "../registry.ts"
import { describeCommand } from "../manifest.ts"
import { withDeprecation } from "../http/definition.ts"
import { isAppOnly, uiToolMeta, withoutAppOnly } from "../ui.ts"
import { COMMAND_META_KEY } from "./constants.ts"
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
import type { CreateTaskResult } from "./tasks.ts"
import type { Icon } from "../icons.ts"

/**
 * MCP 어댑터의 transport 무관 부분: dispatcher 도구 정의 · tools/call 실행 · help · 오류 → 결과 변환.
 * SDK · HTTP 에 의존하지 않는다 (HTTP · stdio 가 공유).
 */

/**
 * execute = 도구 1개 (기본), split = query (readOnly · help) + mutate (그 외),
 * command = 명령어 1개 = 도구 1개 (도구 이름 = 명령어 ID, outputSchema, help 없음, §12.2)
 */
export type ToolExposure = "execute" | "split" | "command"

export type DispatcherToolName = "execute" | "query" | "mutate"

/** MCP ToolAnnotations 중 mext 가 쓰는 항목 */
export interface DispatcherAnnotations {
  title?: string
  readOnlyHint: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

/** tools/list 도구 하나. dispatcher (execute · query · mutate) 또는 명령어별 도구 (command 노출) */
export interface DispatcherTool {
  /** dispatcher = DispatcherToolName, command 노출 = 명령어 ID */
  name: string
  description: string
  /** JSON Schema 2020-12. dispatcher = command 에 x-mcp-header: "Command", command 노출 = 명령어 input */
  inputSchema: JsonSchema
  annotations: DispatcherAnnotations
  /** readOnly 명령어만 실행 (split 의 query). 그 외 = PERMISSION_DENIED */
  readOnly: boolean
  /** command 노출: 이 도구가 실행하는 명령어 ID (인자 = 명령어 input 그대로). 없음 = dispatcher ({ command, args }) */
  command?: string
  /** command 노출: output 의 JSON Schema 2020-12 (output 이 있을 때) */
  outputSchema?: JsonSchema
  /** command 노출: tools/list 도구 _meta (COMMAND_META_KEY = CLI 원격의 help · 플래그 파싱용 메타데이터 · ui = MCP Apps 도구 _meta.ui) */
  _meta?: Record<string, unknown>
  /** 화면 전용 명령어 (visibility 에 model 없음) 의 도구. MCP Apps 미지원 클라이언트의 tools/list 에서 뺀다 (specs/apps.md §7) */
  appOnly?: true
  /** execute · split 에 ui 명령어마다 더 등록한 도구 (specs/apps.md §5). 미지원 클라이언트의 tools/list 에서 뺀다 */
  added?: true
  /** execute · split 의 별도 도구 (tool: "standalone", spec §12.2). 미지원 클라이언트에서도 남긴다 (_meta.ui 만 뺀다) */
  standalone?: true
  /** 확장 기능의 _meta 출력 (specs/extensions.md §4). requires 를 채우지 못한 클라이언트의 tools/list 에서 그 키만 뺀다 */
  featureMeta?: readonly FeatureMetaEntry[]
  /** command 노출: 도구 title (명령어 title, 없으면 ID = annotations.title 과 같은 값). dispatcher = annotations.title */
  title?: string
  /** command 노출: 도구 icons (명령어 icons, 인라인 값. spec §4 아이콘) */
  icons?: readonly Icon[]
}

export interface DispatcherToolOptions {
  /** mcp.name (UI 자원 URI, specs/apps.md §4) */
  serverName?: string | undefined
}

export interface TextContent {
  type: "text"
  text: string
}

/** MCP CallToolResult 와 같은 형태 (SDK 타입 비의존) */
export interface ToolCallResult {
  /** 값 text + 결과 콘텐츠 블록 (image · audio · resource_link, spec §4) */
  content: (TextContent | ContentBlock)[]
  /** 성공 = 핸들러 반환값 (undefined 는 null), 오류 = { error: MextError.toJSON() } */
  structuredContent: unknown
  isError?: true
}

/** 핸들러 예외 (MextError 외) 의 결과 code. CLI --json 과 같음 */
export const EXECUTION_ERROR = "EXECUTION_ERROR"

/** 도구 설명에 나열할 명령어 수 상한. 넘으면 help 안내만 */
const DESCRIPTION_COMMAND_LIMIT = 50

/**
 * 노출 방식별 도구 (정렬 순서 고정: execute · query, mutate · 명령어 ID 순).
 * execute · split = dispatcher 뒤에 ui 명령어마다 명령어 도구 1개 (specs/apps.md §5). dispatcher 설명에 화면 전용 명령어는 없다
 */
export function dispatcherTools(registry: Registry, exposure: ToolExposure = "execute", options: DispatcherToolOptions = {}): DispatcherTool[] {
  const all = [...registry.commands.values()]
  if (exposure === "command") return all.map((e) => commandTool(e, options))
  // 별도 도구 (§12.2) = 명령어별 도구 하나 (ui 명령어도 더한 도구를 따로 두지 않는다), ui 명령어 = 더한 도구 (specs/apps.md §5). ID 순
  const extra = all
    .filter((e) => isStandalone(e) || e.ui !== undefined)
    .map((e): DispatcherTool => (isStandalone(e) ? { ...commandTool(e, options), standalone: true } : { ...commandTool(e, options), added: true }))
  // feedback 안내 (specs/feedback.md §4 hints.tool): 이 보기에 feedback 명령어가 있을 때만 (별도 도구면 dispatcher 안내 없음)
  const runtime = feedbackRuntime(registry)
  const feedback = runtime && runtime.hints.tool ? registry.commands.get(runtime.commandId) : undefined
  const hint = runtime && feedback && !isStandalone(feedback) ? feedbackHint(runtime.commandId) : undefined
  return [...dispatchers(all.filter((e) => !isStandalone(e)), exposure, hint), ...extra]
}

/** 별도 도구 명령어 (defineCommand tool: "standalone", spec §12.2) */
export function isStandalone(entry: RegisteredCommand): boolean {
  return entry.command.tool === "standalone"
}

function dispatchers(all: readonly RegisteredCommand[], exposure: "execute" | "split", hint?: string): DispatcherTool[] {
  const listed = all.filter((e) => !isAppOnly(e.ui))
  if (exposure === "split") {
    const reads = listed.filter((e) => e.command.readOnly)
    const writes = listed.filter((e) => !e.command.readOnly)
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
        description: describeTool("mutate", "Run a command that changes state.", writes, hint),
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
      description: describeTool("execute", "Run a command.", listed, hint),
      inputSchema: dispatcherInputSchema(),
      // 단일 dispatcher 는 최악값 (researches/others.md 9)
      annotations: readOnly
        ? { title: "Execute", readOnlyHint: true, destructiveHint: false }
        : { title: "Execute", readOnlyHint: false, destructiveHint: all.some((e) => e.command.destructive) },
      readOnly: false,
    },
  ]
}

/**
 * command 노출의 명령어별 도구 (§12.2). 이름 = 정식 ID (별칭은 도구 아님), annotations = execute 와 같은 계산을 명령어 하나에.
 * _meta[COMMAND_META_KEY] = tools/list 만으로 CLI 원격의 help · 별칭 · positional 을 만들 메타데이터
 */
function commandTool(entry: RegisteredCommand, options: DispatcherToolOptions): DispatcherTool {
  const { id, description: _d, inputSchema: _i, outputSchema: _o, file: _f, ...meta } = describeCommand(entry)
  const c = entry.command
  const toolMeta = toolFeatureMeta(entry.featureMeta)
  // 사람이 읽는 이름 (spec §4 title). 없음 = ID. ChatGPT entrypoint 제목 = title → annotations.title → name
  const title = c.title ?? id
  const tool: DispatcherTool = {
    name: id,
    title,
    // deprecated = 설명 앞에 "Deprecated: use <replacement>." (specs/http.md §6.2)
    description: withDeprecation(c.description, c.deprecated),
    inputSchema: entry.inputSchema,
    annotations: c.readOnly
      ? { title, readOnlyHint: true, destructiveHint: false }
      : { title, readOnlyHint: false, destructiveHint: c.destructive },
    readOnly: false,
    command: id,
    // 확장 기능 출력 = 최상위 키별 병합 (specs/extensions.md §4)
    _meta: mergeFeatureMeta({ [COMMAND_META_KEY]: meta, ...(entry.ui !== undefined ? { ui: uiToolMeta(entry.ui, options.serverName, id) } : {}) }, toolMeta),
  }
  if (toolMeta !== undefined) tool.featureMeta = toolMeta
  if (entry.icons !== undefined) tool.icons = entry.icons
  if (entry.outputSchema !== undefined) tool.outputSchema = entry.outputSchema
  if (isAppOnly(entry.ui)) tool.appOnly = true
  return tool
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
  /**
   * MCP 2025-11-25 요청 (envelope 없음). URL 승인 (§4) 의 "물을 수 없음" = UrlElicitationRequiredError (-32042, MCP 표준) 로 던진다.
   * 2026-07-28 에는 -32042 가 없다 (URL 모드 = InputRequiredResult 만)
   */
  urlElicitationError?: boolean
}

/** tools/call 결과: 완료 (CallToolResult 형태) · 입력 요청 (InputRequiredResult) · task 생성 (options.detach, §12.6) */
export type DispatchResult = ToolCallResult | InputRequiredResult | CreateTaskResult

/**
 * dispatcher 도구 호출: { command, args } → help 또는 invoke. registry = 전체 (expose 판정은 여기와 invoke 가 주체의 표면으로 한다).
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
    // command 노출: 인자 = 명령어 input 그대로 (검증 = invoke 의 Zod safeParse)
    const { command, args } =
      tool.command !== undefined ? { command: tool.command, args: rawArguments } : parseDispatcherArguments(tool, rawArguments)
    if (command === HELP_COMMAND) {
      const target = (args as { target?: unknown } | undefined)?.target
      if (target !== undefined && typeof target !== "string") {
        throw dispatcherArgumentError(tool, "help", "args.target must be a string", [], {
          path: "args.target",
          code: "invalid_type",
          message: "expected string",
        })
      }
      const toolFor = helpToolFor(options.tools)
      // help = 주체의 표면에서 보이는 명령어만 (§4 expose). 실행은 invoke 가 같은 판정을 한다.
      // 화면 전용 명령어 = 목록 · 대상 모두 없다 (호스트가 거를 수 없는 목록, specs/apps.md §5). 호출은 된다
      const view = withoutAppOnly(exposedRegistry(registry, surfaceOf(options.principal, options.transport ?? "local")))
      const value = help(view, target, toolFor ? { toolFor } : {})
      return { content: [{ type: "text", text: formatHelp(value, tool.name) }], structuredContent: value }
    }
    const { input, tools: _tools, urlElicitationError: _legacy, ...invokeOptions } = options
    const result = input
      ? await invokeRound(registry, tool, command, args, invokeOptions, input)
      : await invoke(registry, command, args, { ...invokeOptions, readOnly: tool.readOnly, ...viaOf(tool) })
    if ("resultType" in result) return result
    if (result.detached !== undefined) return result.detached as CreateTaskResult
    return valueResult(result.value, result.content)
  } catch (error) {
    const link = options.urlElicitationError === true ? approvalLinkOf(error) : undefined
    if (link) {
      throw new UrlElicitationRequiredError([{ mode: "url", elicitationId: randomUUID(), url: link.url, message: link.message }], link.message)
    }
    return errorResult(error)
  }
}

/**
 * 핸들러 반환값 → 성공 결과 (undefined = null). task 완료 결과도 같은 변환.
 * 결과 콘텐츠 (spec §4) = 값 text 뒤에 블록. 콘텐츠만 (값 undefined) = 블록만 · structuredContent 없음
 * (null 을 실으면 SDK 가 text "null" 블록을 덧붙인다. 받는 쪽 CLI · 타입 client = null)
 */
export function valueResult(value: unknown, content?: readonly ContentBlock[]): ToolCallResult {
  if (content && value === undefined) return { content: [...content], structuredContent: undefined }
  const structured = value === undefined ? null : value
  return { content: [{ type: "text", text: stringify(structured) }, ...(content ?? [])], structuredContent: structured }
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
): Promise<InvokeResult | InputRequiredResult> {
  const { ask: _ask, ...rest } = options
  const modes = { form: input.elicitation, url: input.urlElicitation === true }
  if (!modes.form && !modes.url) return invoke(registry, command, args, { ...rest, readOnly: tool.readOnly, ...viaOf(tool) })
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
    const result = await invoke(registry, command, args, {
      ...rest,
      signal,
      ask: session.ask,
      readOnly: tool.readOnly,
      ...viaOf(tool),
      // 입력 대기로 끝난 라운드 = 감사 이벤트 없음 (§11.1)
      pendingInput: () => hasPending(session),
    })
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
    : { ...errorExtras(error), code: EXECUTION_ERROR, message: error instanceof Error ? error.message : String(error) }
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

/** dispatcher 도구 호출 = invoke 의 via (별도 도구 명령어 거부, §12.2). 명령어별 도구 = 없음 */
function viaOf(tool: DispatcherTool): { via?: string } {
  return tool.command === undefined ? { via: tool.name } : {}
}

/**
 * help 의 tool 필드: 별도 도구 명령어 = 명령어 ID (§12.2), split = query · mutate. execute 의 그 외 명령어 = 없음.
 * 별도 도구도 split 도 없으면 undefined (help 결과 = 지금과 같다)
 */
function helpToolFor(tools: readonly DispatcherTool[] | undefined): ((e: RegisteredCommand) => string | undefined) | undefined {
  if (!tools) return undefined
  const dispatchers = tools.filter((t) => t.command === undefined)
  const query = dispatchers.find((t) => t.readOnly)?.name
  const mutate = dispatchers.find((t) => !t.readOnly)?.name
  const split = dispatchers.length >= 2 && query !== undefined && mutate !== undefined
  const standalone = tools.some((t) => t.standalone === true)
  if (!split && !standalone) return undefined
  return (e) => (isStandalone(e) ? e.id : split ? (e.command.readOnly ? query : mutate) : undefined)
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
    for (const e of commands) lines.push(`- ${e.id}: ${withDeprecation(firstLine(e.command.description), e.command.deprecated)}`)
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
