import { existsSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { isDeclaredError } from "./errors.ts"
import type { Principal } from "./principal.ts"

/**
 * instrumentation.ts (프로젝트 루트, 선택) · OpenTelemetry span (§11).
 * register() = 프로세스당 1회, 첫 명령어 실행 전. onCommandError = 핸들러 예외 보고.
 * span = @opentelemetry/api (선택 peer) 가 있을 때만. 없으면 no-op (실패한 import 1회 캐시).
 */

export const INSTRUMENTATION_FILE = "instrumentation.ts"

/** 핸들러를 실행한 어댑터. 원격 CLI 는 핸들러를 실행하지 않으므로 없다 */
export type Transport = "http" | "stdio" | "local"

export interface CommandErrorInfo {
  /** 정식 명령어 ID. 자원 핸들러 (read · list · complete) 오류 = 자원 uri (템플릿 원문), 프롬프트 핸들러 오류 = 프롬프트 이름 */
  command: string
  /** 자원 핸들러 오류일 때 자원 uri (템플릿 원문, §12.3) */
  resource?: string
  /** 프롬프트 핸들러 (render · complete) 오류일 때 프롬프트 이름 (§12.3) */
  prompt?: string
  transport: Transport
  /** scopes · claims 는 넘기지 않는다 */
  principal: { id: string; kind: Principal["kind"] }
}

/** instrumentation.ts 의 export */
export interface InstrumentationModule {
  register?: () => unknown
  onCommandError?: (error: unknown, info: CommandErrorInfo) => unknown
}

/** 어댑터가 InvokeOptions.instrumentation 으로 넘기는 로드 결과 */
export interface Instrumentation {
  /** 핸들러 예외 (MextError 외, 취소 · MRTR 대기 제외). 자체 예외는 stderr 로 보고하고 응답은 바꾸지 않는다 */
  onCommandError?: (error: unknown, info: CommandErrorInfo) => unknown
  /** @opentelemetry/api. undefined = span 없음 */
  otel?: OtelApi
  /** onCommandError 의 예외 보고. 기본 stderr */
  onerror?: (error: unknown) => void
}

export interface LoadInstrumentationOptions {
  /** @opentelemetry/api 로더 (테스트 주입). 기본 = 동적 import, 결과는 프로세스당 캐시 */
  importOtel?: () => Promise<unknown>
  onerror?: (error: unknown) => void
}

/** mext 가 쓰는 @opentelemetry/api 의 부분 (타입 의존 없이) */
export interface OtelApi {
  trace: { getTracer(name: string, version?: string): OtelTracer; getActiveSpan?(): OtelSpan | undefined }
  context: { active(): unknown }
  propagation: { extract(context: unknown, carrier: unknown): unknown }
  SpanStatusCode: { ERROR: number }
}

interface OtelTracer {
  startActiveSpan<T>(name: string, options: { attributes: Record<string, string> }, context: unknown, fn: (span: OtelSpan) => T): T
}

export interface OtelSpan {
  /** 없는 구현 (테스트 대역) 도 허용 */
  spanContext?(): { traceId?: unknown; spanId?: unknown } | undefined
  setAttribute(key: string, value: string): unknown
  setStatus(status: { code: number; message?: string }): unknown
  recordException(exception: unknown): unknown
  end(): void
}

/** cwd 의 instrumentation.ts 절대 경로. 없으면 undefined */
export function findInstrumentation(cwd: string = process.cwd()): string | undefined {
  const file = join(resolve(cwd), INSTRUMENTATION_FILE)
  return existsSync(file) ? file : undefined
}

/** findInstrumentation(cwd) → loadInstrumentation. mext dev · mext run (로컬) · stdio 용 */
export function loadProjectInstrumentation(
  cwd: string = process.cwd(),
  options: LoadInstrumentationOptions = {},
): Promise<Instrumentation> {
  return loadInstrumentation(findInstrumentation(cwd), options)
}

const loaded = new Map<string, Promise<InstrumentationModule>>()
const loadedModules = new WeakMap<object, Promise<InstrumentationModule>>()

/**
 * instrumentation 모듈 (파일 경로 · URL · import 된 모듈) 을 프로세스당 1회 import 하고 register() 를 await.
 * 같은 모듈의 두 번째 호출 = register 재호출 없이 같은 hooks. register 실패 = reject (다음 호출에서 재시도).
 * source 없음 = hooks 없이 span 만. 빌드 산출물 (.mext/server/instrumentation.js) 도 같은 함수.
 */
export async function loadInstrumentation(
  source?: string | URL | InstrumentationModule,
  options: LoadInstrumentationOptions = {},
): Promise<Instrumentation> {
  const [mod, otel] = await Promise.all([
    source === undefined ? Promise.resolve<InstrumentationModule>({}) : registerOnce(source),
    options.importOtel ? resolveOtel(options.importOtel) : defaultOtel(),
  ])
  return {
    ...(mod.onCommandError ? { onCommandError: mod.onCommandError } : {}),
    ...(otel ? { otel } : {}),
    ...(options.onerror ? { onerror: options.onerror } : {}),
  }
}

function registerOnce(source: string | URL | InstrumentationModule): Promise<InstrumentationModule> {
  if (typeof source === "string" || source instanceof URL) {
    const isPath = typeof source === "string" && (isAbsolute(source) || !/^[a-z][a-z0-9+.-]+:/i.test(source))
    const href = isPath ? pathToFileURL(resolve(source as string)).href : String(source)
    return memo(loaded, href, () => import(href).then((m: unknown) => register(m, href)))
  }
  return memo(loadedModules, source, () => register(source, "instrumentation"))
}

function memo<K>(
  cache: { get(k: K): Promise<InstrumentationModule> | undefined; set(k: K, v: Promise<InstrumentationModule>): unknown; delete(k: K): unknown },
  key: K,
  load: () => Promise<InstrumentationModule>,
): Promise<InstrumentationModule> {
  let pending = cache.get(key)
  if (!pending) {
    pending = load().catch((error: unknown) => {
      cache.delete(key)
      throw error
    })
    cache.set(key, pending)
  }
  return pending
}

async function register(value: unknown, label: string): Promise<InstrumentationModule> {
  const mod = (value ?? {}) as Record<string, unknown>
  for (const key of ["register", "onCommandError"]) {
    if (mod[key] !== undefined && typeof mod[key] !== "function") {
      throw new TypeError(`${label}: export ${key} must be a function`)
    }
  }
  const hooks = mod as InstrumentationModule
  await hooks.register?.()
  return hooks
}

/* @opentelemetry/api (선택 peer). 번들러가 해석 · 포함하지 않도록 specifier 는 변수 (R5) */

const OTEL_API = "@opentelemetry/api"
let otelDefault: Promise<OtelApi | undefined> | undefined

function defaultOtel(): Promise<OtelApi | undefined> {
  otelDefault ??= resolveOtel(() => import(OTEL_API))
  return otelDefault
}

async function resolveOtel(importer: () => Promise<unknown>): Promise<OtelApi | undefined> {
  try {
    const mod = (await importer()) as Partial<OtelApi> & { default?: Partial<OtelApi> }
    const api = mod.trace ? mod : mod.default
    return api?.trace && api.context && api.propagation && api.SpanStatusCode ? (api as OtelApi) : undefined
  } catch {
    return undefined
  }
}

/* invoke 에서 사용 */

const TRACER_NAME = "@obov/mext"

/** span 식별자 (감사 이벤트의 traceId · spanId, §11.1). 유효하지 않은 (전부 0) 값은 넘기지 않는다 */
export interface TraceIds {
  traceId: string
  spanId?: string
}

export interface ObserveOptions {
  instrumentation?: Instrumentation
  transport?: Transport
  principal: Principal
  /** W3C trace context carrier (MCP params._meta 의 traceparent · tracestate) */
  traceContext?: Record<string, unknown>
  /** HTTP API 요청 경로의 버전 (span 속성 mext.api.version, specs/http.md §13) */
  apiVersion?: string
}

/**
 * 명령어 실행 1회를 `mext.command <id>` span 으로 감싼다 (otel 있을 때만, 없으면 fn 그대로).
 * 속성 = mext.command.id · mext.transport · mext.principal.kind (HTTP API = mext.api.version). 인자 · 결과 · 토큰은 기록하지 않는다.
 * 실패: status ERROR + mext.error.code. 핸들러 예외만 recordException (MextError · CommandError 메시지는 입력 일부를 담을 수 있어 제외).
 * 취소 (signal abort · MRTR 대기) = status 없음.
 * fn 인자 = span 의 traceId · spanId (span 없음 = undefined)
 */
export function observeCommand<T>(
  command: string,
  options: ObserveOptions,
  signal: () => AbortSignal | undefined,
  fn: (trace?: TraceIds) => Promise<T>,
): Promise<T> {
  const attributes = { "mext.command.id": command, ...(options.apiVersion !== undefined ? { "mext.api.version": options.apiVersion } : {}) }
  return observeSpan(`mext.command ${command}`, attributes, options, signal, fn)
}

/**
 * observeCommand 의 일반형 (자원 = `mext.resource <uri 템플릿>`, §12.3).
 * attributes 에 mext.transport · mext.principal.kind 를 더한다. 실패 · 취소 처리는 observeCommand 와 같다
 */
export function observeSpan<T>(
  name: string,
  attributes: Record<string, string>,
  options: ObserveOptions,
  signal: () => AbortSignal | undefined,
  fn: (trace?: TraceIds) => Promise<T>,
): Promise<T> {
  const otel = options.instrumentation?.otel
  if (!otel) return fn()
  const parent = options.traceContext ? otel.propagation.extract(otel.context.active(), options.traceContext) : otel.context.active()
  const all = {
    ...attributes,
    "mext.transport": options.transport ?? "local",
    "mext.principal.kind": options.principal.kind,
  }
  const tracer = otel.trace.getTracer(TRACER_NAME)
  return tracer.startActiveSpan(name, { attributes: all }, parent, async (span) => {
    try {
      return await fn(traceIds(span))
    } catch (error) {
      if (!signal()?.aborted) {
        if (isDeclaredError(error)) {
          span.setAttribute("mext.error.code", error.code)
          span.setStatus({ code: otel.SpanStatusCode.ERROR, message: error.code })
        } else {
          span.setAttribute("mext.error.code", "EXECUTION_ERROR")
          span.recordException(error)
          span.setStatus({ code: otel.SpanStatusCode.ERROR, message: error instanceof Error ? error.message : String(error) })
        }
      }
      throw error
    } finally {
      span.end()
    }
  })
}

/** span 의 traceId · spanId. SDK 미등록 (non-recording span, 전부 0) · 형식 오류 = undefined */
function traceIds(span: OtelSpan): TraceIds | undefined {
  const context = span.spanContext?.()
  const traceId = context?.traceId
  if (typeof traceId !== "string" || traceId === "" || /^0+$/.test(traceId)) return undefined
  const spanId = context?.spanId
  return typeof spanId === "string" && spanId !== "" && !/^0+$/.test(spanId) ? { traceId, spanId } : { traceId }
}

/**
 * 핸들러 예외 → onCommandError (await). MextError · CommandError · 취소 · MRTR 대기는 보고하지 않는다.
 * onCommandError 자체의 예외 = onerror (기본 stderr), 호출자에게 전파하지 않는다.
 */
export async function reportCommandError(
  error: unknown,
  command: string,
  options: ObserveOptions,
  signal: AbortSignal | undefined,
  extra: { resource?: string; prompt?: string } = {},
): Promise<void> {
  const hook = options.instrumentation?.onCommandError
  if (!hook || isDeclaredError(error) || signal?.aborted) return
  const info: CommandErrorInfo = {
    command,
    ...extra,
    transport: options.transport ?? "local",
    principal: { id: options.principal.id, kind: options.principal.kind },
  }
  try {
    await hook(error, info)
  } catch (hookError) {
    const onerror = options.instrumentation?.onerror ?? defaultOnError
    try {
      onerror(hookError)
    } catch {
      // 보고는 응답을 바꾸지 않는다
    }
  }
}

function defaultOnError(error: unknown): void {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
  process.stderr.write(`mext: onCommandError threw: ${message}\n`)
}
