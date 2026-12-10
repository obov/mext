import { createHash, randomBytes } from "node:crypto"
import { ANY_SURFACE, type Surface } from "./caller.ts"
import { isSegment } from "./ids.ts"
import type { Principal } from "./principal.ts"
import { STATE_KEY_PREFIX, type MextState, type MextStore } from "./state.ts"

/**
 * 승인 (defineCommand needsApproval · requiresConfirmation, spec §4 승인).
 * 승인이 필요한 호출을 누가 사람에게 확인받는지 = 표면마다 한 곳:
 *   ask     mext 가 ctx.ask confirm 으로 묻는다 (CLI 프롬프트 · --yes, MCP = MRTR). 기본
 *   client  클라이언트가 자기 화면에서 확인받고 요청에 확인 표시를 싣는다. mext 는 묻지 않는다
 *   url     도입 프로젝트 서버의 승인 페이지에서 받는다. 승인 기록은 서버 store 에만 있다 (실험적, 아래 URL 승인)
 */
export type ApprovalMode = "ask" | "client" | "url"

/** approval.url.page 의 두 번째 인자 */
export interface ApprovalPageContext {
  /** 실효 공개 URL (href 끝 "/"). 요청 없음 + server.publicUrl 없음 = undefined */
  publicUrl: URL | undefined
}

/** approval.url (URL 승인, 실험적) */
export interface ApprovalUrlConfig {
  /**
   * 승인 요청 id → 승인 페이지 URL (http(s) 절대 URL). 보통 routes/ 의 페이지.
   * 두 번째 인자 { publicUrl } = 명령어 ctx.publicUrl 과 같은 값 (HTTP 요청 = 실효 공개 URL, stdio · 로컬 CLI = server.publicUrl 또는 undefined). 1인자 함수도 된다
   */
  page: (id: string, ctx: ApprovalPageContext) => string
  /** 승인 요청 유효 기간. 기본 10분 */
  requestTtlMs?: number
  /** 승인 후 실행까지 유효 기간. 기본 5분 */
  grantTtlMs?: number
  /** true = 행위자 agent 의 호출도 이 방식으로 승인할 수 있다. 기본 false (human_required) */
  allowAgent?: boolean
}

/** mext.config.ts 의 approval */
export interface ApprovalConfig {
  /**
   * 표면별 확인 방식. 키 = 논리 표면 (ctx.caller.surface 와 같은 값) 또는 "*" (적지 않은 표면 전부). 적지 않은 표면 = "ask".
   * client = 요청 _meta["dev.mext/approval"] = { confirmed: true } + 서버가 정한 행위자가 human 일 때만 통과
   */
  surfaces?: { readonly [surface: string]: ApprovalMode | undefined }
  /** URL 승인 설정. surfaces 에 "url" 이 있으면 필수 (+ state.store.take) */
  url?: ApprovalUrlConfig
}

/** 감사 이벤트의 승인 신호 (AuditEvent.approval). 누가 · 어느 표면 = 같은 이벤트의 actor · principal · surface */
export interface ApprovalSignal {
  /** 이번 호출에 승인이 필요했는지 (needsApproval 조건식 결과. 예외 · boolean 아닌 값 = true) */
  required: boolean
  /** required: 그 표면의 확인 방식 */
  method?: ApprovalMode
  /** required: 확인됨. ask = ctx.ask 승인 (프롬프트 · --yes · MRTR accept), client = 요청의 확인 표시를 인정, url = grant 소비 */
  confirmed?: boolean
  /** url: 승인 요청 id */
  approvalId?: string
  /** url: grant 의 principalId (confirmed 일 때) */
  approver?: string
}

/** 표면의 확인 방식: surfaces[surface] → surfaces["*"] → "ask" */
export function approvalModeOf(config: ApprovalConfig | undefined, surface: Surface): ApprovalMode {
  const surfaces = config?.surfaces
  if (!surfaces) return "ask"
  const own = Object.hasOwn(surfaces, surface) ? surfaces[surface] : undefined
  return own ?? (Object.hasOwn(surfaces, ANY_SURFACE) ? surfaces[ANY_SURFACE] : undefined) ?? "ask"
}

/** 요청 _meta 의 확인 표시 값인지: { confirmed: true }. 다른 키는 무시 (예약) */
export function isApprovalMark(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) && (value as { confirmed?: unknown }).confirmed === true
}

/** mext.config.ts 의 approval 형식 문제. 없으면 undefined. state 조건 (url 표면 + store.take) 은 config 검사가 따로 본다 */
export function approvalConfigProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "approval must be an object ({ surfaces, url })"
  const a = value as Record<string, unknown>
  const unknown = Object.keys(a).filter((k) => k !== "surfaces" && k !== "url")
  if (unknown.length > 0) return `unknown approval key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`
  if (a.surfaces !== undefined) {
    if (typeof a.surfaces !== "object" || a.surfaces === null || Array.isArray(a.surfaces)) {
      return 'approval.surfaces must be an object (e.g. { web: "client" })'
    }
    for (const [surface, mode] of Object.entries(a.surfaces)) {
      if (surface !== ANY_SURFACE && !isSegment(surface)) return `approval.surfaces key "${surface}" must be a surface name (kebab-case) or "*"`
      if (mode !== "ask" && mode !== "client" && mode !== "url") return `approval.surfaces.${surface} must be "ask", "client" or "url"`
    }
  }
  if (a.url !== undefined) {
    const problem = approvalUrlProblem(a.url)
    if (problem !== undefined) return problem
  }
  if (usesUrlApproval(a as ApprovalConfig) && a.url === undefined) {
    return 'approval.surfaces uses "url", so approval.url ({ page }) is required'
  }
  return undefined
}

