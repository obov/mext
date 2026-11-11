import { ANY_SURFACE, type Surface } from "./caller.ts"
import { isSegment } from "./ids.ts"

/**
 * 승인 (defineCommand needsApproval · requiresConfirmation, spec §4 승인).
 * 승인이 필요한 호출을 누가 사람에게 확인받는지 = 표면마다 한 곳:
 *   ask     mext 가 ctx.ask confirm 으로 묻는다 (CLI 프롬프트 · --yes, MCP = MRTR). 기본
 *   client  클라이언트가 자기 화면에서 확인받고 요청에 확인 표시를 싣는다. mext 는 묻지 않는다
 */
export type ApprovalMode = "ask" | "client"

/** mext.config.ts 의 approval */
export interface ApprovalConfig {
  /**
   * 표면별 확인 방식. 키 = 논리 표면 (ctx.caller.surface 와 같은 값) 또는 "*" (적지 않은 표면 전부). 적지 않은 표면 = "ask".
   * client = 요청 _meta["dev.mext/approval"] = { confirmed: true } + 서버가 정한 행위자가 human 일 때만 통과
   */
  surfaces?: { readonly [surface: string]: ApprovalMode | undefined }
}

/** 감사 이벤트의 승인 신호 (AuditEvent.approval). 누가 · 어느 표면 = 같은 이벤트의 actor · principal · surface */
export interface ApprovalSignal {
  /** 이번 호출에 승인이 필요했는지 (needsApproval 조건식 결과. 예외 · boolean 아닌 값 = true) */
  required: boolean
  /** required: 그 표면의 확인 방식 */
  method?: ApprovalMode
  /** required: 확인됨. ask = ctx.ask 승인 (프롬프트 · --yes · MRTR accept), client = 요청의 확인 표시를 인정 */
  confirmed?: boolean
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

/** mext.config.ts 의 approval 형식 문제. 없으면 undefined */
export function approvalConfigProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "approval must be an object ({ surfaces })"
  const a = value as Record<string, unknown>
  const unknown = Object.keys(a).filter((k) => k !== "surfaces")
  if (unknown.length > 0) return `unknown approval key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`
  if (a.surfaces === undefined) return undefined
  if (typeof a.surfaces !== "object" || a.surfaces === null || Array.isArray(a.surfaces)) {
    return 'approval.surfaces must be an object (e.g. { web: "client" })'
  }
  for (const [surface, mode] of Object.entries(a.surfaces)) {
    if (surface !== ANY_SURFACE && !isSegment(surface)) return `approval.surfaces key "${surface}" must be a surface name (kebab-case) or "*"`
    if (mode !== "ask" && mode !== "client") return `approval.surfaces.${surface} must be "ask" or "client"`
  }
  return undefined
}
