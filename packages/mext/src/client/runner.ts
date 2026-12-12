import { COMMAND, type Command } from "../command.ts"
import { inputDeclined, MextError, type MextErrorCode, type MextErrorDetails } from "../errors.ts"
import { deprecationWarning, type CommandDeprecation } from "../http/definition.ts"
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
import { credentialStore, envPrefix, type CredentialStore, type StoredCredentials } from "../remote/credentials.ts"
import { isExpired, OAuthFlowError, refreshCredentials } from "../remote/oauth.ts"
import { cliSpecFromJsonSchema, coerceValue, defineCliSpec, parseArgs } from "../cli/args.ts"
import { cliPath, renderHelp } from "../cli/help.ts"
import { askUrl } from "../cli/ask-url.ts"
import { saveContent } from "../cli/media.ts"
import { createLineReader, readAll, type CliIo, type LineReader } from "../cli/io.ts"
import {
  CliInterrupted,
  emitError,
  EXIT,
  errorJson,
  exitCodeOf,
  formatError,
  formatJson,
  formatProgress,
  formatResult,
  type CliErrorFormatter,
} from "../cli/output.ts"
import { APPROVAL_META_KEY, MANIFEST_HASH_META_KEY, TOOLS_META_KEY } from "../mcp/constants.ts"
import { VERSION } from "../version.ts"
import { openSchema, schemaCacheDir, schemaCacheFile, type FetchedHelp, type Schema, type ToolListing } from "./cache.ts"
import { manifestFromTools, manifestHelp, type ClientManifest } from "./manifest.ts"
import { awaitTask, formatTaskStatus, isTaskResult, RemoteTaskError } from "./task.ts"

/**
 * 원격 실행 공용 runner: mext run --url (bin = mext) 과 고객 CLI (bin = cli.bin) 가 같은 코드 경로.
 * 서버 MCP 엔드포인트의 dispatcher 도구 (execute · split 의 query · mutate) 또는 명령어별 도구 (command 노출, §12.2) 호출.
 * 노출 방식 = 번들 형태의 내장 manifest tools, 범용 = server/discover _meta["dev.mext/tools"]. 권한 검사는 서버만.
 * 경로 해석 · help · 플래그 파싱 = HelpSource (캐시 · 내장 manifest · 서버 help, client/cache.ts) 의 입력 스키마 (JSON Schema).
 * 로컬 파싱 실패 (UNKNOWN_COMMAND · INVALID_ARGUMENT) = 서버 help 로 1회 재시도. tools/call 결과의 manifestHash 로 drift 감지.
 * 토큰 = <BIN>_TOKEN, 없으면 저장된 토큰 (<bin> login). 출력 · exit code 는 로컬 모드와 같다.
 * tasks 확장 선언 (§12.6): task 응답 = 종료까지 폴링 (client/task.ts), 결과 처리는 동기와 같다.
 *
 * 이 모듈 (와 import 대상) 은 고객 CLI 번들에 들어간다: Zod · MCP 서버 SDK · 핸들러 · 스캔 · 빌드 코드 import 금지.
 */

export interface RemoteRunOptions {
  /** 실행 파일 이름. 토큰 환경변수 (<BIN>_TOKEN) · 자격 증명 위치 (credentialStore bin) · clientInfo.name */
  bin: string
  /** MCP 엔드포인트 */
  url: string
  /** help · 오류 안내의 명령 접두. "mext run --url <url>" · "myapp" */
  prog: string
  /** login 안내 명령. "mext login --url <url>" · "myapp login" */
  login: string
  /** clientInfo.version */
  version: string
  /**
   * 번들 형태: 내장 manifest 로 help · 경로 해석 · 플래그 파싱 (help 에 네트워크 없음, 명령어 실행만 tools/list · tools/call).
   * 없음 = 범용 형태: 서버 help 조회
   */
  manifest?: ClientManifest
  /** 내장 manifest 의 manifestHash (빌드 시). manifest 와 같이 지정 */
  manifestHash?: string
  /** 사람용 루트 help 뒤에 붙일 텍스트 (고객 CLI 의 login · logout · mcp install 목록) */
  rootHelpFooter?: string
  /** 오류 출력 · exit code 커스텀 (cli.errors). 없음 = mext 기본 */
  formatError?: CliErrorFormatter
}