/** surfaces 에 "url" 표면이 있는지 */
export function usesUrlApproval(config: ApprovalConfig | undefined): boolean {
  return Object.values(config?.surfaces ?? {}).includes("url")
}

function approvalUrlProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "approval.url must be an object ({ page })"
  const u = value as Record<string, unknown>
  const unknown = Object.keys(u).filter((k) => !["page", "requestTtlMs", "grantTtlMs", "allowAgent"].includes(k))
  if (unknown.length > 0) return `unknown approval.url key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`
  if (typeof u.page !== "function") return "approval.url.page must be a function (id) => URL"
  for (const key of ["requestTtlMs", "grantTtlMs"]) {
    const ttl = u[key]
    if (ttl !== undefined && !(typeof ttl === "number" && Number.isInteger(ttl) && ttl > 0)) return `approval.url.${key} must be a positive integer (milliseconds)`
  }
  if (u.allowAgent !== undefined && typeof u.allowAgent !== "boolean") return "approval.url.allowAgent must be a boolean"
  return undefined
}

// ── URL 승인 (§4, 실험적) ───────────────────────────────────────────────────────────────

/** 승인 요청 기본 유효 기간 */
export const APPROVAL_REQUEST_TTL_MS = 600_000
/** grant 기본 유효 기간 */
export const APPROVAL_GRANT_TTL_MS = 300_000

const KEYS = {
  pending: (digest: string) => `${STATE_KEY_PREFIX}approval:pending:${digest}`,
  request: (id: string) => `${STATE_KEY_PREFIX}approval:request:${id}`,
  grant: (digest: string) => `${STATE_KEY_PREFIX}approval:grant:${digest}`,
  denied: (digest: string) => `${STATE_KEY_PREFIX}approval:denied:${digest}`,
}

/** 승인 페이지가 읽는 대기 요청 (route ctx.approvals.read) */
export interface PendingApproval {
  id: string
  /** 명령어 정식 ID */
  command: string
  /** 호출한 주체. grant 의 principalId 와 같아야 한다 */
  principal: { id: string; kind: Principal["kind"] }
  /** 검증된 입력 (명령어 audit.input 가림. 기록하지 않는 설정 = 없음) */
  input?: unknown
  createdAt: string
  expiresAt: string
}

export type ApprovalGrantResult = { ok: true } | { ok: false; reason: "not_found" | "principal_mismatch" }

/** route ctx.approvals: 도입 프로젝트의 승인 페이지가 쓰는 API */
export interface Approvals {
  /** 대기 요청. 없음 · 만료 · 처리됨 = undefined */
  read(id: string): Promise<PendingApproval | undefined>
  /** 승인. principalId = 승인 페이지에서 인증한 사용자. 요청 주체와 다르면 거부 */
  grant(id: string, approver: { principalId: string }): Promise<ApprovalGrantResult>
  /** 거절. 대기 요청이 있었는지. 다음 같은 호출 = INPUT_DECLINED 1회 */
  deny(id: string): Promise<boolean>
}

interface StoredRequest extends PendingApproval {
  digest: string
}

interface StoredGrant {
  id: string
  approver: string
}

/** 소비한 grant (감사 · 되돌리기용) */
export interface ConsumedGrant extends StoredGrant {
  digest: string
}

/** 승인 묶기 키: sha256(명령어 정식 ID · 검증된 입력의 키 정렬 JSON · principal.kind:principal.id) */
export function approvalDigest(command: string, input: unknown, principal: Principal): string {
  const text = stableStringify([command, input ?? {}, `${principal.kind}:${principal.id}`])
  return createHash("sha256").update(text).digest("base64url")
}

/** URL 승인의 store. take 없음 = TypeError (설정 검사가 먼저 막는다. 직접 조립한 어댑터 옵션용) */
export function approvalStore(state: MextState | undefined): MextStore & Pick<Required<MextStore>, "take"> {
  const store = state?.store
  if (store === undefined) throw new TypeError('approval "url" needs state (e.g. state: memoryState())')
  if (typeof store.take !== "function") throw new TypeError('approval "url" needs state.store.take (atomic get + delete)')
  return store as MextStore & Pick<Required<MextStore>, "take">
}

