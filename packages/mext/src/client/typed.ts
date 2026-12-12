import type { ContentBlock } from "../content.ts"
import { MextError } from "../errors.ts"
import { APPROVAL_META_KEY, COMMAND_META_KEY, MANIFEST_HASH_META_KEY, TOOLS_META_KEY } from "../mcp/constants.ts"
import type { ToolExposure } from "../mcp/dispatch.ts"
import type { Help } from "../mcp/help.ts"
import { resolveReconnect, runReconnect, type ReconnectStream } from "./reconnect.ts"
import {
  createRemoteClient,
  isRecord,
  RemoteInputRequiredError,
  RemoteRpcError,
  RemoteTransportError,
  RemoteUnauthorizedError,
  TASKS_EXTENSION_ID,
  type CallToolOptions,
  type CallToolResult,
  type InputRequired,
  type InputRequestObject,
  type InputResponses,
  type RemoteClient,
  type RemoteTool,
} from "../remote/client.ts"
import { VERSION } from "../version-constant.ts"
import { createHttpMode } from "./http.ts"
import { manifestFromTools, manifestHelp } from "./manifest.ts"
import { awaitTask, isTaskResult, RemoteTaskError } from "./task.ts"
import { missingFields, validateValue } from "./validate.ts"
import type {
  AnyCommands,
  CallArgs,
  CallOptions,
  ClientOptions,
  CommandInfo,
  CommandList,
  CommandMap,
  CommandSchemas,
  CommandSummary,
  InputAnswer,
  InputRequestInfo,
  NamespaceSummary,
  RequestOptions,
  SafeResult,
  ServerInfo,
  SubscribeOptions,
  Subscription,
  ReconnectTarget,
  SubscriptionEnd,
  TaskHandle,
  TaskStatus,
} from "./types.ts"

/**
 * 타입 client (specs/client.md). 고객 CLI (client/runner.ts) 와 같은 원격 호출 코드 위의 얇은 계층:
 * 전송 · MRTR 재시도 = remote/client.ts, task 폴링 = client/task.ts, command 노출의 목록 = client/manifest.ts.
 * 이 모듈 (와 import 대상) 은 브라우저 번들에 들어간다: Node 내장 모듈 · Zod · MCP 서버 SDK import 금지.
 * 자격 증명 (token · headers) 은 요청마다 호출자 함수에서 받고 저장하지 않는다
 */

export { APPROVAL_META_KEY }

/** 결과 _meta 의 serverInfo 키 (MCP 2026-07-28) */
const SERVER_INFO_META_KEY = "io.modelcontextprotocol/serverInfo"

/** 진행률을 받을 때 싣는 progressToken */
const PROGRESS_TOKEN = "mext-client"

/** dispatcher 도구 (execute · query · mutate) 의 command 인자 = Mcp-Param-Command 헤더 (mext.md §6) */
const DISPATCHER_INPUT_SCHEMA = { type: "object", properties: { command: { type: "string", "x-mcp-header": "Command" } } }

/**
 * 호출 실패. code = 서버 구조화 오류 code (UNKNOWN_COMMAND · INVALID_ARGUMENT · PERMISSION_DENIED · APPROVAL_REQUIRED ·
 * CommandError code …) 또는 client code (UNAUTHENTICATED · REMOTE_ERROR · INPUT_UNAVAILABLE). 모르는 code 도 그대로 전달
 */
export class CallError<Code extends string = string> extends Error {
  readonly code: Code
  /** 본문의 code · message 외 필드 */
  readonly details: Record<string, unknown>
  /** 서버 본문 그대로 { code, message, ...details } */
  readonly body: Record<string, unknown>
  /** 호출한 명령어 ID */
  readonly command: string
  /** HTTP status (401 · JSON-RPC 오류 · 전송 실패 http · stream = 받은 응답의 상태, stream 은 200 일 수 있다) */
  readonly status: number | undefined

