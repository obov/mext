import type * as z from "zod"
import type { Command, InputSchema } from "../command.ts"
import type { ContentBlock, ResultValue } from "../content.ts"
import type { VersionDefinition } from "../http/version.ts"
import type { ToolExposure } from "../mcp/dispatch.ts"
import type { InputRequestObject } from "../remote/client.ts"
import type { CallError } from "./typed.ts"

/**
 * 타입 client (@obov/mext/client, specs/client.md) 의 타입. 런타임 코드 없음.
 * 이 파일의 import 는 전부 타입 import: 브라우저 번들에 Zod · 명령어 코드가 들어가지 않는다
 */

export type JsonSchema = Record<string, unknown>

/* 명령어 ID → 입력 · 출력 타입 */

/** 명령어 하나의 입력 · 출력 타입 */
export interface CommandShape {
  input: unknown
  output: unknown
}

/** 타입 인자 없는 createClient() 의 명령어 표: ID = string, 입력 = 객체, 반환 = unknown */
export type AnyCommands = Record<string, { input: Record<string, unknown>; output: unknown }>

/** 명령어 표 제약. interface (생성 파일의 Commands) 도 통과한다 (index signature 를 요구하지 않는다) */
export type CommandMap<C> = { [K in keyof C]: CommandShape }

/**
 * defineCommand 결과의 타입 → { input, output } (specs/client.md §3).
 * input = z.input<input 스키마>. output = output 스키마가 있으면 z.output, 없으면 execute 반환 타입. 둘 다 JSON 으로 전송된 모양.
 * 결과 콘텐츠 (mext.md §4) = withContent 의 값 타입, 콘텐츠만 = null (콘텐츠는 CallOptions.onContent)
 */
export type CommandTypes<T> =
  T extends Command<infer I extends InputSchema, infer R, infer O extends z.ZodType>
    ? { input: z.input<I>; output: Jsonify<z.ZodType extends O ? ResultValue<Awaited<R>> : z.output<O>> }
    : never

/**
 * 이전 API 버전의 명령어 타입 (specs/http.md §10): 변환 파일 (defineVersion) 의 input · output 이 있으면 그 타입, 없으면 다음 버전 타입 (Next)
 */
export type VersionTypes<D, Next extends { input: unknown; output: unknown }> =
  D extends VersionDefinition<infer I, infer O>
    ? { input: z.ZodObject extends I ? Next["input"] : z.input<I>; output: z.ZodType extends O ? Next["output"] : Jsonify<z.output<O>> }
    : never

export type InputOf<C extends CommandMap<C>, K extends keyof C> = C[K]["input"]
export type OutputOf<C extends CommandMap<C>, K extends keyof C> = C[K]["output"]

type IsAny<T> = 0 extends 1 & T ? true : false
type JsonPrimitive = string | number | boolean | null
/** JSON.stringify 가 속성을 빼는 값 (함수 · symbol) */
type Dropped = ((...args: never[]) => unknown) | symbol

/**
 * JSON 으로 전송된 값의 타입: Date (toJSON) → string · undefined · void 반환 → null · undefined 속성 → 선택 ·
 * 함수 · symbol 속성 제거 · Map · Set → 빈 객체 · bigint → never (직렬화할 수 없다). any · unknown 은 그대로
 */
export type Jsonify<T> =
  IsAny<T> extends true
    ? T
    : unknown extends T
      ? unknown
      : T extends JsonPrimitive
        ? T
        : T extends undefined | void
          ? null
          : T extends bigint
            ? never
            : T extends { toJSON(): infer J }
              ? Jsonify<J>
              : T extends Dropped
                ? never
                : T extends ReadonlyMap<unknown, unknown> | ReadonlySet<unknown>
                  ? Record<string, never>
                : T extends readonly unknown[]
                  ? { -readonly [K in keyof T]: Jsonify<T[K]> }
                  : T extends object
                    ? JsonifyObject<T>
                    : never

type JsonKey<T, K extends keyof T> = K extends string | number ? (Exclude<T[K], undefined> extends Dropped ? never : K) : never

