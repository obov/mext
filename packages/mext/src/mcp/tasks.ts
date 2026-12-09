import { randomBytes } from "node:crypto"
import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server"
import * as z from "zod"
import type { ProgressUpdate } from "../command.ts"
import { AbortReason } from "../errors.ts"
import type { AskHandler, DetachedExecution } from "../invoke.ts"
import type { Principal } from "../principal.ts"
import type { RegisteredCommand, Registry } from "../registry.ts"
import { STATE_KEY_PREFIX, type MextState } from "../state.ts"
import { errorResult, valueResult, type ToolCallResult } from "./dispatch.ts"
import {
  ASK_KEY_PREFIX,
  askAnswer,
  elicitation,
  elicitResult,
  modeUnavailable,
  type ElicitationModes,
  type ElicitationRequest,
  type ElicitResultValue,
} from "./mrtr.ts"

/**
 * MCP tasks 확장 (io.modelcontextprotocol/tasks, §12.6). 서버 측: task 생성 (invoke detach) · tasks/get · update · cancel.
 *
 * D5: SDK 2.4.0 은 tasks 런타임이 없다 (task 메서드 = 2025-11-25 어휘, typed API 미제공). 단 3-arg setRequestHandler
 * (custom params schema) 로 tasks/get · update · cancel 을 등록할 수 있고 (era gate 통과), Mcp-Name = params.taskId 헤더 검증은
 * SDK 가 한다. tools/call 결과 resultType "task" 는 SDK 가 그대로 통과시킨다. 그래서 mext 가 이 파일에서 직접 구현한다.
 *
 * D2: store 키 (값 = JSON, 접두 "mext:", 키마다 writer 하나)
 *   mext:task:<taskId>                 TaskRecord. writer = 실행 프로세스 (생성 · 상태 · heartbeat · 결과)
 *   mext:task:<taskId>:input:<ask-N>   답 (ElicitResult). writer = tasks/update 를 받은 프로세스. 이미 있으면 무시
 *   mext:task:<taskId>:cancel          취소 기록 ({}). writer = tasks/cancel 을 받은 프로세스
 * bus 채널 mext:task:<taskId> = 답 · 취소 도착 알림 ({"type":"input"|"cancel"}). 내용은 store 가 원본, 메시지는 깨우기만.
 * bus 없음 = 실행 프로세스가 storePollMs (1초) 마다 store 폴링. 같은 프로세스의 task = 직접 깨움.
 * store ttl: 실행 중 = ttlMs + lostAfterMs (heartbeat 마다 연장, 유실 후 failed 를 ttlMs 동안 조회), 종료 = ttlMs.
 *
 * R4: ctx.ask 의미 차이. MRTR (동기) = 라운드마다 핸들러 재실행 (ask 이전 코드 반복), task = 재실행 없이 대기
 * (ask 이전 코드 1회). 키 (ask-0 · ask-1 …) · elicitation 형식 · 답 해석 (askAnswer) · 미선언 mode = INPUT_UNAVAILABLE 은 같다.
 * 두 경로 모두에서 맞게 동작하려면 MRTR 규칙 (부작용은 ask 뒤) 을 따른다.
 */

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks"

export interface TaskTiming {
  /** CreateTaskResult · tasks/get 의 pollIntervalMs (클라이언트 폴링 권장 간격) */
  pollIntervalMs: number
  /** 실행 프로세스의 heartbeat (레코드 갱신) 간격 */
  heartbeatMs: number
  /** heartbeat 이 이보다 오래 없으면 tasks/get = failed (TASK_LOST) */
  lostAfterMs: number
  /** bus 없음: 실행 프로세스의 답 · 취소 store 폴링 간격 */
  storePollMs: number
  /** close (SIGTERM · SIGINT) 시 실행 중 task 정리 상한 */
  shutdownMs: number
}

export const TASK_TIMING: Readonly<TaskTiming> = Object.freeze({
  pollIntervalMs: 2_000,
  heartbeatMs: 10_000,
  lostAfterMs: 30_000,
  storePollMs: 1_000,
  shutdownMs: 5_000,
})

/** tasks/get failed 의 error.data.code (실행 프로세스 유실) */
export const TASK_LOST = "TASK_LOST"

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled"

/** tools/call 의 task 응답 (resultType "task") */
export interface CreateTaskResult {
  resultType: "task"
  taskId: string
  status: TaskStatus
  statusMessage?: string
  createdAt: string
  lastUpdatedAt: string
  ttlMs: number
  pollIntervalMs: number
  _meta?: Record<string, unknown>
}