  constructor(body: Record<string, unknown> & { code: Code; message: string }, command: string, options: { status?: number; cause?: unknown } = {}) {
    super(body.message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = "CallError"
    this.code = body.code
    const { code: _code, message: _message, ...details } = body
    this.details = details
    this.body = body
    this.command = command
    this.status = options.status
  }
}

export function isCallError<Code extends string = string>(error: unknown, code?: Code): error is CallError<Code> {
  return error instanceof CallError && (code === undefined || error.code === code)
}

export interface MextClient<C extends CommandMap<C> = AnyCommands> {
  /** MCP 엔드포인트 (HTTP 모드 = HTTP API 기준) */
  readonly url: string
  /** HTTP 모드의 API 버전. MCP 모드 = undefined */
  readonly version: string | undefined
  /** 명령어 호출. 성공 = 핸들러 반환값. 실패 = CallError (취소 = signal.reason) */
  call<K extends keyof C & string>(id: K, ...args: CallArgs<C[K]["input"]>): Promise<C[K]["output"]>
  /** call 과 같고 CallError 를 던지지 않는다 (취소 · 호출 코드 콜백의 예외는 던진다) */
  safeCall<K extends keyof C & string>(id: K, ...args: CallArgs<C[K]["input"]>): Promise<SafeResult<C[K]["output"], CallError>>
  /** 이 호출자에게 보이는 네임스페이스 · 명령어 요약 */
  commands(options?: RequestOptions): Promise<CommandList>
  /** 명령어 하나 (ID · 별칭) 의 스키마 · 메타데이터. 없음 = CallError UNKNOWN_COMMAND */
  describe(id: string, options?: RequestOptions): Promise<CommandInfo>
  /** 서버 help 그대로 (target 없음 = 루트). command 노출 = tools/list 로 만든 같은 모양. HTTP 모드 = TypeError */
  help(target?: string, options?: RequestOptions): Promise<Help>
  /** 노출 방식 · manifestHash · serverInfo. HTTP 모드 = TypeError */
  server(options?: RequestOptions): Promise<ServerInfo>
  /** 이미 만든 task 의 조회 · 대기 · 취소. HTTP 모드 = TypeError (task 명령어도 동기 응답) */
  task(taskId: string): TaskHandle
  /** 자원 갱신 알림 구독 (subscriptions/listen). 서버 ack 후 resolve. ack 전 실패 = CallError (취소 = signal.reason). 선택 reconnect = 첫 ack 뒤 자동 재구독 (미지정 = 없음). HTTP 모드 = TypeError */
  subscribe(uris: readonly string[], options?: SubscribeOptions): Promise<Subscription>
  /** 목록 · 스키마 · 노출 방식 캐시 비움 */
  refresh(): void
}

export function createClient<C extends CommandMap<C> = AnyCommands>(options: ClientOptions): MextClient<C> {
  const baseFetch: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init))
  const headersOf = options.headers
  const tokenOf = options.token
  /** target = 재구독 시도 한 번의 url · headers 덮어쓰기 (client headers 위). 없으면 기본 연결 */
  const makeRemote = (target?: ReconnectTarget): RemoteClient =>
    createRemoteClient({
      url: target?.url ?? options.url,
      clientInfo: options.clientInfo ?? { name: "mext-client", version: VERSION },
      ...(options.extensions ? { extensions: options.extensions } : {}),
      ...(tokenOf !== undefined ? { token: typeof tokenOf === "function" ? tokenOf : () => tokenOf } : {}),
      fetch: (async (input, init) => {
        const extra = typeof headersOf === "function" ? await headersOf() : headersOf
        if (!extra && !target?.headers) return baseFetch(input, init)
        const headers = new Headers(init?.headers)
        for (const [name, value] of Object.entries(extra ?? {})) headers.set(name, value)
        for (const [name, value] of Object.entries(target?.headers ?? {})) headers.set(name, value)
        return baseFetch(input, { ...init, headers })
      }) as typeof fetch,
    })
  const remote = makeRemote()

  /* 런타임 검사 · 개발 모드 경고 (specs/http.md §11) */
  const dev = isDevelopment()
  const validate = options.validate ?? (dev ? "both" : "input")
  const warned = new Set<string>()
  const warn = (key: string, message: string): void => {
    if (!dev || warned.has(key)) return
    warned.add(key)
    console.warn(message)
  }
  const version = options.version
  const schemasOf = (id: string): CommandSchemas | undefined =>
    version !== undefined ? options.schemas?.versions?.[version]?.commands[id] : options.schemas?.commands?.[id]
  const checkInput = (id: string, input: Record<string, unknown>): void => {
    if (validate !== "input" && validate !== "both") return
    const schema = schemasOf(id)?.input
    if (schema === undefined) return
    const issues = validateValue(schema, input)
    if (issues.length === 0) return
    const missing = missingFields(issues)
    const summary = missing.length > 0 ? `missing required: ${missing.join(", ")}` : issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ")
    throw new CallError(
      { code: "INVALID_ARGUMENT", message: `Invalid arguments for ${id}: ${summary}`, command: id, missing_fields: missing, issues, expected_schema: schema, examples: [], source: "client" },
      id,
    )
  }
  const checkOutput = (id: string, value: unknown): void => {
    if (validate !== "output" && validate !== "both") return
    const schema = schemasOf(id)?.output
    if (schema === undefined) return
    const issues = validateValue(schema, value)
    if (issues.length === 0) return
    throw new CallError(
      {
        code: "RESPONSE_MISMATCH",
        message: `${id}: the response does not match the generated output schema (regenerate with mext types, or check the deployed server).`,
        command: id,
        issues,
        source: "client",
      },
      id,
    )
  }
  /** 생성 파일 · 서버 불일치 (MCP = manifestHash, HTTP = Mext-Contract) = 개발 모드 경고 1회 */
  const compare = (kind: "manifestHash" | "contract", got: string | undefined): void => {
    const expected = kind === "contract" ? options.schemas?.versions?.[version ?? ""]?.contract : options.schemas?.manifestHash
    if (got === undefined || expected === undefined || got === expected) return
    warn(
      kind,
      kind === "contract"
        ? `mext: the server's ${version} contract differs from the generated schemas. Regenerate with mext types, or check which server version is deployed.`
        : "mext: the server's manifestHash differs from the generated schemas. Regenerate with mext types, or check which server version is deployed (servers using expose send a per-caller manifestHash).",
    )
  }
  const http =
    version === undefined
      ? undefined
      : createHttpMode({
          url: options.url,
          version,
          fetch: (async (input, init) => {
            const extra = typeof headersOf === "function" ? await headersOf() : headersOf
            if (!extra) return baseFetch(input, init)
            const headers = new Headers(init?.headers)
            for (const [name, value] of Object.entries(extra)) headers.set(name, value)
            return baseFetch(input, { ...init, headers })
          }) as typeof fetch,
          ...(tokenOf !== undefined ? { token: typeof tokenOf === "function" ? tokenOf : () => tokenOf } : {}),
          clientInfo: options.clientInfo ?? { name: "mext-client", version: VERSION },
          warn,
        })
  const mcpOnly = (method: string): never => {
    throw new TypeError(`client.${method}() is MCP mode only. This client uses the HTTP API (version ${version}); create a client without version for it.`)
  }

  /* 캐시 (메모리). manifestHash 가 바뀐 것을 보면 비운다 */
  let server: Promise<ServerInfo> | undefined
  let listing: Promise<RemoteTool[]> | undefined
  let helps = new Map<string, Promise<Help>>()
  /** 별도 도구 명령어 (mext.md §12.2): 부른 ID · 별칭 → 도구 이름 (정식 ID). dispatcher 의 UNKNOWN_COMMAND details.tool 로 배운다 */
  const standaloneIds = new Map<string, string>()
  let knownHash: string | undefined
  const refresh = (): void => {
    server = undefined
    listing = undefined
    helps = new Map()
    knownHash = undefined
  }
  const observe = (hash: string | undefined): void => {
    if (hash === undefined) return
    if (knownHash !== undefined && knownHash !== hash) refresh()
    knownHash = hash
  }
  /** 실패한 조회는 캐시에 남기지 않는다 */
  const cached = <T>(get: () => Promise<T> | undefined, set: (p: Promise<T> | undefined) => void, load: () => Promise<T>): Promise<T> => {
    const existing = get()
    if (existing) return existing
    const p = load()
    set(p)
    p.catch(() => {
      if (get() === p) set(undefined)
    })
    return p
  }

  const tools = (o: RequestOptions): Promise<RemoteTool[]> =>
    cached(
      () => listing,
      (p) => (listing = p),
      () => remote.listTools(sig(o)),
    )

  const loadServer = async (o: RequestOptions): Promise<ServerInfo> => {
    let discover: Record<string, unknown> | undefined
    try {
      discover = await remote.request("server/discover", {}, sig(o))
    } catch (error) {
      // discover 없는 서버 = 도구 이름으로 추정
      if (!(error instanceof RemoteRpcError)) throw error
    }
    const meta = isRecord(discover?._meta) ? discover._meta : {}
    const declared = options.tools ?? meta[TOOLS_META_KEY]
    const exposure: ToolExposure = isExposure(declared) ? declared : exposureOfTools(await tools(o))
    const info: ServerInfo = { tools: exposure, tasks: false }
    if (typeof meta[MANIFEST_HASH_META_KEY] === "string") {
      info.manifestHash = meta[MANIFEST_HASH_META_KEY]
      observe(info.manifestHash)
    }
    // 2026-07-28 = 결과 _meta 의 serverInfo (2025 initialize 결과는 최상위)
    const reported = meta[SERVER_INFO_META_KEY] ?? discover?.serverInfo
    const serverInfo = isRecord(reported) ? reported : {}
    if (typeof serverInfo.name === "string") info.name = serverInfo.name
    if (typeof serverInfo.version === "string") info.version = serverInfo.version
    if (typeof discover?.instructions === "string") info.instructions = discover.instructions
    const capabilities = isRecord(discover?.capabilities) ? discover.capabilities : {}
    info.tasks = isRecord(capabilities.extensions) && isRecord(capabilities.extensions[TASKS_EXTENSION_ID])
    return info
  }
  const serverInfo = (o: RequestOptions): Promise<ServerInfo> =>
    cached(
      () => server,
      (p) => (server = p),
      () => loadServer(o),
    )
  const exposureOf = async (o: RequestOptions): Promise<ToolExposure> => options.tools ?? (await serverInfo(o)).tools

  /** help 1회 (캐시). command 노출 = tools/list 로 만든 manifest 의 help (help 도구 없음) */
  const help = (target: string, o: RequestOptions): Promise<Help> =>
    cached(
      () => helps.get(target),
      (p) => (p ? helps.set(target, p) : helps.delete(target)),
      async () => {
        const exposure = await exposureOf(o)
        if (exposure === "command") return withToolMeta(manifestHelp(manifestFromTools(await tools(o)), target), await tools(o))
        const args = target === "" ? { command: "help" } : { command: "help", args: { target } }
        const result = await remote.callTool(dispatcherTool(exposure === "split" ? "query" : "execute"), args, sig(o))
        observe(metaHash(result))
        if (result.isError === true) throw toolError(result, target)
        const value = result.structuredContent
        if (!isRecord(value) || (value.kind !== "root" && value.kind !== "namespace" && value.kind !== "command")) {
          throw new RemoteTransportError(`${options.url} returned an unexpected help result.`)
        }
        return value as unknown as Help
      },
    )

  const describe = async (id: string, o: RequestOptions): Promise<CommandInfo> => {
    const value = await help(id, o)
    const command = value.kind === "command" ? value : value.kind === "namespace" ? value.command : undefined
    if (!command) {
      throw new CallError(
        { code: "UNKNOWN_COMMAND", message: id === "" ? "No command given." : `"${id}" is a namespace, not a command.`, command: id, suggested: [], usage: id === "" ? "help" : `help ${id}` },
        id,
      )
    }
    const { kind: _kind, ...info } = command
    return info as unknown as CommandInfo
  }

  const commands = async (o: RequestOptions): Promise<CommandList> => {
    const root = await help("", o)
    if (root.kind !== "root") throw new RemoteTransportError(`${options.url} returned an unexpected help result.`)
    const namespaces: NamespaceSummary[] = []
    const list: CommandSummary[] = [...(root.commands as unknown as CommandSummary[])]
    // 네임스페이스마다 help 1회 (너비 우선). command 노출 = 캐시된 tools/list 에서 계산 (요청 없음)
    for (let queue = [...root.namespaces]; queue.length > 0; ) {
      const next: typeof queue = []
      for (const ns of queue) namespaces.push(ns)
      for (const value of await Promise.all(queue.map((ns) => help(ns.id, o)))) {
        if (value.kind !== "namespace") continue
        list.push(...(value.commands as unknown as CommandSummary[]))
        next.push(...value.namespaces)
      }
      queue = next
    }
    const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    const out: CommandList = { namespaces: namespaces.sort(byId), commands: list.sort(byId) }
    if (root.description !== undefined) out.description = root.description
    return out
  }

  /** 명령어를 호출할 도구 · 인자 (노출 방식별, specs/client.md §2.2) */
  const target = async (id: string, input: Record<string, unknown>, o: RequestOptions): Promise<{ tool: RemoteTool; args: Record<string, unknown> }> => {
    const exposure = await exposureOf(o)
    if (exposure === "command") return { tool: { name: id }, args: input }
    // 별도 도구 (mext.md §12.2) = 명령어 ID 도구, 인자 = input. 알게 된 ID (UNKNOWN_COMMAND details.tool) 만 (execute 의 요청 수 유지)
    const known = standaloneIds.get(id)
    if (known !== undefined) return { tool: { name: known }, args: input }
    if (exposure === "execute") return { tool: dispatcherTool("execute"), args: { command: id, args: input } }
    const info = await describe(id, o)
    if (info.tool === info.id && info.standalone === true) return { tool: { name: info.id }, args: input }
    return { tool: dispatcherTool(info.tool ?? (info.readOnly ? "query" : "mutate")), args: { command: id, args: input } }
  }

  const finish = (result: CallToolResult, command: string, o: CallOptions = {}): unknown => {
    observe(metaHash(result))
    compare("manifestHash", metaHash(result))
    if (result.isError === true) throw toolError(result, command)
    // 결과 콘텐츠 (mext.md §4): 값 text 외 블록 (image · audio · resource_link) = onContent
    const blocks = (result.content ?? []).filter((c): c is ContentBlock => isRecord(c) && c.type !== "text")
    if (blocks.length > 0) o.onContent?.(blocks)
    return result.structuredContent === undefined ? (textValue(result) ?? null) : result.structuredContent
  }

  /** task 폴링 (client/task.ts awaitTask). tasks/get 을 감싸 상태 변화마다 onTask */
  const waitTask = (created: CallToolResult & { taskId: string }, command: string, o: CallOptions): Promise<CallToolResult> => {
    let last = ""
    const notify = (view: Record<string, unknown>): void => {
      const status: TaskStatus = { taskId: created.taskId, status: typeof view.status === "string" ? view.status : "working" }
      if (typeof view.statusMessage === "string") status.statusMessage = view.statusMessage
      const key = `${status.status}\n${status.statusMessage ?? ""}`
      if (key === last) return
      last = key
      o.onTask?.(status)
    }
    notify(created)
    const watched: RemoteClient = {
      ...remote,
      getTask: async (taskId, opts) => {
        const view = await remote.getTask(taskId, opts)
        notify(view)
        return view
      },
    }
    return awaitTask(created, {
      client: watched,
      call: (fn) => fn({ signal: o.signal ?? NEVER }),
      signal: o.signal ?? NEVER,
      onInputRequired: inputHandler(command, o),
      onStatus: (message) => o.onProgress?.({ message }),
    })
  }

  const run = async (id: string, input: Record<string, unknown>, o: CallOptions): Promise<unknown> => {
    checkInput(id, input)
    if (http) {
      let reply: Awaited<ReturnType<typeof http.call>>
      try {
        reply = await http.call(id, input, o)
      } catch (error) {
        throw normalize(error, id, o.signal)
      }
      compare("contract", reply.contract)
      checkOutput(id, reply.value)
      return reply.value
    }
    const value = await runMcp(id, input, o)
    checkOutput(id, value)
    return value
  }

  const runMcp = async (id: string, input: Record<string, unknown>, o: CallOptions): Promise<unknown> => {
    try {
      const { tool, args } = await target(id, input, o)
      const callOptions: CallToolOptions = { ...sig(o), onInputRequired: inputHandler(id, o) }
      if (o.confirmed === true) callOptions.meta = { [APPROVAL_META_KEY]: { confirmed: true } }
      if (o.onProgress) {
        const onProgress = o.onProgress
        callOptions.progressToken = PROGRESS_TOKEN
        callOptions.onNotification = (method, params) => {
          if (method !== "notifications/progress" || typeof params.progress !== "number") return
          onProgress({
            progress: params.progress,
            ...(typeof params.total === "number" ? { total: params.total } : {}),
            ...(typeof params.message === "string" ? { message: params.message } : {}),
          })
        }
      }
      let result: CallToolResult
      try {
        result = await remote.callTool(tool, args, callOptions)
      } catch (error) {
        // command 노출: 없는 도구 = JSON-RPC 오류. 별칭이면 정식 ID 로 다시, 없는 ID 면 UNKNOWN_COMMAND (dispatcher 와 같은 본문)
        const canonical = error instanceof RemoteRpcError && tool.name === id ? await canonicalId(id, o) : undefined
        if (canonical === undefined) throw error
        result = await remote.callTool({ name: canonical }, args, callOptions)
      }
      // dispatcher 로 부른 별도 도구 명령어 (§12.2) = UNKNOWN_COMMAND details.tool → 그 도구로 1회 다시 (이후 바로 그 도구)
      const separate = tool.name !== id ? separateToolOf(result) : undefined
      if (separate !== undefined) {
        standaloneIds.set(id, separate)
        result = await remote.callTool({ name: separate }, input, callOptions)
      }
      if (isTaskResult(result)) result = await waitTask(result, id, o)
      return finish(result, id, o)
    } catch (error) {
      throw normalize(error, id, o.signal)
    }
  }

  /** command 노출에서 실패한 도구 이름: 별칭 → 정식 ID, 정식 ID 그대로 = undefined (원래 오류), 없는 ID = MextError UNKNOWN_COMMAND */
  const canonicalId = async (id: string, o: RequestOptions): Promise<string | undefined> => {
    if ((await exposureOf(o)) !== "command") return undefined
    listing = undefined
    helps = new Map()
    const found = manifestHelp(manifestFromTools(await tools(o)), id)
    const command = found.kind === "command" ? found : undefined
    return command !== undefined && command.id !== id ? command.id : undefined
  }

  const taskHandle = (taskId: string): TaskHandle => ({
    taskId,
    async get(o = {}) {
      try {
        return taskStatus(taskId, await remote.getTask(taskId, sig(o)))
      } catch (error) {
        throw normalize(error, "", o.signal)
      }
    },
    async wait(o = {}) {
      try {
        const view = await remote.getTask(taskId, sig(o))
        return finish(await waitTask({ ...view, taskId }, "", o), "", o)
      } catch (error) {
        throw normalize(error, "", o.signal)
      }
    },
    async cancel(o = {}) {
      try {
        await remote.cancelTask(taskId, sig(o))
      } catch (error) {
        throw normalize(error, "", o.signal)
      }
    },
  })

  /** subscriptions/listen (specs/client.md §2.4). 알림 중 notifications/resources/updated 만 onUpdate */
  const subscribe = async (uris: readonly string[], o: SubscribeOptions): Promise<Subscription> => {
    const rc = resolveReconnect(o.reconnect) // 무효 값 = 요청 전 TypeError
    let open = true
    const onUpdate = o.onUpdate
    /** 스트림 1개를 열고 ack 를 기다린다. ack 전 실패 = reject */
    const openStream = async (via: RemoteClient, signal: AbortSignal | undefined): Promise<ReconnectStream> => {
      const stream = await via.listen(
        { resourceSubscriptions: [...uris] },
        {
          ...(signal ? { signal } : {}),
          ...(o.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: o.idleTimeoutMs }),
          onNotification: (method, params) => {
            if (open && method === "notifications/resources/updated" && typeof params.uri === "string") onUpdate?.({ uri: params.uri })
          },
        },
      )
      const acked = stream.acknowledged.resourceSubscriptions
      return {
        resources: Array.isArray(acked) ? acked.filter((u): u is string => typeof u === "string") : [],
        get lastActivityAt() {
          return stream.lastActivityAt
        },
        done: stream.done.then((end): SubscriptionEnd => (end.reason === "error" ? { reason: "error", error: toCallError(end.error) } : end)),
        close: () => stream.close(),
      }
    }
    const first = await guarded("", o, () => openStream(remote, o.signal))
    if (!rc) {
      const closed = first.done.then((end) => {
        open = false
        return end
      })
      return {
        resources: first.resources,
        get lastActivityAt() {
          return first.lastActivityAt
        },
        closed,
        close: () => {
          open = false
          first.close()
        },
      }
    }
    const session = runReconnect(first, {
      rc,
      open: (target, signal) => openStream(target ? makeRemote(target) : remote, signal),
      toCallError,
      targetError: (cause) =>
        new CallError({ code: "REMOTE_ERROR", message: `reconnect target failed: ${errorText(cause)}`, reconnect: { phase: "target" } }, "", { cause }),
    })
    const stop = (): void => {
      open = false
      session.close()
    }
    o.signal?.addEventListener("abort", stop, { once: true })
    const closed = session.closed.then((end) => {
      open = false
      o.signal?.removeEventListener("abort", stop)
      return end
    })
    return {
      get resources() {
        return session.resources
      },
      get lastActivityAt() {
        return session.lastActivityAt
      },
      closed,
      close: stop,
    }
  }

  const guarded = async <T>(command: string, o: RequestOptions, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (error) {
      throw normalize(error, command, o.signal)
    }
  }

  const call = (id: string, input?: unknown, o?: CallOptions): Promise<unknown> =>
    run(id, (input ?? {}) as Record<string, unknown>, o ?? {})

  return {
    url: options.url,
    version,
    call: call as MextClient<C>["call"],
    safeCall: (async (id: string, input?: unknown, o?: CallOptions) => {
      try {
        return { ok: true, value: await call(id, input, o) }
      } catch (error) {
        if (error instanceof CallError) return { ok: false, error }
        throw error
      }
    }) as MextClient<C>["safeCall"],
    commands: (o = {}) => guarded("", o, () => (http ? http.commands(o) : commands(o))),
    describe: (id, o = {}) => guarded(id, o, () => (http ? http.describe(id, o) : describe(id, o))),
    help: (t = "", o = {}) => (http ? mcpOnly("help") : guarded(t, o, () => help(t.trim(), o))),
    server: (o = {}) => (http ? mcpOnly("server") : guarded("", o, () => serverInfo(o))),
    task: (taskId) => (http ? mcpOnly("task") : taskHandle(taskId)),
    subscribe: (uris, o = {}) => (http ? mcpOnly("subscribe") : subscribe(uris, o)),
    refresh: () => {
      refresh()
      http?.refresh()
    },
  }
}

