import * as z from "zod"
import { COMMAND, type Command } from "../command.ts"
import { MextError, type MextErrorCode, type MextErrorDetails } from "../errors.ts"
import { isSegment } from "../ids.ts"
import type { CommandHelp, Help } from "../mcp/help.ts"
import type { NamespaceInfo, RegisteredCommand, Registry } from "../registry.ts"
import {
  createRemoteClient,
  isRecord,
  RemoteInputRequiredError,
  RemoteRpcError,
  RemoteTransportError,
  RemoteUnauthorizedError,
  type CallToolOptions,
  type CallToolResult,
  type InputRequired,
  type InputResponses,
  type RemoteClient,
  type RemoteTool,
} from "../remote/client.ts"
import { credentialStore, type CredentialStore, type StoredCredentials } from "../remote/credentials.ts"
import { isExpired, OAuthFlowError, refreshCredentials } from "../remote/oauth.ts"
import { cliSpecFromJsonSchema, coerceValue, defineCliSpec, parseArgs } from "./args.ts"
import { cliPath, renderHelp } from "./help.ts"
import { createLineReader, readAll, type CliIo, type LineReader } from "./io.ts"
import { CliInterrupted, EXIT, errorJson, exitCodeOf, formatError, formatJson, formatResult } from "./output.ts"
import { formatProgress, RUN_PROG } from "./run.ts"

/**
 * mext run --url <url> (또는 MEXT_URL) — 원격 실행. 서버 MCP 엔드포인트의 dispatcher 도구 (execute · split 의 query · mutate) 호출.
 * 경로 해석 · help · 플래그 파싱 = 서버 help (dispatcher help) 의 입력 스키마. 권한 검사는 서버만.
 * 토큰 = MEXT_TOKEN, 없으면 저장된 토큰 (mext login --url). 출력 · exit code 는 로컬 모드와 같다.
 */

export interface RemoteTarget {
  url: string
  /** --url 을 뺀 mext run argv */
  argv: string[]
  /** MEXT_URL 에서 왔는지 (help 의 prog 표기) */
  fromEnv: boolean
}

/** mext run argv 앞쪽 플래그의 --url <url> · --url=<url>, 없으면 MEXT_URL. 둘 다 없으면 undefined (로컬) */
export function remoteTarget(argv: readonly string[], env: Record<string, string | undefined>): RemoteTarget | undefined {
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!
    if (!tok.startsWith("-") || tok === "-" || tok === "--") break
    if (tok === "--url" || tok.startsWith("--url=")) {
      const url = tok === "--url" ? argv[i + 1] : tok.slice("--url=".length)
      const rest = [...argv.slice(0, i), ...argv.slice(i + (tok === "--url" ? 2 : 1))]
      return { url: url ?? "", argv: rest, fromEnv: false }
    }
  }
  const url = env.MEXT_URL
  if (url !== undefined && url !== "") return { url, argv: [...argv], fromEnv: true }
  return undefined
}

/** mext login 안내 문구 */
export function loginCommand(url: string): string {
  return `mext login --url ${url}`
}