/** tasks/get 결과 (resultType 은 SDK 가 "complete" 로 채운다) */
export interface TaskView {
  taskId: string
  status: TaskStatus
  statusMessage?: string
  createdAt: string
  lastUpdatedAt: string
  ttlMs: number
  pollIntervalMs: number
  /** input_required */
  inputRequests?: Record<string, ElicitationRequest>
  /** completed = 같은 요청의 동기 tools/call 결과 */
  result?: TaskResult
  /** failed (TASK_LOST) */
  error?: TaskError
}

type TaskResult = ToolCallResult & { resultType: "complete"; _meta?: Record<string, unknown> }

interface TaskError {
  code: number
  message: string
  data?: Record<string, unknown>
}

/** D2: mext:task:<taskId> 의 값 */
interface TaskRecord {
  v: 1
  taskId: string
  /** 바인딩 "<kind>:<id>". 다른 주체 = 없는 task */
  principal: string
  command: string
  status: TaskStatus
  statusMessage?: string
  createdAt: string
  lastUpdatedAt: string
  ttlMs: number
  /** epoch ms. heartbeatMs 마다 갱신 */
  heartbeatAt: number
  inputRequests?: Record<string, ElicitationRequest>
  result?: TaskResult
}

export interface TaskRuntimeOptions {
  state: MextState
  timing?: Partial<TaskTiming>
  /** 완료 결과 _meta (동기 결과와 같은 manifestHash) */
  meta?: Record<string, unknown>
  /** store · bus 예외 보고. 기본 stderr 1줄 */
  onerror?: (error: unknown) => void
}

/** 요청 하나의 task 조건 */
export interface TaskRequestOptions {
  principal: Principal
  /** 생성 요청이 선언한 elicitation mode (ctx.ask 가능 여부, MRTR 과 같은 규칙) */
  modes: ElicitationModes
  /** handler.js: 응답 후 실행 유지 (플랫폼 waitUntil) */
  waitUntil?: (promise: Promise<unknown>) => void
  /** 완료 결과 _meta. 기본 = TaskRuntimeOptions.meta (호출자별 manifestHash 를 쓸 때 지정, §4 expose) */
  meta?: Record<string, unknown>
}

export interface TaskRequest {
  /** invoke 의 detach. task 명령어가 아니면 undefined (동기) */
  detach: (entry: RegisteredCommand) => Promise<DetachedExecution | undefined>
  /** 생성 중 store · bus 예외 (있으면 요청 = -32603) */
  readonly failure: unknown
}

export interface TaskRuntime {
  readonly timing: TaskTiming
  request(options: TaskRequestOptions): TaskRequest
  get(taskId: string, principal: Principal): Promise<TaskView>
  update(taskId: string, principal: Principal, inputResponses: Record<string, unknown>): Promise<void>
  cancel(taskId: string, principal: Principal): Promise<void>
  /** 실행 중 task 취소 → cancelled 기록 (상한 shutdownMs). 이후 새 task 없음 (동기 실행) */
  close(): Promise<void>
}

/** registry 에 task 명령어가 있는지 (선언 조건) */
export function hasTaskCommands(registry: Registry): boolean {
  for (const entry of registry.commands.values()) if (entry.command.task) return true
  return false
}

/** 요청 _meta 의 clientCapabilities 에 tasks 확장 선언 */
export function declaresTasks(clientCapabilities: unknown): boolean {
  const extensions = (clientCapabilities as { extensions?: unknown } | undefined)?.extensions
  return isPlainObject(extensions) && extensions[TASKS_EXTENSION] !== undefined
}

/**
 * HTTP: task 가 될 수 있는 tools/call 인지 (응답 = application/json, §12.6). 확장 선언 + 대상 명령어가 task 명령어.
 * 대상 = dispatcher 의 arguments.command (별칭 포함), 그 외 = 도구 이름 (command 노출)
 */
export function requestsTask(registry: Registry, body: unknown): boolean {
  if (!isPlainObject(body) || body.method !== "tools/call" || !isPlainObject(body.params)) return false
  const params = body.params
  const meta = isPlainObject(params._meta) ? params._meta : undefined
  if (!declaresTasks(meta?.["io.modelcontextprotocol/clientCapabilities"])) return false
  const args = isPlainObject(params.arguments) ? params.arguments : undefined
  const target = typeof args?.command === "string" ? args.command : params.name
  if (typeof target !== "string") return false
  const id = registry.commands.has(target) ? target : registry.aliases.get(target)
  return id !== undefined && registry.commands.get(id)?.command.task !== undefined
}