/* 입력 요청 (MRTR · task input_required) */

/**
 * InputRequiredResult → inputResponses. confirmed = confirm 요청에 묻지 않고 승인. 그 외 = onInput.
 * onInput 없음 · 모르는 요청 = CallError INPUT_UNAVAILABLE (호출은 실행되지 않았다)
 */
function inputHandler(command: string, o: CallOptions): NonNullable<CallToolOptions["onInputRequired"]> {
  return async (required: InputRequired): Promise<InputResponses> => {
    const out: InputResponses = {}
    for (const [key, raw] of Object.entries(required.inputRequests ?? {})) {
      const info = describeInput(key, raw, command)
      if (info === undefined) throw inputUnavailable(command, required, `unsupported input request ${raw.method}`)
      const confirmKey = info.kind === "confirm" ? confirmField(info.schema ?? {}) : undefined
      if (confirmKey !== undefined && o.confirmed === true) {
        out[key] = { action: "accept", content: { [confirmKey]: true } }
        continue
      }
      if (!o.onInput) throw inputUnavailable(command, required, `asked "${info.message}"`)
      const answer: InputAnswer = await o.onInput(info)
      if (answer === true) out[key] = confirmKey !== undefined ? { action: "accept", content: { [confirmKey]: true } } : { action: "accept" }
      else if (answer === false) out[key] = { action: "decline" }
      else out[key] = answer
    }
    return out
  }
}