/** route ctx.approvals. approval.url + state.store 가 있을 때만 */
export function createApprovals(config: ApprovalConfig | undefined, state: MextState | undefined): Approvals | undefined {
  const url = config?.url
  if (url === undefined || state?.store === undefined) return undefined
  const store = state.store
  const grantTtlMs = url.grantTtlMs ?? APPROVAL_GRANT_TTL_MS
  const requestTtlMs = url.requestTtlMs ?? APPROVAL_REQUEST_TTL_MS
  const load = async (id: string): Promise<StoredRequest | undefined> => {
    if (typeof id !== "string" || id === "") return undefined
    return parseJson<StoredRequest>(await store.get(KEYS.request(id)))
  }
  return {
    async read(id) {
      const record = await load(id)
      if (record === undefined) return undefined
      const { digest: _digest, ...view } = record
      return view
    },
    async grant(id, approver) {
      const record = await load(id)
      if (record === undefined) return { ok: false, reason: "not_found" }
      if (approver?.principalId !== record.principal.id) return { ok: false, reason: "principal_mismatch" }
      const grant: StoredGrant = { id: record.id, approver: approver.principalId }
      await store.set(KEYS.grant(record.digest), JSON.stringify(grant), { ttlMs: grantTtlMs })
      await store.delete(KEYS.request(record.id))
      await store.delete(KEYS.pending(record.digest))
      return { ok: true }
    },
    async deny(id) {
      const record = await load(id)
      if (record === undefined) return false
      await store.delete(KEYS.request(record.id))
      await store.delete(KEYS.pending(record.digest))
      await store.set(KEYS.denied(record.digest), "1", { ttlMs: requestTtlMs })
      return true
    },
  }
}

/** digest 의 대기 요청 id · 승인 페이지 URL. 있으면 그 요청, 없으면 새로 저장 (requestTtlMs) */
export async function openApprovalRequest(
  store: MextStore,
  config: ApprovalUrlConfig,
  request: { digest: string; command: string; principal: Principal; publicUrl?: URL | undefined; input?: { value: unknown } },
): Promise<{ id: string; url: string }> {
  const ttlMs = config.requestTtlMs ?? APPROVAL_REQUEST_TTL_MS
  const existing = await store.get(KEYS.pending(request.digest))
  let id = existing !== undefined && (await store.get(KEYS.request(existing))) !== undefined ? existing : undefined
  if (id === undefined) {
    id = randomBytes(16).toString("base64url")
    const now = Date.now()
    const record: StoredRequest = {
      id,
      digest: request.digest,
      command: request.command,
      principal: { id: request.principal.id, kind: request.principal.kind },
      ...(request.input !== undefined ? { input: request.input.value } : {}),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
    }
    await store.set(KEYS.request(id), JSON.stringify(record), { ttlMs })
    await store.set(KEYS.pending(request.digest), id, { ttlMs })
  }
  return { id, url: config.page(id, { publicUrl: request.publicUrl }) }
}

/** grant 원자적 소비. 없음 · 만료 = undefined */
export async function takeGrant(store: MextStore & Pick<Required<MextStore>, "take">, digest: string): Promise<ConsumedGrant | undefined> {
  const grant = parseJson<StoredGrant>(await store.take(KEYS.grant(digest)))
  if (grant === undefined || typeof grant.id !== "string" || typeof grant.approver !== "string") return undefined
  return { ...grant, digest }
}

/** 소비한 grant 되돌리기 (MRTR 입력 대기로 끝난 라운드). 유효 기간 = grantTtlMs 다시 */
export async function restoreGrant(store: MextStore, config: ApprovalUrlConfig, grant: ConsumedGrant): Promise<void> {
  const value: StoredGrant = { id: grant.id, approver: grant.approver }
  await store.set(KEYS.grant(grant.digest), JSON.stringify(value), { ttlMs: config.grantTtlMs ?? APPROVAL_GRANT_TTL_MS })
}

/** 거절 표시 소비. 있었는지 */
export async function takeDenied(store: MextStore & Pick<Required<MextStore>, "take">, digest: string): Promise<boolean> {
  return (await store.take(KEYS.denied(digest))) !== undefined
}

/** digest 의 대기 요청 삭제 (클라이언트에서 거절 · 승인 소비 후 남은 요청) */
export async function dropApprovalRequest(store: MextStore, digest: string): Promise<void> {
  const id = await store.get(KEYS.pending(digest))
  await store.delete(KEYS.pending(digest))
  if (id !== undefined) await store.delete(KEYS.request(id))
}

function parseJson<T>(value: string | undefined): T | undefined {
  if (value === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as T) : undefined
  } catch {
    return undefined
  }
}

/** 키 정렬 JSON (undefined 키 제외). toJSON (Date 등) · Map · Set 도 내용으로 구분한다 (다른 입력 = 다른 digest) */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (value instanceof Map) return `{"$map":${stableStringify([...value.entries()])}}`
  if (value instanceof Set) return `{"$set":${stableStringify([...value.values()])}}`
  if (typeof value === "bigint") return `{"$bigint":${JSON.stringify(value.toString())}}`
  if (typeof value === "object" && value !== null && typeof (value as { toJSON?: unknown }).toJSON === "function") {
    return stableStringify((value as { toJSON: () => unknown }).toJSON())
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>
    const entries = Object.keys(record)
      .sort()
      .filter((k) => record[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`)
    return `{${entries.join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}