const recordKey = (taskId: string): string => `${STATE_KEY_PREFIX}task:${taskId}`
const inputKey = (taskId: string, key: string): string => `${recordKey(taskId)}:input:${key}`
const cancelKey = (taskId: string): string => `${recordKey(taskId)}:cancel`
const taskChannel = (taskId: string): string => `${STATE_KEY_PREFIX}task:${taskId}`

const TERMINAL: ReadonlySet<TaskStatus> = new Set(["completed", "failed", "cancelled"])

/** 같은 프로세스에서 실행 중인 task */
interface RunningTask {
  /** 답 · 취소를 store 에서 다시 읽는다 */
  wake(): Promise<void>
  abort(reason: unknown): void
  /** 종료 기록 완료 */
  done: Promise<void>
  /** 아직 끝나지 않았으면 cancelled 기록 (종료 상한) */
  forceCancel(): Promise<void>
}

export function createTaskRuntime(options: TaskRuntimeOptions): TaskRuntime {
  const { store, bus } = options.state
  const timing: TaskTiming = { ...TASK_TIMING, ...options.timing }
  const meta = options.meta ?? {}
  const report = options.onerror ?? defaultOnError
  const running = new Map<string, RunningTask>()
  let closed = false

  /** store · bus 호출. 예외 = 보고 + -32603 */
  const storeCall = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (error) {
      safeReport(report, error)
      throw new ProtocolError(ProtocolErrorCode.InternalError, "State store error")
    }
  }

  const readRecord = async (taskId: string, principal: Principal): Promise<TaskRecord> => {
    const raw = await storeCall(() => store.get(recordKey(taskId)))
    const record = raw === undefined ? undefined : parseRecord(raw)
    if (!record || record.taskId !== taskId || record.principal !== bindingOf(principal)) throw unknownTask(taskId)
    return record
  }

  const lost = (record: TaskRecord): boolean =>
    !TERMINAL.has(record.status) && Date.now() - record.heartbeatAt > timing.lostAfterMs

  /** 답 · 취소 도착 알림: 같은 프로세스 = 직접, 그 외 = bus (없으면 실행 프로세스가 폴링) */
  const notify = async (taskId: string, type: "input" | "cancel"): Promise<void> => {
    const local = running.get(taskId)
    if (local) {
      await local.wake()
      return
    }
    if (bus) await storeCall(() => bus.publish(taskChannel(taskId), JSON.stringify({ type })))
  }

  const start = async (entry: RegisteredCommand, request: TaskRequestOptions): Promise<DetachedExecution> => {
    const taskId = randomBytes(16).toString("base64url")
    const created = new Date().toISOString()
    const record: TaskRecord = {
      v: 1,
      taskId,
      principal: bindingOf(request.principal),
      command: entry.id,
      status: "working",
      createdAt: created,
      lastUpdatedAt: created,
      ttlMs: entry.command.task!.ttlMs,
      heartbeatAt: Date.now(),
    }
    const controller = new AbortController()
    const waiters = new Map<string, (answer: ElicitResultValue) => void>()
    let finalized = false
    let resolveDone!: () => void
    const done = new Promise<void>((resolve) => (resolveDone = resolve))
    const touch = (): void => void (record.lastUpdatedAt = new Date().toISOString())

    // 순서 보장 · 합치기: 쓰는 중 변경 = 끝난 뒤 최신 상태로 한 번 더
    let writing: Promise<void> | undefined
    let dirty = false
    const persist = (): Promise<void> => {
      dirty = true
      writing ??= (async () => {
        try {
          while (dirty) {
            dirty = false
            const ttlMs = TERMINAL.has(record.status) ? record.ttlMs : record.ttlMs + timing.lostAfterMs
            await store.set(recordKey(taskId), JSON.stringify(record), { ttlMs })
          }
        } finally {
          writing = undefined
        }
      })()
      return writing
    }
    const persistLater = (): void => void persist().catch((error: unknown) => safeReport(report, error))

    const wake = async (): Promise<void> => {
      try {
        if (!controller.signal.aborted && (await store.get(cancelKey(taskId))) !== undefined) {
          controller.abort(new AbortReason("cancelled", "Task cancelled"))
        }
        for (const [key, resolve] of [...waiters]) {
          const raw = await store.get(inputKey(taskId, key))
          const answer = raw === undefined ? undefined : elicitResult(parseJson(raw))
          if (answer) resolve(answer)
        }
      } catch (error) {
        safeReport(report, error)
      }
    }

    let heartbeat: ReturnType<typeof setInterval> | undefined
    let poll: ReturnType<typeof setInterval> | undefined
    let unsubscribe: (() => Promise<void>) | undefined
    const stopTimers = (): void => {
      if (heartbeat !== undefined) clearInterval(heartbeat)
      if (poll !== undefined) clearInterval(poll)
    }

    const finish = async (): Promise<void> => {
      if (finalized) return
      finalized = true
      stopTimers()
      delete record.inputRequests
      touch()
      waiters.clear()
      try {
        await persist()
      } catch (error) {
        safeReport(report, error)
      }
      running.delete(taskId)
      try {
        await unsubscribe?.()
      } catch (error) {
        safeReport(report, error)
      }
      resolveDone()
    }

    let index = 0
    const ask: AskHandler = async (askRequest) => {
      const key = `${ASK_KEY_PREFIX}${index++}`
      if (!(askRequest.kind === "url" ? request.modes.url : request.modes.form)) throw modeUnavailable(askRequest)
      controller.signal.throwIfAborted()
      let onAbort!: () => void
      const answered = new Promise<ElicitResultValue>((resolve, reject) => {
        onAbort = () => {
          waiters.delete(key)
          reject(controller.signal.reason)
        }
        controller.signal.addEventListener("abort", onAbort, { once: true })
        waiters.set(key, (answer) => {
          waiters.delete(key)
          controller.signal.removeEventListener("abort", onAbort)
          resolve(answer)
        })
      })
      answered.catch(() => {})
      record.inputRequests = { ...record.inputRequests, [key]: elicitation(askRequest) }
      record.status = "input_required"
      touch()
      try {
        await persist()
      } catch (error) {
        waiters.delete(key)
        controller.signal.removeEventListener("abort", onAbort)
        throw error
      }
      const response = await answered
      if (record.inputRequests) {
        delete record.inputRequests[key]
        if (Object.keys(record.inputRequests).length === 0) delete record.inputRequests
      }
      if (!record.inputRequests && !finalized) record.status = "working"
      touch()
      if (!finalized) persistLater()
      return askAnswer(askRequest, response)
    }

    const progress = (update: ProgressUpdate): void => {
      if (finalized) return
      record.statusMessage =
        update.message ?? (update.total !== undefined ? `${update.progress}/${update.total}` : String(update.progress))
      touch()
      persistLater()
    }

    const task: RunningTask = {
      wake,
      abort: (reason) => controller.abort(reason),
      done,
      async forceCancel() {
        if (finalized) return
        record.status = "cancelled"
        await finish()
      },
    }
    running.set(taskId, task)
    try {
      if (bus) unsubscribe = await bus.subscribe(taskChannel(taskId), () => void wake())
      // store 기록 후 응답 (tasks/get 이 바로 성공해야 한다)
      await persist()
    } catch (error) {
      running.delete(taskId)
      await unsubscribe?.().catch(() => {})
      throw error
    }
    heartbeat = setInterval(() => {
      record.heartbeatAt = Date.now()
      persistLater()
    }, timing.heartbeatMs)
    heartbeat.unref?.()
    if (!bus) {
      poll = setInterval(() => void wake(), timing.storePollMs)
      poll.unref?.()
    }
    request.waitUntil?.(done)

    const handle: CreateTaskResult = {
      resultType: "task",
      taskId,
      status: "working",
      createdAt: record.createdAt,
      lastUpdatedAt: record.lastUpdatedAt,
      ttlMs: record.ttlMs,
      pollIntervalMs: timing.pollIntervalMs,
    }
    return {
      handle,
      taskId,
      signal: controller.signal,
      ask,
      progress,
      async settle(outcome) {
        if (finalized) return
        if ("error" in outcome && controller.signal.aborted) {
          // 취소 후 예외 = cancelled. 핸들러가 끝까지 가면 (값 반환) 그 결과
          record.status = "cancelled"
        } else {
          record.status = "completed"
          const result = "error" in outcome ? errorResult(outcome.error) : valueResult(outcome.value, outcome.content)
          record.result = { ...result, resultType: "complete", _meta: { ...(request.meta ?? meta) } }
        }
        await finish()
      },
    }
  }

  return {
    timing,
    request(requestOptions) {
      const out: { failure: unknown; detach: TaskRequest["detach"] } = {
        failure: undefined,
        async detach(entry) {
          if (!entry.command.task || closed) return undefined
          try {
            return await start(entry, requestOptions)
          } catch (error) {
            safeReport(report, error)
            out.failure = error
            throw error
          }
        },
      }
      return out
    },

    async get(taskId, principal) {
      const record = await readRecord(taskId, principal)
      const view: TaskView = {
        taskId: record.taskId,
        status: record.status,
        ...(record.statusMessage !== undefined ? { statusMessage: record.statusMessage } : {}),
        createdAt: record.createdAt,
        lastUpdatedAt: record.lastUpdatedAt,
        ttlMs: record.ttlMs,
        pollIntervalMs: timing.pollIntervalMs,
      }
      if (lost(record)) {
        view.status = "failed"
        view.error = {
          code: ProtocolErrorCode.InternalError,
          message: `Task lost: the executing process stopped (no heartbeat for ${timing.lostAfterMs}ms).`,
          data: { code: TASK_LOST },
        }
      } else if (record.status === "input_required" && record.inputRequests) view.inputRequests = record.inputRequests
      else if (record.status === "completed" && record.result) view.result = record.result
      return view
    },

    async update(taskId, principal, inputResponses) {
      const record = await readRecord(taskId, principal)
      if (TERMINAL.has(record.status) || lost(record)) return
      let wrote = false
      for (const [key, value] of Object.entries(inputResponses)) {
        // 모르는 키 · 형식이 아닌 답 · 이미 답한 키 = 무시
        if (record.inputRequests?.[key] === undefined || !elicitResult(value)) continue
        const stored = await storeCall(() => store.get(inputKey(taskId, key)))
        if (stored !== undefined) continue
        await storeCall(() => store.set(inputKey(taskId, key), JSON.stringify(value), { ttlMs: record.ttlMs + timing.lostAfterMs }))
        wrote = true
      }
      if (wrote) await notify(taskId, "input")
    },

    async cancel(taskId, principal) {
      const record = await readRecord(taskId, principal)
      if (TERMINAL.has(record.status) || lost(record)) return
      await storeCall(() => store.set(cancelKey(taskId), "{}", { ttlMs: record.ttlMs + timing.lostAfterMs }))
      await notify(taskId, "cancel")
    },

    async close() {
      closed = true
      const tasks = [...running.values()]
      if (tasks.length === 0) return
      for (const task of tasks) task.abort(new AbortReason("shutdown"))
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.all(tasks.map((task) => task.done)),
        new Promise<void>((resolve) => (timer = setTimeout(resolve, timing.shutdownMs))),
      ])
      clearTimeout(timer)
      await Promise.all(tasks.map((task) => task.forceCancel()))
    },
  }
}