function describeInput(key: string, raw: InputRequestObject, command: string): InputRequestInfo | undefined {
  if (raw.method !== "elicitation/create") return undefined
  const params = isRecord(raw.params) ? raw.params : {}
  const message = typeof params.message === "string" ? params.message : "Input required"
  if (params.mode === "url") {
    if (typeof params.url !== "string") return undefined
    return { key, kind: "url", message, url: params.url, command, raw }
  }
  const schema = isRecord(params.requestedSchema) ? params.requestedSchema : { type: "object", properties: {} }
  return { key, kind: confirmField(schema) !== undefined ? "confirm" : "form", message, schema, command, raw }
}

/** requestedSchema 의 속성이 boolean 하나면 그 키 (확인 요청. 고객 CLI 와 같은 판정) */
function confirmField(schema: Record<string, unknown>): string | undefined {
  const props = schema.properties
  if (!isRecord(props)) return undefined
  const keys = Object.keys(props)
  if (keys.length !== 1) return undefined
  const p = props[keys[0]!]
  return isRecord(p) && p.type === "boolean" ? keys[0] : undefined
}

function inputUnavailable(command: string, required: InputRequired, why: string): CallError {
  return new CallError(
    {
      code: "INPUT_UNAVAILABLE",
      message: `${command || "The task"} ${why}, but this call has no handler for it. Pass onInput (or confirmed: true for confirmations).`,
      command,
      requests: required.inputRequests ?? {},
    },
    command,
  )
}