export async function runRemoteCommand(target: RemoteTarget, io: CliIo): Promise<number> {
  const { argv, url } = target
  const prog = target.fromEnv ? RUN_PROG : `${RUN_PROG} --url ${url}`
  const lead = { json: false, yes: false, help: false }
  let i = 0
  for (; i < argv.length; i++) {
    const tok = argv[i]!
    if (!tok.startsWith("-") || tok === "-") break
    if (tok === "--json") lead.json = true
    else if (tok === "--yes") lead.yes = true
    else if (tok === "--help" || tok === "-h") lead.help = true
    else return report(usageError(`unknown flag ${tok} before the command`), io, prog, argv.includes("--json"), { url })
  }
  const rest = argv.slice(i)
  const beforeDashDash = rest.indexOf("--") < 0 ? rest : rest.slice(0, rest.indexOf("--"))
  const json = lead.json || beforeDashDash.includes("--json")

  const controller = new AbortController()
  const onAbort = (): void => controller.abort(io.signal?.reason)
  if (io.signal?.aborted) onAbort()
  io.signal?.addEventListener("abort", onAbort, { once: true })
  const lines = createLineReader(io)
  let session: Session | undefined
  try {
    if (!/^https?:\/\//i.test(url)) throw usageError(`--url must be an http(s) URL (got "${url}")`)
    session = await openSession(url, io, controller.signal)
    const s = session
    await loadTools(s)

    // mext run --url <url> help [target...]
    if (rest[0] === "help") {
      const tokens = rest.slice(1).filter((t) => !t.startsWith("-"))
      const resolved = await resolveRemotePath(s, tokens)
      if (resolved.consumed < tokens.length) throw await unknownAt(s, resolved, tokens.slice(resolved.consumed))
      return printHelp(resolved.help, io, prog, json)
    }

    const resolved = await resolveRemotePath(s, rest)
    const { help, consumed } = resolved
    const command = help.kind === "command" ? help : help.kind === "namespace" ? help.command : undefined
    const next = rest[consumed]
    const acceptsPositional = command !== undefined && command.positional.length > 0
    if (help.kind !== "command" && next !== undefined && !next.startsWith("-") && !acceptsPositional) {
      throw await unknownAt(s, resolved, rest.slice(consumed))
    }

    const wantsHelp = lead.help || beforeDashDash.includes("--help") || beforeDashDash.includes("-h")
    if (wantsHelp) return printHelp(help, io, prog, json)

    if (!command) {
      const id = help.kind === "namespace" ? help.id : ""
      const error = new MextError(
        "UNKNOWN_COMMAND",
        id === "" ? "No command given." : `"${cliPath(id)}" is a namespace. Specify a command.`,
        { command: id, suggested: [], usage: id === "" ? "help" : `help ${id}` },
      )
      if (json) return report(error, io, prog, true, s)
      io.stderr.write(formatError(error, prog))
      io.stderr.write(`\n${renderRemoteHelp(help, prog)}`)
      return EXIT.usage
    }

    const entry = entryFromHelp(command)
    const parsed = await parseArgs(entry, rest.slice(consumed), { readStdin: () => readAll(io.stdin) })
    const yes = lead.yes || parsed.yes
    const tool = commandTool(s, command)
    const args = { command: entry.id, args: parsed.input as Record<string, unknown> }
    const result = await s.call((options) =>
      s.client.callTool(tool, args, {
        ...options,
        progressToken: "mext-cli",
        onNotification: (method, params) => {
          if (method !== "notifications/progress" || typeof params.progress !== "number") return
          const update: { progress: number; total?: number; message?: string } = { progress: params.progress }
          if (typeof params.total === "number") update.total = params.total
          if (typeof params.message === "string") update.message = params.message
          io.stderr.write(formatProgress(update))
        },
        onInputRequired: inputHandler(io, lines, yes, entry.id, controller.signal),
      }),
    )
    if (result.isError === true) throw toolError(result, s)
    const value = result.structuredContent === undefined ? textValue(result) : result.structuredContent
    io.stdout.write(json ? formatJson(value) : formatResult(value))
    return EXIT.ok
  } catch (error) {
    const where = session ?? { url }
    if (controller.signal.aborted) return report(new CliInterrupted(), io, prog, json, where)
    return report(error, io, prog, json, where)
  } finally {
    io.signal?.removeEventListener("abort", onAbort)
    lines.close()
  }
}

/* 세션: 클라이언트 · 토큰 · dispatcher 도구 */

interface Session {
  url: string
  client: RemoteClient
  /** tools/list 결과 (loadTools) */
  tools: RemoteTool[]
  /** help 호출 도구 (execute 또는 split 의 query) */
  helpTool: RemoteTool
  /** 요청한 토큰 출처 */
  auth: "env" | "stored" | "none"
  /** 401 이면 refresh_token 으로 1회 갱신 후 재시도 */
  call<T>(fn: (options: { signal: AbortSignal }) => Promise<T>): Promise<T>
}

async function openSession(url: string, io: CliIo, signal: AbortSignal): Promise<Session> {
  const envToken = io.env.MEXT_TOKEN !== undefined && io.env.MEXT_TOKEN !== "" ? io.env.MEXT_TOKEN : undefined
  const store: CredentialStore | undefined = envToken === undefined ? credentialStore({ env: io.env }) : undefined
  let stored: StoredCredentials | undefined = store ? await store.get(url).catch(() => undefined) : undefined
  let refreshed = false
  const refresh = async (): Promise<boolean> => {
    if (!store || !stored?.refresh_token || refreshed) return false
    refreshed = true
    try {
      stored = await refreshCredentials(stored)
      await store.set(url, stored).catch(() => {})
      return true
    } catch {
      return false
    }
  }
  if (stored && isExpired(stored)) await refresh()
  const auth: Session["auth"] = envToken !== undefined ? "env" : stored ? "stored" : "none"
  const client = createRemoteClient({ url, token: () => envToken ?? stored?.access_token })
  const call = async <T>(fn: (options: { signal: AbortSignal }) => Promise<T>): Promise<T> => {
    try {
      return await fn({ signal })
    } catch (error) {
      if (error instanceof RemoteUnauthorizedError && (await refresh())) return fn({ signal })
      throw error
    }
  }
  return { url, client, tools: [], helpTool: { name: "execute" }, auth, call }
}

/** tools/list → dispatcher 도구 (execute 또는 query · mutate) */
async function loadTools(s: Session): Promise<void> {
  const tools = await s.call((o) => s.client.listTools(o))
  const execute = tools.find((t) => t.name === "execute")
  const query = tools.find((t) => t.name === "query")
  const helpTool = execute ?? query
  if (!helpTool || (!execute && !tools.some((t) => t.name === "mutate"))) {
    throw new RemoteTransportError(`${s.url} does not expose mext dispatcher tools (execute, or query and mutate).`)
  }
  s.tools = tools
  s.helpTool = helpTool
}

/** 명령어를 호출할 도구: help 의 tool (split) → execute → readOnly 면 query, 아니면 mutate */
function commandTool(s: Session, command: CommandHelp): RemoteTool {
  const byName = (name: string | undefined) => (name === undefined ? undefined : s.tools.find((t) => t.name === name))
  return (
    byName(command.tool) ??
    byName("execute") ??
    byName(command.readOnly ? "query" : "mutate") ??
    s.helpTool
  )
}

async function fetchHelp(s: Session, target: string): Promise<Help> {
  const args = target === "" ? { command: "help" } : { command: "help", args: { target } }
  const result = await s.call((o) => s.client.callTool(s.helpTool, args, o))
  if (result.isError === true) throw toolError(result, s)
  const value = result.structuredContent
  if (!isRecord(value) || (value.kind !== "root" && value.kind !== "namespace" && value.kind !== "command")) {
    throw new RemoteTransportError(`${s.url} returned an unexpected help result.`)
  }
  return value as unknown as Help
}

/* 경로 해석: 앞쪽 세그먼트 토큰의 가장 긴 접두 (로컬 resolvePath 와 같은 결과) */

interface ResolvedPath {
  help: Help
  consumed: number
  /** 가장 긴 후보의 UNKNOWN_COMMAND (있으면) */
  unknown: MextError | undefined
}

async function resolveRemotePath(s: Session, tokens: readonly string[]): Promise<ResolvedPath> {
  const segs: string[] = []
  for (const t of tokens) {
    if (!isSegment(t)) break
    segs.push(t)
  }
  let unknown: MextError | undefined
  for (let k = segs.length; k >= 0; k--) {
    try {
      return { help: await fetchHelp(s, segs.slice(0, k).join(".")), consumed: k, unknown }
    } catch (error) {
      if (k > 0 && error instanceof MextError && error.code === "UNKNOWN_COMMAND") {
        unknown ??= error
        continue
      }
      throw error
    }
  }
  throw new Error("unreachable")
}

/** 해석되지 않은 경로 → 서버의 UNKNOWN_COMMAND (suggested · usage) */
async function unknownAt(s: Session, resolved: ResolvedPath, tail: readonly string[]): Promise<MextError> {
  if (resolved.unknown) return resolved.unknown
  const id = resolved.help.kind === "root" ? "" : resolved.help.id
  const first = tail.find((t) => !t.startsWith("-"))
  const candidate = [id, first ?? ""].filter((x) => x !== "").join(".")
  try {
    await fetchHelp(s, candidate)
  } catch (error) {
    if (error instanceof MextError) return error
    throw error
  }
  return new MextError("UNKNOWN_COMMAND", `Unknown command "${candidate}".`, { command: candidate, suggested: [], usage: "help" })
}

/* help → 로컬 렌더러용 Registry (같은 help 텍스트) */

const REMOTE_INPUT = z.object({})

function commandOf(meta: {
  description: string
  readOnly: boolean
  destructive: boolean
  requiresConfirmation: boolean
  scopes?: readonly string[]
  examples?: readonly unknown[]
  positional?: readonly string[]
}): Command {
  return {
    [COMMAND]: true,
    description: meta.description,
    input: REMOTE_INPUT,
    output: undefined,
    readOnly: meta.readOnly,
    destructive: meta.destructive,
    requiresConfirmation: meta.requiresConfirmation,
    scopes: [...(meta.scopes ?? [])],
    examples: [...(meta.examples ?? [])] as Command["examples"],
    positional: [...(meta.positional ?? [])],
    aliases: [],
    execute() {
      throw new Error("remote command")
    },
  }
}

/** 원격 명령어 help → RegisteredCommand (CLI 필드 = inputSchema 분석) */
export function entryFromHelp(help: CommandHelp): RegisteredCommand {
  const entry: RegisteredCommand = {
    id: help.id,
    command: commandOf(help),
    aliases: [...help.aliases],
    file: undefined,
    inputSchema: help.inputSchema,
    outputSchema: help.outputSchema,
  }
  defineCliSpec(entry, cliSpecFromJsonSchema(help.inputSchema, help.positional))
  return entry
}

function registryFromHelp(help: Help): Registry {
  const commands = new Map<string, RegisteredCommand>()
  const aliases = new Map<string, string>()
  const namespaces = new Map<string, NamespaceInfo>()
  if (help.kind === "command") {
    const entry = entryFromHelp(help)
    commands.set(entry.id, entry)
    for (const a of entry.aliases) aliases.set(a, entry.id)
    namespaces.set("", { id: "", description: undefined, commands: [], namespaces: [] })
    return { commands, aliases, namespaces }
  }
  const id = help.kind === "root" ? "" : help.id
  namespaces.set(id, {
    id,
    description: help.description,
    commands: help.commands.map((c) => c.id),
    namespaces: help.namespaces.map((n) => n.id),
  })
  for (const n of help.namespaces) namespaces.set(n.id, { id: n.id, description: n.description, commands: [], namespaces: [] })
  for (const c of help.commands) {
    commands.set(c.id, {
      id: c.id,
      command: commandOf(c),
      aliases: [],
      file: undefined,
      inputSchema: {},
      outputSchema: undefined,
    })
  }
  if (help.kind === "namespace" && help.command) commands.set(help.command.id, entryFromHelp(help.command))
  return { commands, aliases, namespaces }
}

function renderRemoteHelp(help: Help, prog: string): string {
  const target = help.kind === "root" ? "" : help.id
  return renderHelp(registryFromHelp(help), target, { prog })
}

/** --help --json = 서버 help 의 structuredContent 그대로 */
function printHelp(help: Help, io: CliIo, prog: string, json: boolean): number {
  io.stdout.write(json ? formatJson(help) : renderRemoteHelp(help, prog))
  return EXIT.ok
}

/* 결과 · 오류 */

const MEXT_CODES: readonly MextErrorCode[] = [
  "UNKNOWN_COMMAND",
  "INVALID_ARGUMENT",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "INPUT_UNAVAILABLE",
]

/** 서버 핸들러 예외 등 mext 구조화 오류 외의 도구 오류. --json = 서버 오류 본문 그대로, exit 1 */
export class RemoteExecutionError extends Error {
  readonly body: Record<string, unknown>
  constructor(body: Record<string, unknown>) {
    super(typeof body.message === "string" ? body.message : "Remote command failed.")
    this.name = "RemoteExecutionError"
    this.body = body
  }
}

/** isError 결과 → MextError (code 가 mext 구조화 오류면) 또는 RemoteExecutionError */
function toolError(result: CallToolResult, s: Session): Error {
  const sc = result.structuredContent
  const body = isRecord(sc) && isRecord(sc.error) ? sc.error : undefined
  if (!body) return new RemoteExecutionError({ code: "EXECUTION_FAILED", message: textValue(result) ?? "Remote command failed." })
  const { code, message, ...details } = body
  if (typeof code === "string" && (MEXT_CODES as readonly string[]).includes(code)) {
    const text = typeof message === "string" ? message : code
    if (code === "UNAUTHENTICATED") {
      return new MextError("UNAUTHENTICATED", text, { ...(details as MextErrorDetails["UNAUTHENTICATED"]), login: loginCommand(s.url) })
    }
    return new MextError(code as MextErrorCode, text, details as never)
  }
  return new RemoteExecutionError(body)
}

function textValue(result: CallToolResult): string | undefined {
  const texts = (result.content ?? []).flatMap((c) =>
    isRecord(c) && c.type === "text" && typeof c.text === "string" ? [c.text] : [],
  )
  return texts.length > 0 ? texts.join("\n") : undefined
}

/** 401 → UNAUTHENTICATED (login 안내 포함) */
function unauthenticatedFrom(error: RemoteUnauthorizedError, url: string, auth: Session["auth"] | undefined): MextError {
  const data = isRecord(error.data) ? error.data : {}
  const reason =
    data.reason === "invalid_token" || data.reason === "missing_token"
      ? data.reason
      : error.challenge.error === "invalid_token"
        ? "invalid_token"
        : "missing_token"
  let message = typeof data.message === "string" ? data.message : error.message
  if (auth === "env") message += " MEXT_TOKEN was rejected."
  return new MextError("UNAUTHENTICATED", message, { reason, login: loginCommand(url) })
}

function report(
  error: unknown,
  io: CliIo,
  prog: string,
  json: boolean,
  s: { url: string; auth?: Session["auth"] },
): number {
  let e = error
  if (e instanceof RemoteUnauthorizedError) e = unauthenticatedFrom(e, s.url, s.auth)
  if (json) {
    io.stderr.write(formatJson(errorBody(e)))
    return exitCodeOf(e)
  }
  io.stderr.write(formatError(e, prog))
  if (e instanceof MextError && e.code === "PERMISSION_DENIED" && s.auth === "none") {
    const reason = (e.details as MextErrorDetails["PERMISSION_DENIED"]).reason
    if (reason === "anonymous") io.stderr.write(`Run "${loginCommand(s.url)}" to log in.\n`)
  }
  return exitCodeOf(e)
}

function errorBody(error: unknown): Record<string, unknown> {
  if (error instanceof RemoteExecutionError) return error.body
  if (
    error instanceof RemoteTransportError ||
    error instanceof RemoteRpcError ||
    error instanceof RemoteInputRequiredError ||
    error instanceof OAuthFlowError
  ) {
    const body: Record<string, unknown> = { code: "REMOTE_ERROR", message: error.message }
    if (error instanceof RemoteRpcError) body.rpc = { code: error.code, status: error.status, data: error.data }
    return body
  }
  return errorJson(error)
}

function usageError(message: string): MextError<"INVALID_ARGUMENT"> {
  return new MextError("INVALID_ARGUMENT", message, {
    command: "",
    missing_fields: [],
    issues: [{ path: "", code: "unknown_flag", message }],
    expected_schema: {},
    examples: [],
  })
}

/* MRTR: InputRequiredResult → 프롬프트 → inputResponses */

/**
 * elicitation/create (form) 만 처리 (clientCapabilities = elicitation.form).
 * requestedSchema 가 boolean 속성 하나 = 확인: --yes → 승인, TTY → [y/N], 그 외 INPUT_UNAVAILABLE.
 * 그 외 form = TTY 에서 필드별 입력 (스키마 모양으로 변환), TTY 없음 = INPUT_UNAVAILABLE.
 * 응답 = { action: "accept", content }. 이번 라운드 요청에 대한 응답만 보낸다
 */
function inputHandler(
  io: CliIo,
  lines: LineReader,
  yes: boolean,
  command: string,
  signal: AbortSignal,
): NonNullable<CallToolOptions["onInputRequired"]> {
  const unavailable = (message: string, hint: string) =>
    new MextError("INPUT_UNAVAILABLE", `${command} asked "${message}", but stdin is not a terminal.${hint}`, { command })
  const ask = async (prompt: string): Promise<string> => {
    const answer = await lines.question(prompt, signal)
    if (signal.aborted) throw new CliInterrupted()
    return answer ?? ""
  }
  return async (required: InputRequired): Promise<InputResponses> => {
    const out: InputResponses = {}
    for (const [key, request] of Object.entries(required.inputRequests ?? {})) {
      const params = isRecord(request.params) ? request.params : {}
      const message = typeof params.message === "string" ? params.message : "Input required"
      if (request.method !== "elicitation/create") {
        throw new RemoteTransportError(`${command}: unsupported input request ${request.method}.`)
      }
      if (params.mode === "url") {
        if (!io.isTTY) throw unavailable(message, " Run it in an interactive terminal.")
        await ask(`${message}\n  ${String(params.url)}\nPress Enter when done. `)
        out[key] = { action: "accept" }
        continue
      }
      const schema = isRecord(params.requestedSchema) ? params.requestedSchema : { type: "object", properties: {} }
      const confirmKey = confirmField(schema)
      if (confirmKey !== undefined) {
        if (yes) {
          out[key] = { action: "accept", content: { [confirmKey]: true } }
          continue
        }
        if (!io.isTTY) throw unavailable(message, " Pass --yes to approve.")
        const answer = await ask(`${message} [y/N] `)
        out[key] = { action: "accept", content: { [confirmKey]: /^y(es)?$/i.test(answer.trim()) } }
        continue
      }
      if (!io.isTTY) throw unavailable(message, " Run it in an interactive terminal.")
      io.stderr.write(`${message}\n`)
      const spec = cliSpecFromJsonSchema(schema)
      const content: Record<string, unknown> = {}
      for (const f of spec.fields) {
        const answer = await ask(`  ${f.key}${f.required ? "" : " (optional)"}: `)
        if (answer === "") continue
        if (f.kind.type === "array") {
          const kind = f.kind
          content[f.key] = answer.split(",").map((s) => {
            const r = coerceValue(kind, s.trim())
            return r.ok ? r.value : s
          })
          continue
        }
        const r = coerceValue(f.kind, answer)
        content[f.key] = r.ok ? r.value : answer
      }
      out[key] = { action: "accept", content }
    }
    return out
  }
}

/** requestedSchema 의 속성이 boolean 하나면 그 키 (확인 요청) */
function confirmField(schema: Record<string, unknown>): string | undefined {
  const props = schema.properties
  if (!isRecord(props)) return undefined
  const keys = Object.keys(props)
  if (keys.length !== 1) return undefined
  const p = props[keys[0]!]
  return isRecord(p) && p.type === "boolean" ? keys[0] : undefined
}