type JsonifyObject<T> = Simplify<
  { [K in keyof T as undefined extends T[K] ? never : JsonKey<T, K>]: Jsonify<T[K]> } & {
    [K in keyof T as undefined extends T[K] ? JsonKey<T, K> : never]?: Jsonify<Exclude<T[K], undefined>>
  }
>

type Simplify<T> = { [K in keyof T]: T[K] } & {}

/* 옵션 */

export interface ClientOptions {
  /** MCP 엔드포인트 (http(s)://host/mcp). 브라우저 = 상대 경로 ("/mcp") 가능 */
  url: string
  /** Authorization: Bearer <값>. 요청마다 호출 (함수). client 는 저장 · 갱신하지 않는다 */
  token?: string | (() => string | undefined | Promise<string | undefined>)
  /** 추가 요청 헤더. 요청마다 호출 */
  headers?: Record<string, string> | (() => Record<string, string> | undefined | Promise<Record<string, string> | undefined>)
  /** 자가 신고 clientInfo (ctx.caller.client). 기본 { name: "mext-client", version: mext 버전 상수 } */
  clientInfo?: { name: string; version: string }
  /** 서버 도구 노출 방식. 지정하면 server/discover 왕복을 생략한다 */
  tools?: ToolExposure
  /**
   * 요청 clientCapabilities.extensions 에 더할 확장 선언 (MCP 모드). 예: MCP Apps
   * { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } (specs/apps.md §7). 없음 = 지금 요청 그대로
   */
  extensions?: Record<string, unknown>
  /** 기본 = 전역 fetch */
  fetch?: typeof fetch
  /**
   * HTTP API 버전 (specs/http.md §11). 있으면 HTTP 모드: url = HTTP API 기준 (basePath 까지), POST {url}/<version>/actions/<id>.
   * 없음 = MCP 모드 (url = MCP 엔드포인트)
   */
  version?: string
  /** 런타임 검사용 JSON Schema (mext.schemas.gen.ts 의 schemas, specs/http.md §10). 없음 = 검사 없음 */
  schemas?: ClientSchemas
  /** 런타임 검사 범위. 기본 = 개발 "both" · 운영 "input" (개발 = process.env.NODE_ENV !== "production") */
  validate?: "input" | "output" | "both" | false
}

/** mext.schemas.gen.ts 의 schemas (as const 그대로 받는다) */
export interface ClientSchemas {
  readonly manifestHash?: string
  readonly commands?: { readonly [id: string]: CommandSchemas }
  readonly versions?: { readonly [version: string]: { readonly contract?: string; readonly commands: { readonly [id: string]: CommandSchemas } } }
}

/** 명령어 하나의 input · output JSON Schema (output 없음 = 검사하지 않는다) */
export interface CommandSchemas {
  readonly input?: unknown
  readonly output?: unknown
}

export interface RequestOptions {
  signal?: AbortSignal
}

export interface ProgressUpdate {
  progress?: number
  total?: number
  message?: string
}

/** 서버의 입력 요청 하나 (ctx.ask · requiresConfirmation, MRTR · task input_required) */
export interface InputRequestInfo {
  /** 요청 키 (응답을 묶는 값) */
  key: string
  /** confirm = 예 · 아니오, form = schema 에 맞는 값, url = URL 열기 동의 */
  kind: "confirm" | "form" | "url"
  message: string
  /** confirm · form: 요청한 값의 JSON Schema */
  schema?: JsonSchema
  /** url: 사용자가 열 URL */
  url?: string
  /** 호출한 명령어 ID (client.task(...).wait = "") */
  command: string
  /** 서버가 보낸 요청 그대로 */
  raw: InputRequestObject
}

/**
 * 입력 요청의 답. true = 승인 (confirm) · URL 열기 동의 (url) · 빈 값으로 수락 (form). false = 거절.
 * 값을 보낼 때 = { action: "accept", content }
 */
export type InputAnswer = boolean | { action: "accept"; content?: Record<string, unknown> } | { action: "decline" | "cancel" }