/* 결과 · 오류 */

/** isError 결과 → CallError. 본문 = structuredContent.error (없으면 text 로 EXECUTION_FAILED) */
function toolError(result: CallToolResult, command: string): CallError {
  const sc = result.structuredContent
  const body = isRecord(sc) && isRecord(sc.error) ? sc.error : undefined
  if (body && typeof body.code === "string") {
    return new CallError({ ...body, code: body.code, message: typeof body.message === "string" ? body.message : body.code }, command)
  }
  return new CallError({ code: "EXECUTION_FAILED", message: textValue(result) ?? "Remote command failed." }, command)
}

/** 원격 호출 계층의 오류 → CallError. 취소 = signal.reason. 그 외 (호출 코드 콜백의 예외 등) = 그대로 */
function normalize(error: unknown, command: string, signal: AbortSignal | undefined): unknown {
  if (signal?.aborted) return signal.reason
  if (error instanceof CallError) return error
  if (error instanceof MextError) return new CallError(error.toJSON(), command)
  if (error instanceof RemoteUnauthorizedError) {
    const data = isRecord(error.data) ? error.data : {}
    const reason = data.reason === "invalid_token" || error.challenge.error === "invalid_token" ? "invalid_token" : "missing_token"
    return new CallError({ ...data, code: "UNAUTHENTICATED", message: error.message, reason }, command, { status: 401, cause: error })
  }
  if (error instanceof RemoteInputRequiredError) {
    return new CallError({ code: "INPUT_UNAVAILABLE", message: error.message, command, requests: error.request.inputRequests ?? {} }, command, { cause: error })
  }
  if (error instanceof RemoteRpcError) {
    const rpc = { code: error.code, status: error.status, data: error.data }
    return new CallError({ code: "REMOTE_ERROR", message: error.message, rpc }, command, { status: error.status, cause: error })
  }
  if (error instanceof RemoteTaskError) {
    const task = { taskId: error.taskId, status: error.status, ...(error.error ? { error: error.error } : {}) }
    return new CallError({ code: "REMOTE_ERROR", message: error.message, task }, command, { cause: error })
  }
  if (error instanceof RemoteTransportError) {
    const transport = error.kind ? { kind: error.kind, ...(error.status === undefined ? {} : { status: error.status }) } : undefined
    return new CallError(
      { code: "REMOTE_ERROR", message: error.message, ...(transport ? { transport } : {}) },
      command,
      { cause: error, ...(error.status === undefined ? {} : { status: error.status }) },
    )
  }
  return error
}

