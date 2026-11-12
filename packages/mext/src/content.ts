/**
 * 결과 콘텐츠 (spec §4): 핸들러가 값과 별도로 돌려주는 이미지 · 오디오 · 자원 링크.
 * MCP = content 블록 (image · audio · resource_link), CLI = 파일 저장 · 경로 출력, 타입 client = onContent.
 * 값 (structuredContent · --json · output 검증 · 감사 result) 과 섞이지 않는다
 */

/** MCP ImageContent. data = base64 */
export interface ImageContent {
  type: "image"
  data: string
  mimeType: string
}

/** MCP AudioContent. data = base64 */
export interface AudioContent {
  type: "audio"
  data: string
  mimeType: string
}

/** MCP ResourceLink */
export interface ResourceLinkContent {
  type: "resource_link"
  uri: string
  name: string
  title?: string
  description?: string
  mimeType?: string
  /** 바이트 */
  size?: number
}

/** 결과 콘텐츠 블록 (MCP content 블록 모양 그대로) */
export type ContentBlock = ImageContent | AudioContent | ResourceLinkContent

const CONTENT: unique symbol = Symbol.for("@obov/mext/content") as never
const CONTENT_RESULT: unique symbol = Symbol.for("@obov/mext/content-result") as never

/** image · audio · resourceLink 의 반환값. JSON = 블록 모양 (표시는 symbol 키라 직렬화되지 않는다) */
export type Content<B extends ContentBlock = ContentBlock> = Readonly<B> & { readonly [CONTENT]: true }

/** withContent 의 반환값: 값 + 콘텐츠 */
export interface ContentResult<T> {
  readonly [CONTENT_RESULT]: true
  readonly value: T
  readonly content: readonly Content[]
}

/** execute 반환 타입 → 값 타입 (withContent = 그 값, 콘텐츠만 = undefined). 타입 client 의 CommandTypes 가 쓴다 */
export type ResultValue<R> = R extends ContentResult<infer V> ? V : R extends Content ? undefined : R

/** 바이너리 입력: Uint8Array (Buffer 포함) · ArrayBuffer · base64 문자열 */
export type BinaryData = Uint8Array | ArrayBuffer | string

/** image/png 등. mimeType 은 image/* */
export function image(data: BinaryData, mimeType: string): Content<ImageContent> {
  return brand({ type: "image", data: base64Of(data, "image"), mimeType: mediaType(mimeType, "image") })
}

/** audio/wav 등. mimeType 은 audio/* */
export function audio(data: BinaryData, mimeType: string): Content<AudioContent> {
  return brand({ type: "audio", data: base64Of(data, "audio"), mimeType: mediaType(mimeType, "audio") })
}

/** 자원 링크 (MCP resource_link). uri = 절대 URI, name = 표시 이름 */
export function resourceLink(link: Omit<ResourceLinkContent, "type">): Content<ResourceLinkContent> {
  const l = link as Partial<ResourceLinkContent> | null
  if (typeof l !== "object" || l === null) throw new TypeError("resourceLink: expected { uri, name }")
  if (typeof l.uri !== "string" || !isAbsoluteUri(l.uri)) throw new TypeError("resourceLink: uri must be an absolute URI (scheme:...)")
  if (typeof l.name !== "string" || l.name === "") throw new TypeError("resourceLink: name must be a non-empty string")
  for (const key of ["title", "description", "mimeType"] as const) {
    if (l[key] !== undefined && typeof l[key] !== "string") throw new TypeError(`resourceLink: ${key} must be a string`)
  }
  if (l.size !== undefined && !(Number.isSafeInteger(l.size) && l.size >= 0)) throw new TypeError("resourceLink: size must be a non-negative integer")
  const block: ResourceLinkContent = { type: "resource_link", uri: l.uri, name: l.name }
  if (l.title !== undefined) block.title = l.title
  if (l.description !== undefined) block.description = l.description
  if (l.mimeType !== undefined) block.mimeType = l.mimeType
  if (l.size !== undefined) block.size = l.size
  return brand(block)
}

/** 값 + 콘텐츠. 빈 목록 = 값만 반환한 것과 같다 */
export function withContent<T>(value: T, content: readonly Content[]): ContentResult<T> {
  if (!Array.isArray(content)) throw new TypeError("withContent: content must be an array of image() · audio() · resourceLink()")
  for (const [i, c] of content.entries()) {
    if (!isContent(c)) throw new TypeError(`withContent: content[${i}] is not image() · audio() · resourceLink()`)
  }
  return Object.freeze({ [CONTENT_RESULT]: true as const, value, content: Object.freeze([...content]) })
}

export function isContent(value: unknown): value is Content {
  return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[CONTENT] === true
}

export function isContentResult(value: unknown): value is ContentResult<unknown> {
  return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[CONTENT_RESULT] === true
}

/**
 * execute 반환값 → 값 · 콘텐츠 블록. 콘텐츠 하나 = 값 undefined, withContent = 그 값 + 블록, 그 외 = 값 그대로 (content 없음).
 * 블록 = 표시 없는 plain 객체 (MCP content 그대로)
 */
export function splitResult(raw: unknown): { value: unknown; content?: ContentBlock[] } {
  if (isContent(raw)) return { value: undefined, content: [blockOf(raw)] }
  if (!isContentResult(raw)) return { value: raw }
  return raw.content.length === 0 ? { value: raw.value } : { value: raw.value, content: raw.content.map(blockOf) }
}

function blockOf(content: Content): ContentBlock {
  return { ...content } as ContentBlock
}

function brand<B extends ContentBlock>(block: B): Content<B> {
  Object.defineProperty(block, CONTENT, { value: true, enumerable: false })
  return Object.freeze(block) as Content<B>
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

function base64Of(data: BinaryData, kind: "image" | "audio"): string {
  if (typeof data === "string") {
    if (data === "" || !BASE64.test(data)) throw new TypeError(`${kind}: data string must be base64`)
    return data
  }
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data
  if (!(bytes instanceof Uint8Array)) throw new TypeError(`${kind}: data must be a Uint8Array, ArrayBuffer or base64 string`)
  if (bytes.byteLength === 0) throw new TypeError(`${kind}: data is empty`)
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")
}

function mediaType(mimeType: string, kind: "image" | "audio"): string {
  if (typeof mimeType !== "string" || !new RegExp(`^${kind}/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$`).test(mimeType)) {
    throw new TypeError(`${kind}: mimeType must be ${kind}/<subtype> (got ${JSON.stringify(mimeType)})`)
  }
  return mimeType
}

function isAbsoluteUri(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9+.-]*:\S+$/.test(value)
}