export interface TaskStatus {
  taskId: string
  /** working · input_required · completed · failed · cancelled */
  status: string
  statusMessage?: string
}

export interface CallOptions extends RequestOptions {
  /** ctx.progress (SSE) · task statusMessage. 있으면 progressToken 을 싣는다 */
  onProgress?: (update: ProgressUpdate) => void
  /** 입력 요청 처리. 없으면 입력 요청 = CallError INPUT_UNAVAILABLE */
  onInput?: (request: InputRequestInfo) => InputAnswer | Promise<InputAnswer>
  /**
   * 사람이 이 호출을 확인했다는 호출 코드의 선언 (specs/client.md §2.2 확인). 기본 false.
   * 요청 _meta["dev.mext/approval"] = { confirmed: true } + confirm 입력 요청에 묻지 않고 승인
   */
  confirmed?: boolean
  /** task 로 실행될 때 (mext.md §12.6): 생성 · 상태 변화마다 */
  onTask?: (task: TaskStatus) => void
  /** 결과 콘텐츠 (mext.md §4): 값 외 MCP 블록 (image · audio · resource_link). 있을 때 1회, call 이 값을 돌려주기 전 */
  onContent?: (content: ContentBlock[]) => void
}

/* 목록 · 스키마 */

export interface NamespaceSummary {
  id: string
  /** _index.md 첫 줄 */
  description?: string
}

export interface CommandSummary {
  id: string
  description: string
  readOnly: boolean
  destructive: boolean
  requiresConfirmation: boolean
  /** 승인 필요 (mext.md §4 승인). 서버가 주면 그대로 */
  needsApproval?: true | "conditional"
  /** split 노출에서 이 명령어를 호출할 도구 (query · mutate) */
  tool?: string
  /** 서버가 준 그 밖의 필드 (client 보다 새 서버) */
  [key: string]: unknown
}

export interface CommandInfo extends CommandSummary {
  aliases: string[]
  scopes: string[]
  positional: string[]
  examples: unknown[]
  /** JSON Schema 2020-12 */
  inputSchema: JsonSchema
  outputSchema?: JsonSchema
  task?: { ttlMs: number }
  /** 이 명령어 호출이 돌려줄 수 있는 구조화 오류 code */
  errors: string[]
}

export interface CommandList {
  /** commands/_index.md */
  description?: string
  /** 루트 제외, ID 순 */
  namespaces: NamespaceSummary[]
  /** ID 순 */
  commands: CommandSummary[]
}

export interface ServerInfo {
  /** 도구 노출 방식 */
  tools: ToolExposure
  /** 이 호출자에게 보이는 명령어 기준 manifestHash (mext.md §5) */
  manifestHash?: string
  /** serverInfo.name · version */
  name?: string
  version?: string
  instructions?: string
  /** tasks 확장 선언 여부 (이 호출자 기준) */
  tasks: boolean
}

/* client */

export interface TaskHandle {
  readonly taskId: string
  /** tasks/get 1회 */
  get(options?: RequestOptions): Promise<TaskStatus>
  /** 종료까지 폴링. 반환 · 오류 = call 과 같다 (입력 요청 · 진행률 · 취소 포함) */
  wait(options?: CallOptions): Promise<unknown>
  /** tasks/cancel */
  cancel(options?: RequestOptions): Promise<void>
}

/* 자원 갱신 구독 (specs/client.md §2.4) */

/** notifications/resources/updated 1건 */
export interface ResourceUpdate {
  uri: string
}