/**
 * McpServer 에 tasks/get · tasks/update · tasks/cancel 등록 (D5: 3-arg setRequestHandler, custom params schema).
 * declare = server/discover capabilities.extensions 에 확장 선언 (생성 가능할 때만). transport 연결 전에 호출
 */
export function installTaskHandlers(server: McpServer, runtime: TaskRuntime, principal: Principal, declare: boolean): void {
  const inner = server.server
  if (declare) inner.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } })
  const byId = z.object({ taskId: z.string() })
  inner.setRequestHandler("tasks/get", { params: byId }, async ({ taskId }) => ({ ...(await runtime.get(taskId, principal)) }))
  // inputResponses 는 SDK 가 params 에서 분리 (MRTR 예약 키) → ctx.mcpReq.inputResponses (bare 결과만)
  inner.setRequestHandler("tasks/update", { params: byId }, async ({ taskId }, ctx) => {
    await runtime.update(taskId, principal, ctx.mcpReq.inputResponses ?? {})
    return {}
  })
  inner.setRequestHandler("tasks/cancel", { params: byId }, async ({ taskId }) => {
    await runtime.cancel(taskId, principal)
    return {}
  })
}

function unknownTask(taskId: string): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown task: ${taskId}`)
}

function bindingOf(principal: Principal): string {
  return `${principal.kind}:${principal.id}`
}

function parseRecord(raw: string): TaskRecord | undefined {
  const value = parseJson(raw)
  if (!isPlainObject(value) || value.v !== 1 || typeof value.taskId !== "string" || typeof value.status !== "string") return undefined
  return value as unknown as TaskRecord
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

function safeReport(report: (error: unknown) => void, error: unknown): void {
  try {
    report(error)
  } catch {
    // 보고는 동작을 바꾸지 않는다
  }
}

function defaultOnError(error: unknown): void {
  process.stderr.write(`mext: state store error: ${error instanceof Error ? error.message : String(error)}\n`)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