/** 어떤 오류든 CallError 로 (normalize 뒤에도 CallError 가 아니면 transport 없는 REMOTE_ERROR) */
function toCallError(error: unknown): CallError {
  const normalized = normalize(error, "", undefined)
  return normalized instanceof CallError ? normalized : new CallError({ code: "REMOTE_ERROR", message: errorText(normalized) }, "", { cause: normalized })
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function textValue(result: CallToolResult): string | undefined {
  const texts = (result.content ?? []).flatMap((c) => (isRecord(c) && c.type === "text" && typeof c.text === "string" ? [c.text] : []))
  return texts.length > 0 ? texts.join("\n") : undefined
}

function metaHash(result: CallToolResult): string | undefined {
  const value = isRecord(result._meta) ? result._meta[MANIFEST_HASH_META_KEY] : undefined
  return typeof value === "string" ? value : undefined
}

function taskStatus(taskId: string, view: Record<string, unknown>): TaskStatus {
  const status: TaskStatus = { taskId, status: typeof view.status === "string" ? view.status : "working" }
  if (typeof view.statusMessage === "string") status.statusMessage = view.statusMessage
  return status
}

/* 노출 방식 */

/** dispatcher 결과가 별도 도구 안내 (UNKNOWN_COMMAND details.tool, mext.md §12.2) 면 그 도구 이름 */
function separateToolOf(result: CallToolResult): string | undefined {
  if (result.isError !== true) return undefined
  const sc = result.structuredContent
  const body = isRecord(sc) && isRecord(sc.error) ? sc.error : undefined
  return body?.code === "UNKNOWN_COMMAND" && typeof body.tool === "string" ? body.tool : undefined
}

function isExposure(value: unknown): value is ToolExposure {
  return value === "execute" || value === "split" || value === "command"
}

/** server/discover 가 없는 서버: 도구 이름으로 추정 */
function exposureOfTools(tools: readonly RemoteTool[]): ToolExposure {
  const names = new Set(tools.map((t) => t.name))
  if (names.has("execute")) return "execute"
  if (names.has("query") && names.has("mutate")) return "split"
  return "command"
}

function dispatcherTool(name: string): RemoteTool {
  return { name, inputSchema: DISPATCHER_INPUT_SCHEMA }
}

/**
 * command 노출의 help 에 도구 _meta["dev.mext/command"] 의 모르는 필드를 더한다 (manifestFromTools 는 아는 필드만 옮긴다).
 * 서버가 client 보다 새 버전일 때 메타데이터 (예: needsApproval) 가 사라지지 않게
 */
function withToolMeta(value: Help, tools: readonly RemoteTool[]): Help {
  const extra = (id: string): Record<string, unknown> => {
    const meta = tools.find((t) => t.name === id)?._meta
    return isRecord(meta) && isRecord(meta[COMMAND_META_KEY]) ? meta[COMMAND_META_KEY] : {}
  }
  const merge = <T extends { id: string }>(item: T, keys?: readonly string[]): T => {
    const meta = extra(item.id)
    const picked = keys ? Object.fromEntries(Object.entries(meta).filter(([k]) => keys.includes(k))) : meta
    return { ...picked, ...item }
  }
  if (value.kind === "command") return merge(value)
  const commands = value.commands.map((c) => merge(c, SUMMARY_EXTRA_KEYS))
  if (value.kind === "namespace" && value.command) return { ...value, commands, command: merge(value.command) }
  return { ...value, commands }
}

/** 요약 (목록) 에 싣는 추가 메타데이터 */
const SUMMARY_EXTRA_KEYS: readonly string[] = ["needsApproval"]

const NEVER: AbortSignal = new AbortController().signal

/** 개발 모드 = process.env.NODE_ENV !== "production" (번들러가 치환). process 없음 = 운영 */
function isDevelopment(): boolean {
  try {
    return process.env.NODE_ENV !== "production"
  } catch {
    return false
  }
}

function sig(o: RequestOptions): { signal?: AbortSignal } {
  return o.signal ? { signal: o.signal } : {}
}