export interface SubscribeOptions extends RequestOptions {
  /** 갱신 알림마다. close · abort 뒤에는 부르지 않는다. 예외는 스트림에 영향 없음 */
  onUpdate?: (update: ResourceUpdate) => void
  /**
   * 이 시간 (ms) 동안 아무것도 수신하지 않으면 스트림을 닫는다 (서버 keepalive 주석도 수신으로 센다).
   * closed = error (REMOTE_ERROR · details.transport.kind "stream"), ack 전 = subscribe reject. 양수, 최대 2^31-1 (초과 · 무효 = TypeError). 미지정 = 제한 없음
   */
  idleTimeoutMs?: number
  /**
   * 자동 재연결 (opt-in, specs/client.md §2.4 reconnect). true = 기본값 전부. 미지정 · false = 재연결 없음 (closed 3 reason 그대로).
   * 첫 ack 뒤 끊김 (server · 재시도 대상 error) 마다 백오프 뒤 처음 URI 전체를 다시 구독한다. 무효 값 = TypeError (요청 전)
   */
  reconnect?: boolean | ReconnectOptions
}

/** 재연결 상태 알림. 최종 종료는 status 가 아니라 closed 로만 알린다 */
export type ReconnectStatus =
  | { state: "connected" }
  | { state: "reconnecting"; attempt: number; delayMs: number; cause: SubscriptionEnd }

/** 재구독 시도 한 번에만 쓰는 연결 대상 덮어쓰기 (headers 는 client headers 위에 덮어씀) */
export interface ReconnectTarget {
  url?: string
  headers?: Record<string, string>
}

export interface ReconnectOptions {
  /** 첫 재시도 전 대기 (ms). 기본 500. 양의 유한수, 최대 2^31-1 */
  initialDelayMs?: number
  /** 대기 상한 (ms). 기본 30_000. 양의 유한수, 최대 2^31-1, initialDelayMs 이상 */
  maxDelayMs?: number
  /** 시도마다 곱하는 배수. 기본 2. 1 이상 유한수 */
  multiplier?: number
  /** 대기를 50~100% 로 무작위화 (equal jitter). 기본 true */
  jitter?: boolean
  /** 연속 재구독 시도 상한. 기본 Infinity. 0 이상 정수 또는 Infinity (0 = 재시도 안 함). ack 성공 시 초기화 */
  maxAttempts?: number
  /** 재시도 판정. 주면 기본 규칙 대신 쓴다 (server 종료는 항상 재시도). 예외 = false */
  shouldRetry?: (error: CallError) => boolean
  /** 각 재구독 시도 직전에 불러 그 시도의 url · headers 를 덮어쓴다. 첫 subscribe 에는 부르지 않는다. 예외 = 재시도 중단 (closed error, details.reconnect.phase "target") */
  target?: (info: { attempt: number }) => ReconnectTarget | Promise<ReconnectTarget>
  /** 재구독 ack 마다 (첫 ack 제외). "이 자원들은 갱신을 놓쳤을 수 있다, 다시 읽어라" 신호. attempt = 성공한 시도 번호 */
  onResubscribe?: (info: { resources: string[]; attempt: number }) => void
  /** connected (재구독 ack) · reconnecting (대기 시작) */
  onStatus?: (status: ReconnectStatus) => void
}

/** 스트림 종료. client = close() · signal abort, server = 서버 완료 · 스트림 종료 (재시작 · 배포), error = ack 뒤 연결 오류 */
export type SubscriptionEnd = { reason: "client" } | { reason: "server" } | { reason: "error"; error: CallError }

export interface Subscription {
  /** 서버가 받아들인 URI (ack. reconnect 사용 시 최신 ack). subscribe 자원이 아니거나 scopes 가 없는 URI 는 빠진다 */
  readonly resources: string[]
  /** 마지막 수신 시각 (epoch ms, Date.now() 와 같은 기준). 알림 · keepalive 주석 포함 모든 수신. ack 시점부터 */
  readonly lastActivityAt: number
  /** 스트림이 끝나면 resolve (reject 하지 않는다). reconnect 미사용 = 자동 재연결 없음, 사용 시 = 최종 종료만 (중간 끊김은 onStatus) */
  readonly closed: Promise<SubscriptionEnd>
  close(): void
}

/** 입력이 전부 선택 필드면 입력 인자 생략 가능 */
export type CallArgs<I> = {} extends I ? [input?: I, options?: CallOptions] : [input: I, options?: CallOptions]

export type SafeResult<T, E> = { ok: true; value: T } | { ok: false; error: E }