/** help 출처. 서버 (tools/list → dispatcher help 호출) · 내장 manifest · 스키마 캐시 (client/cache.ts Schema) */
export interface HelpSource {
  /** 대상 ("" = 루트) → help. 없는 대상 = MextError UNKNOWN_COMMAND */
  help(target: string): Promise<Help>
}

export async function runRemote(options: RemoteRunOptions, argv: readonly string[], io: CliIo): Promise<number> {
  const { url, prog } = options
  const tokenEnv = `${envPrefix(options.bin)}_TOKEN`
  const ctx: ReportContext = {
    login: options.login,
    tokenEnv,
    auth: undefined,
    footer: options.rootHelpFooter,
    formatter: options.formatError,
  }
  const lead = { json: false, yes: false, help: false }
  let i = 0
  for (; i < argv.length; i++) {
    const tok = argv[i]!
    if (!tok.startsWith("-") || tok === "-") break
    if (tok === "--json") lead.json = true
    else if (tok === "--yes") lead.yes = true
    else if (tok === "--help" || tok === "-h") lead.help = true
    else return report(usageError(`unknown flag ${tok} before the command`), io, prog, argv.includes("--json"), ctx)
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
  let schema: Schema | undefined
  try {
    if (!/^https?:\/\//i.test(url)) throw usageError(`--url must be an http(s) URL (got "${url}")`)
    session = openSession(options, tokenEnv, io, controller.signal)
    const s = session
    schema = await openRunSchema(options, s, ctx, io)
    const source: HelpSource = schema
    const wantsHelp = lead.help || beforeDashDash.includes("--help") || beforeDashDash.includes("-h")
    let stdin: Promise<string> | undefined
    const readStdin = (): Promise<string> => (stdin ??= readAll(io.stdin))

    // 경로 해석 · 플래그 파싱 (로컬). 실패하면 서버 help 로 1회 재시도
    const plan = async (): Promise<Plan> => {
      // <prog> help [target...]
      if (rest[0] === "help") {
        const tokens = rest.slice(1).filter((t) => !t.startsWith("-"))
        const resolved = await resolveRemotePath(source, tokens)
        if (resolved.consumed < tokens.length) throw await unknownAt(source, resolved, tokens.slice(resolved.consumed))
        return { kind: "help", help: resolved.help }
      }
      const resolved = await resolveRemotePath(source, rest)
      const { help, consumed } = resolved
      const command = help.kind === "command" ? help : help.kind === "namespace" ? help.command : undefined
      const next = rest[consumed]
      const acceptsPositional = command !== undefined && command.positional.length > 0
      if (help.kind !== "command" && next !== undefined && !next.startsWith("-") && !acceptsPositional) {
        throw await unknownAt(source, resolved, rest.slice(consumed))
      }
      if (wantsHelp) return { kind: "help", help }
      if (!command) return { kind: "namespace", help }
      const entry = entryFromHelp(command)
      const parsed = await parseArgs(entry, rest.slice(consumed), { readStdin })
      return { kind: "run", command, entry, input: parsed.input, yes: parsed.yes }
    }
    let planned: Plan
    try {
      planned = await plan()
    } catch (error) {
      if (!isLocalParseFailure(error) || !schema.refetch()) throw error
      try {
        planned = await plan()
      } catch (retryError) {
        // 재조회 실패 (오프라인 등) = 원래 로컬 오류
        if (retryError instanceof RemoteTransportError || retryError instanceof RemoteRpcError) throw error
        throw retryError
      }
    }

    if (planned.kind === "help") return printHelp(planned.help, io, prog, json, ctx)
    if (planned.kind === "namespace") {
      const { help } = planned
      const id = help.kind === "namespace" ? help.id : ""
      const error = new MextError(
        "UNKNOWN_COMMAND",
        id === "" ? "No command given." : `"${cliPath(id)}" is a namespace. Specify a command.`,
        { command: id, suggested: [], usage: id === "" ? "help" : `help ${id}` },
      )
      if (json) return report(error, io, prog, true, ctx)
      const text = `${formatError(error, prog)}\n${helpText(help, prog, ctx)}`
      return emitError(io, { body: errorBody(error), text, exitCode: EXIT.usage, json: false }, ctx.formatter)
    }

    const { command, entry } = planned
    if (command.deprecated !== undefined) io.stderr.write(deprecationWarning(entry.id, command.deprecated))
    const yes = lead.yes || planned.yes
    // command 노출 (§12.2) = 도구 이름 = 정식 ID, 인자 = input. 그 외 = dispatcher { command, args }
    const exposed = (await exposureOf(options, schema)) === "command"
    const tool = exposed ? { name: entry.id, inputSchema: command.inputSchema } : commandTool(dispatcherOf(url, await schema.tools()), command)
    const input = planned.input as Record<string, unknown>
    // 명령어별 도구 (command 노출 · 별도 도구 §12.2) = 인자 = input 그대로
    const args = exposed || tool.name === entry.id ? input : { command: entry.id, args: input }
    const onInputRequired = inputHandler(io, lines, yes, json, entry.id, controller.signal)
    // 승인 (§4 승인 원격 CLI): --yes = 확인 표시 (client 방식 표면) + confirm 입력 요청 승인 (ask 방식, inputHandler)
    const callOnce = (confirmed: boolean): Promise<CallToolResult> =>
      s.call((o) =>
        s.client.callTool(tool, args, {
          ...o,
          ...(confirmed ? { meta: { [APPROVAL_META_KEY]: { confirmed: true } } } : {}),
          progressToken: "mext-cli",
          onNotification: (method, params) => {
            if (method !== "notifications/progress" || typeof params.progress !== "number") return
            const update: { progress: number; total?: number; message?: string } = { progress: params.progress }
            if (typeof params.total === "number") update.total = params.total
            if (typeof params.message === "string") update.message = params.message
            io.stderr.write(formatProgress(update))
          },
          onInputRequired,
        }),
      )
    let result = await callOnce(yes)
    // 확인 표시 없이 client 방식 표면에 닿음 = TTY 면 로컬 ask 와 같은 프롬프트 → 승인 = 확인 표시를 실어 1회 다시 호출
    if (!yes && io.isTTY && approvalReason(result) === "unconfirmed") {
      const answer = await lines.question(`${confirmationPrompt(command, input)} [y/N] `, controller.signal)
      if (controller.signal.aborted) throw new CliInterrupted()
      if (!/^y(es)?$/i.test((answer ?? "").trim())) throw inputDeclined(entry.id, "confirm")
      result = await callOnce(true)
    }
    // tasks 확장 (§12.6): 종료까지 폴링 → completed result = 동기 결과와 같은 경로 (출력 · exit code)
    if (isTaskResult(result)) {
      result = await awaitTask(result, {
        client: s.client,
        call: (fn) => s.call(fn),
        signal: controller.signal,
        onInputRequired,
        onStatus: (message) => io.stderr.write(formatTaskStatus(message)),
      })
    }
    // drift: 이번 결과는 그대로, 다르면 캐시 stale (다음 실행에서 서버 help)
    schema.observe(metaHash(result))
    if (result.isError === true) throw toolError(result, ctx)
    const value = result.structuredContent === undefined ? textValue(result) : result.structuredContent
    io.stdout.write(json ? formatJson(value) : formatResult(value))
    // 결과 콘텐츠 (spec §4): image · audio · resource_link 블록 = 로컬 실행과 같은 저장 · stderr 줄
    saveContent(result.content ?? [], { command: entry.id, bin: options.bin, env: io.env, cwd: io.cwd, stderr: io.stderr })
    return EXIT.ok
  } catch (error) {
    if (session) ctx.auth = session.auth
    if (controller.signal.aborted) return report(new CliInterrupted(), io, prog, json, ctx)
    return report(error, io, prog, json, ctx)
  } finally {
    io.signal?.removeEventListener("abort", onAbort)
    lines.close()
    await schema?.save()
  }
}

/** 로컬 경로 해석 · 플래그 파싱 결과 */
type Plan =
  | { kind: "help"; help: Help }
  | { kind: "namespace"; help: Help }
  | { kind: "run"; command: CommandHelp; entry: RegisteredCommand; input: unknown; yes: boolean }

/** 서버 도구 노출 방식: 번들 형태 = 내장 manifest tools, 범용 = server/discover _meta["dev.mext/tools"] (스키마 캐시) */
async function exposureOf(options: RemoteRunOptions, schema: Schema): Promise<string | undefined> {
  return options.manifest ? options.manifest.tools : schema.exposure()
}

/** isError 결과가 APPROVAL_REQUIRED 면 그 reason (§4 승인) */
function approvalReason(result: CallToolResult): string | undefined {
  if (result.isError !== true) return undefined
  const sc = result.structuredContent
  const body = isRecord(sc) && isRecord(sc.error) ? sc.error : undefined
  return body?.code === "APPROVAL_REQUIRED" && typeof body.reason === "string" ? body.reason : undefined
}

/** 승인 프롬프트 문구. 로컬 ask (invoke.ts confirmationMessage) 와 같은 형식, 입력 = CLI 가 보낸 값 (invoke.ts 는 Zod 를 import 해 번들에 넣지 않는다) */
function confirmationPrompt(command: CommandHelp, input: Record<string, unknown>): string {
  return `Run ${command.id} with ${JSON.stringify(input)}?${command.destructive ? " This command is destructive." : ""}`
}

/** 서버 help 재조회 대상 로컬 오류 */
function isLocalParseFailure(error: unknown): boolean {
  return error instanceof MextError && (error.code === "UNKNOWN_COMMAND" || error.code === "INVALID_ARGUMENT")
}

/** 결과 _meta["dev.mext/manifestHash"] */
function metaHash(result: CallToolResult): string | undefined {
  const meta = result._meta
  const value = isRecord(meta) ? meta[MANIFEST_HASH_META_KEY] : undefined
  return typeof value === "string" ? value : undefined
}

/** 이번 실행의 스키마 상태: 캐시 파일 (<BIN>_CACHE_DIR · XDG · HOME) · 내장 manifest · 서버 help */
function openRunSchema(options: RemoteRunOptions, s: Session, ctx: ReportContext, io: CliIo): Promise<Schema> {
  const dir = schemaCacheDir(options.bin, io.env)
  return openSchema({
    file: dir === undefined ? undefined : schemaCacheFile(dir, options.url),
    url: options.url,
    client: { bin: options.bin, version: options.version, mext: VERSION },
    ...(options.manifest && options.manifestHash !== undefined
      ? { embedded: { manifest: options.manifest, hash: options.manifestHash } }
      : {}),
    fetchHelp: serverHelpFetcher(s, ctx, options.manifest?.tools),
    fetchTools: async () => {
      // 범용 형태 = 노출 방식을 server/discover 로 (번들 = 내장 manifest, 조회 안 함).
      // 순차: 401 → refresh 1회 규칙 (Session.call) 을 동시 요청이 나눠 쓰지 않게
      const r = await s.call((o) => s.client.listToolsResult(o))
      const exposure = options.manifest ? undefined : await discoverExposure(s)
      if ((options.manifest?.tools ?? exposure) !== "command") dispatcherOf(s.url, r.tools)
      return {
        tools: r.tools,
        ...(r.ttlMs !== undefined ? { ttlMs: r.ttlMs } : {}),
        ...(exposure !== undefined ? { exposure } : {}),
      }
    },
    warn: (message) => io.stderr.write(message),
  })
}

/* 세션: 클라이언트 · 토큰 · dispatcher 도구 */

/** 토큰 출처. undefined = 아직 요청 전 (저장분 미조회) */
type AuthSource = "env" | "stored" | "none" | undefined

interface Tools {
  /** tools/list 결과 */
  list: RemoteTool[]
  /** help 호출 도구 (execute 또는 split 의 query) */
  helpTool: RemoteTool
}

interface Session {
  url: string
  client: RemoteClient
  /** 요청한 토큰 출처 (첫 요청 때 결정) */
  readonly auth: AuthSource
  /** 401 이면 refresh_token 으로 1회 갱신 후 재시도 */
  call<T>(fn: (options: { signal: AbortSignal }) => Promise<T>): Promise<T>
}

/** 네트워크 · 키체인 접근은 첫 요청까지 미룬다 (번들 형태의 help 는 둘 다 없음) */
function openSession(options: RemoteRunOptions, tokenEnv: string, io: CliIo, signal: AbortSignal): Session {
  const { url } = options
  const envToken = io.env[tokenEnv] !== undefined && io.env[tokenEnv] !== "" ? io.env[tokenEnv] : undefined
  const store: CredentialStore | undefined =
    envToken === undefined ? credentialStore({ env: io.env, bin: options.bin }) : undefined
  let stored: StoredCredentials | undefined
  let auth: AuthSource = envToken !== undefined ? "env" : undefined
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
  let loading: Promise<void> | undefined
  const load = (): Promise<void> =>
    (loading ??= (async () => {
      if (!store) return
      stored = await store.get(url).catch(() => undefined)
      if (stored && isExpired(stored)) await refresh()
      auth = stored ? "stored" : "none"
    })())
  const client = createRemoteClient({
    url,
    clientInfo: { name: options.bin, version: options.version },
    token: async () => {
      await load()
      return envToken ?? stored?.access_token
    },
  })
  const call = async <T>(fn: (o: { signal: AbortSignal }) => Promise<T>): Promise<T> => {
    try {
      return await fn({ signal })
    } catch (error) {
      if (error instanceof RemoteUnauthorizedError && (await refresh())) return fn({ signal })
      throw error
    }
  }
  return {
    url,
    client,
    get auth() {
      return auth
    },
    call,
  }
}

/** tools/list 결과 → dispatcher 도구 (execute 또는 query · mutate). 없으면 RemoteTransportError */
function dispatcherOf(url: string, list: RemoteTool[]): Tools {
  const execute = list.find((t) => t.name === "execute")
  const query = list.find((t) => t.name === "query")
  const helpTool = execute ?? query
  if (!helpTool || (!execute && !list.some((t) => t.name === "mutate"))) {
    throw new RemoteTransportError(`${url} does not expose mext dispatcher tools (execute, or query and mutate).`)
  }
  return { list, helpTool }
}

/** 명령어를 호출할 도구: 별도 도구 (standalone, §12.2) → help 의 tool (split) → execute → readOnly 면 query, 아니면 mutate */
function commandTool(tools: Tools, command: CommandHelp): RemoteTool {
  const byName = (name: string | undefined) => (name === undefined ? undefined : tools.list.find((t) => t.name === name))
  // 별도 도구 = 도구 이름 = 정식 ID. 목록에 없으면 (stale 목록) 그 이름으로 그대로 부른다 (서버가 판정)
  if (command.standalone === true) return byName(command.id) ?? { name: command.id, inputSchema: command.inputSchema }
  return byName(command.tool) ?? byName("execute") ?? byName(command.readOnly ? "query" : "mutate") ?? tools.helpTool
}

/** server/discover _meta["dev.mext/tools"]. 없음 · JSON-RPC 오류 (discover 없는 서버 등) = undefined (dispatcher) */
async function discoverExposure(s: Session): Promise<string | undefined> {
  try {
    const result = await s.call((o) => s.client.request("server/discover", {}, o))
    const value = isRecord(result._meta) ? result._meta[TOOLS_META_KEY] : undefined
    return typeof value === "string" ? value : undefined
  } catch (error) {
    if (error instanceof RemoteRpcError) return undefined
    throw error
  }
}

/**
 * 서버 help. dispatcher = help 호출 (tools/call), command 노출 = tools/list 로 만든 manifest 의 help (help 도구 없음).
 * UNKNOWN_COMMAND = 캐시할 결과, 그 외 오류 = throw
 */
function serverHelpFetcher(
  s: Session,
  ctx: ReportContext,
  embeddedExposure: string | undefined,
): (target: string, listing: () => Promise<ToolListing>) => Promise<FetchedHelp> {
  return async (target, listing) => {
    const { tools, exposure } = await listing()
    if ((embeddedExposure ?? exposure) === "command") {
      try {
        return { value: { help: manifestHelp(manifestFromTools(tools), target) }, hash: undefined }
      } catch (error) {
        if (error instanceof MextError && error.code === "UNKNOWN_COMMAND") return { value: { error: error.toJSON() }, hash: undefined }
        throw error
      }
    }
    const { helpTool } = dispatcherOf(s.url, tools)
    const args = target === "" ? { command: "help" } : { command: "help", args: { target } }
    const result = await s.call((o) => s.client.callTool(helpTool, args, o))
    const hash = metaHash(result)
    if (result.isError === true) {
      const error = toolError(result, ctx)
      if (error instanceof MextError && error.code === "UNKNOWN_COMMAND") return { value: { error: error.toJSON() }, hash }
      throw error
    }
    const value = result.structuredContent
    if (!isRecord(value) || (value.kind !== "root" && value.kind !== "namespace" && value.kind !== "command")) {
      throw new RemoteTransportError(`${s.url} returned an unexpected help result.`)
    }
    return { value: { help: value as unknown as Help }, hash }
  }
}

/** 번들 형태: 내장 manifest (네트워크 없음) */
export function manifestHelpSource(manifest: ClientManifest): HelpSource {
  return { help: async (target) => manifestHelp(manifest, target) }
}

/* 경로 해석: 앞쪽 세그먼트 토큰의 가장 긴 접두 (로컬 resolvePath 와 같은 결과) */

interface ResolvedPath {
  help: Help
  consumed: number
  /** 가장 긴 후보의 UNKNOWN_COMMAND (있으면) */
  unknown: MextError | undefined
}

async function resolveRemotePath(source: HelpSource, tokens: readonly string[]): Promise<ResolvedPath> {
  const segs: string[] = []
  for (const t of tokens) {
    if (!isSegment(t)) break
    segs.push(t)
  }
  let unknown: MextError | undefined
  for (let k = segs.length; k >= 0; k--) {
    try {
      return { help: await source.help(segs.slice(0, k).join(".")), consumed: k, unknown }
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

/** 해석되지 않은 경로 → UNKNOWN_COMMAND (suggested · usage) */
async function unknownAt(source: HelpSource, resolved: ResolvedPath, tail: readonly string[]): Promise<MextError> {
  if (resolved.unknown) return resolved.unknown
  const id = resolved.help.kind === "root" ? "" : resolved.help.id
  const first = tail.find((t) => !t.startsWith("-"))
  const candidate = [id, first ?? ""].filter((x) => x !== "").join(".")
  try {
    await source.help(candidate)
  } catch (error) {
    if (error instanceof MextError) return error
    throw error
  }
  return new MextError("UNKNOWN_COMMAND", `Unknown command "${candidate}".`, { command: candidate, suggested: [], usage: "help" })
}

/* help → 로컬 렌더러용 Registry (같은 help 텍스트) */

/** 원격 명령어의 input 자리. CLI 필드는 defineCliSpec (JSON Schema 분석) 이 정하므로 Zod 스키마가 필요 없다 */
const REMOTE_INPUT = { _zod: { def: { shape: {} } } } as unknown as Command["input"]

function commandOf(meta: {
  description: string
  readOnly: boolean
  destructive: boolean
  requiresConfirmation: boolean
  scopes?: readonly string[]
  examples?: readonly unknown[]
  positional?: readonly string[]
  needsApproval?: unknown
  deprecated?: CommandDeprecation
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
    // 조건부 승인 (help 의 needsApproval: "conditional") = help 렌더러용 자리 표시 (호출하지 않는다)
    ...(meta.needsApproval === "conditional" ? { needsApproval: remoteOnly } : {}),
    ...(meta.deprecated !== undefined ? { deprecated: { ...meta.deprecated } } : {}),
    execute() {
      throw new Error("remote command")
    },
  }
}

function remoteOnly(): never {
  throw new Error("remote command")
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

/** 사람용 help 텍스트. 루트면 footer (고객 CLI 내장 명령) 를 붙인다 */
function helpText(help: Help, prog: string, ctx: ReportContext): string {
  const target = help.kind === "root" ? "" : help.id
  const text = renderHelp(registryFromHelp(help), target, { prog })
  return help.kind === "root" && ctx.footer ? `${text}\n${ctx.footer}` : text
}

/** --help --json = help 결과 그대로 (서버 help 의 structuredContent · 내장 manifest help) */
function printHelp(help: Help, io: CliIo, prog: string, json: boolean, ctx: ReportContext): number {
  io.stdout.write(json ? formatJson(help) : helpText(help, prog, ctx))
  return EXIT.ok
}

/* 결과 · 오류 */

const MEXT_CODES: readonly MextErrorCode[] = [
  "UNKNOWN_COMMAND",
  "INVALID_ARGUMENT",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "INPUT_UNAVAILABLE",
  "APPROVAL_REQUIRED",
  "RATE_LIMITED",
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

interface ReportContext {
  /** login 안내 명령 */
  login: string
  /** <BIN>_TOKEN */
  tokenEnv: string
  auth: AuthSource
  /** 루트 help footer */
  footer?: string | undefined
  formatter?: CliErrorFormatter | undefined
}

/** isError 결과 → MextError (code 가 mext 구조화 오류면) 또는 RemoteExecutionError */
function toolError(result: CallToolResult, ctx: ReportContext): Error {
  const sc = result.structuredContent
  const body = isRecord(sc) && isRecord(sc.error) ? sc.error : undefined
  if (!body) return new RemoteExecutionError({ code: "EXECUTION_FAILED", message: textValue(result) ?? "Remote command failed." })
  const { code, message, ...details } = body
  if (typeof code === "string" && (MEXT_CODES as readonly string[]).includes(code)) {
    const text = typeof message === "string" ? message : code
    if (code === "UNAUTHENTICATED") {
      return new MextError("UNAUTHENTICATED", text, { ...(details as MextErrorDetails["UNAUTHENTICATED"]), login: ctx.login })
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
function unauthenticatedFrom(error: RemoteUnauthorizedError, ctx: ReportContext): MextError {
  const data = isRecord(error.data) ? error.data : {}
  const reason =
    data.reason === "invalid_token" || data.reason === "missing_token"
      ? data.reason
      : error.challenge.error === "invalid_token"
        ? "invalid_token"
        : "missing_token"
  let message = typeof data.message === "string" ? data.message : error.message
  if (ctx.auth === "env") message += ` ${ctx.tokenEnv} was rejected.`
  return new MextError("UNAUTHENTICATED", message, { reason, login: ctx.login })
}

function report(error: unknown, io: CliIo, prog: string, json: boolean, ctx: ReportContext): number {
  let e = error
  if (e instanceof RemoteUnauthorizedError) e = unauthenticatedFrom(e, ctx)
  let text = formatError(e, prog)
  if (e instanceof MextError && e.code === "PERMISSION_DENIED" && ctx.auth === "none") {
    const reason = (e.details as MextErrorDetails["PERMISSION_DENIED"]).reason
    if (reason === "anonymous") text += `Run "${ctx.login}" to log in.\n`
  }
  // 확인 표시 없이 거부 (TTY 없음): 로컬 ask 의 안내와 같은 문구
  if (e instanceof MextError && e.code === "APPROVAL_REQUIRED" && (e.details as MextErrorDetails["APPROVAL_REQUIRED"]).reason === "unconfirmed") {
    text += "Pass --yes to approve.\n"
  }
  return emitError(io, { body: errorBody(e), text, exitCode: exitCodeOf(e), json }, ctx.formatter)
}

function errorBody(error: unknown): Record<string, unknown> {
  if (error instanceof RemoteExecutionError) return error.body
  if (
    error instanceof RemoteTransportError ||
    error instanceof RemoteRpcError ||
    error instanceof RemoteInputRequiredError ||
    error instanceof RemoteTaskError ||
    error instanceof OAuthFlowError
  ) {
    const body: Record<string, unknown> = { code: "REMOTE_ERROR", message: error.message }
    if (error instanceof RemoteTransportError && error.kind) {
      body.transport = { kind: error.kind, ...(error.status === undefined ? {} : { status: error.status }) }
    }
    if (error instanceof RemoteRpcError) body.rpc = { code: error.code, status: error.status, data: error.data }
    if (error instanceof RemoteTaskError) {
      body.task = { taskId: error.taskId, status: error.status, ...(error.error ? { error: error.error } : {}) }
    }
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
 * elicitation/create 처리 (clientCapabilities = elicitation.form · url).
 * mode url = 로컬 ctx.ask url 과 같음 (askUrl: --yes 미적용, TTY 없음 · --json = INPUT_UNAVAILABLE). accept · decline.
 * requestedSchema 가 boolean 속성 하나 = 확인: --yes → 승인, TTY → [y/N], 그 외 INPUT_UNAVAILABLE.
 * 그 외 form = TTY 에서 필드별 입력 (스키마 모양으로 변환), TTY 없음 = INPUT_UNAVAILABLE.
 * 응답 = { action: "accept", content }. 이번 라운드 요청에 대한 응답만 보낸다
 */
function inputHandler(
  io: CliIo,
  lines: LineReader,
  yes: boolean,
  json: boolean,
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
        if (typeof params.url !== "string" || !/^https?:\/\//i.test(params.url)) {
          throw new RemoteTransportError(`${command}: url input request without an http(s) url.`)
        }
        const accepted = await askUrl(io, lines, { command, message, url: params.url }, { json, signal })
        out[key] = { action: accepted ? "accept" : "decline" }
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
