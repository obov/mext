import { ANY_SURFACE, exposeProblem, type Exposure } from "./caller.ts"
import { COMMAND, type Command, type CommandContext } from "./command.ts"

/**
 * 폴더 정책 (spec §4 폴더 정책). commands/ 아래 폴더의 `_policy.ts` default export.
 * 그 폴더와 하위 폴더의 모든 명령어에 적용된다. 합치기 = 좁히기만 (applyPolicies)
 */
export interface PolicyDefinition {
  /** 실행에 필요한 scopes. 하위 정책 · 명령어의 scopes 와 합집합 */
  scopes?: readonly string[]
  /** 표면별 노출. 표면마다 모든 단계가 노출할 때만 노출 (AND) */
  expose?: Exposure
  /** 승인. true = 항상 필요. 조건식 = false 가 아닌 반환값 · 예외면 필요. false = 효과 없음 */
  needsApproval?: boolean | ((input: Record<string, unknown>, ctx: CommandContext) => boolean | Promise<boolean>)
}

export const POLICY: unique symbol = Symbol.for("@obov/mext/policy") as never

export interface Policy {
  readonly [POLICY]: true
  readonly scopes: readonly string[]
  readonly expose?: Exposure
  /** 항상 승인 필요 */
  readonly requiresConfirmation: boolean
  /** 승인 조건식 (needsApproval 이 함수일 때만) */
  needsApproval?(input: Record<string, unknown>, ctx: CommandContext): boolean | Promise<boolean>
}

const KEYS = new Set(["scopes", "expose", "needsApproval"])

/** 폴더 정책 정의. 형식 오류 = TypeError ("definePolicy: …", 빌드 = INVALID_POLICY) */
export function definePolicy(definition: PolicyDefinition): Policy {
  if (typeof definition !== "object" || definition === null || Array.isArray(definition)) {
    throw new TypeError("definePolicy: definition must be an object")
  }
  for (const key of Object.keys(definition)) {
    if (!KEYS.has(key)) throw new TypeError(`definePolicy: unknown key "${key}" (allowed: scopes, expose, needsApproval)`)
  }
  const d = definition as Record<string, unknown>
  if (d.scopes !== undefined) {
    if (!Array.isArray(d.scopes) || d.scopes.some((s) => typeof s !== "string" || s === "")) {
      throw new TypeError("definePolicy: scopes must be an array of non-empty strings")
    }
  }
  if (d.expose !== undefined) {
    const problem = exposeProblem(d.expose)
    if (problem !== undefined) throw new TypeError(`definePolicy: ${problem}`)
  }
  if (d.needsApproval !== undefined && typeof d.needsApproval !== "boolean" && typeof d.needsApproval !== "function") {
    throw new TypeError("definePolicy: needsApproval must be a boolean or a function")
  }
  const expose = d.expose === undefined || Object.keys(d.expose as object).length === 0 ? undefined : (Object.freeze({ ...(d.expose as Exposure) }) as Exposure)
  const condition = typeof d.needsApproval === "function" ? (d.needsApproval as Policy["needsApproval"]) : undefined
  return Object.freeze({
    [POLICY]: true as const,
    scopes: Object.freeze([...((d.scopes as string[] | undefined) ?? [])]),
    ...(expose ? { expose } : {}),
    requiresConfirmation: d.needsApproval === true,
    ...(condition
      ? {
          needsApproval(input: Record<string, unknown>, ctx: CommandContext) {
            return condition.call(definition, input, ctx)
          },
        }
      : {}),
  })
}

export function isPolicy(value: unknown): value is Policy {
  return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[POLICY] === true
}

/** 명령어 파일 (commands/ 기준 posix 경로) 에 적용되는 정책 파일 경로 (루트부터). file 없음 (내장 명령어) = 루트 정책만 */
export function policyFilesFor(file: string | undefined, policyFiles: ReadonlySet<string>): string[] {
  const dirs = [""]
  if (file !== undefined) {
    const parts = file.split("/").slice(0, -1)
    for (let i = 1; i <= parts.length; i++) dirs.push(parts.slice(0, i).join("/"))
  }
  return dirs.map((d) => (d === "" ? "_policy.ts" : `${d}/_policy.ts`)).filter((p) => policyFiles.has(p))
}

/**
 * 명령어 + 정책 (루트 → 하위 순) → 합친 Command (spec §4 폴더 정책). 정책 없음 = 그대로 (같은 객체).
 * scopes 합집합 (정책 순서 → 명령어, 중복 제거) · expose 표면마다 AND · 승인: 항상 필요가 하나라도 있으면 항상, 아니면 조건식 OR
 */
export function applyPolicies(command: Command, policies: readonly Policy[]): Command {
  if (policies.length === 0) return command
  const scopes = [...new Set([...policies.flatMap((p) => p.scopes), ...command.scopes])]
  const expose = mergeExposure([...policies.map((p) => p.expose), command.expose])
  const always = command.requiresConfirmation || policies.some((p) => p.requiresConfirmation)
  const conditions = always
    ? []
    : [
        ...policies.flatMap((p) => (p.needsApproval ? [p.needsApproval.bind(p)] : [])),
        ...(command.needsApproval ? [command.needsApproval.bind(command)] : []),
      ]
  // 원본의 getter (lazy 메타데이터 명령어의 input) 를 부르지 않도록 서술자로 복사
  const overrides: Record<string, unknown> = {
    scopes: Object.freeze(scopes),
    requiresConfirmation: always,
    ...(expose !== undefined ? { expose } : {}),
    ...(conditions.length > 0
      ? {
          needsApproval: async (input: Record<string, unknown>, ctx: CommandContext): Promise<boolean> => {
            // 루트부터 차례로. false 가 아닌 반환값 = 필요 (나머지는 부르지 않는다). 예외 = 그대로 전파 (승인 판정이 필요 + 보고로 처리)
            for (const condition of conditions) if (((await condition(input as never, ctx)) as unknown) !== false) return true
            return false
          },
        }
      : {}),
  }
  const merged: Record<PropertyKey, unknown> = {}
  for (const key of Reflect.ownKeys(command)) {
    if (key === "needsApproval" || key === "expose" || (typeof key === "string" && Object.hasOwn(overrides, key))) continue
    Object.defineProperty(merged, key, Object.getOwnPropertyDescriptor(command, key)!)
  }
  for (const [key, value] of Object.entries(overrides)) Object.defineProperty(merged, key, { value, enumerable: true })
  if (!Object.hasOwn(merged, COMMAND)) Object.defineProperty(merged, COMMAND, { value: true, enumerable: true })
  return Object.freeze(merged) as unknown as Command
}

/** 여러 expose 의 AND 를 정확히 표현하는 expose 하나. 모두 없음 = undefined */
function mergeExposure(list: readonly (Exposure | undefined)[]): Exposure | undefined {
  const defined = list.filter((e): e is Exposure => e !== undefined)
  if (defined.length === 0) return undefined
  if (defined.length === 1) return defined[0]
  const evaluate = (e: Exposure, surface: string | undefined): boolean =>
    surface !== undefined && Object.hasOwn(e, surface) ? e[surface] !== false : e[ANY_SURFACE] !== false
  const keys = new Set(defined.flatMap((e) => Object.keys(e).filter((k) => k !== ANY_SURFACE)))
  const out: Record<string, boolean> = {}
  const rest = defined.every((e) => evaluate(e, undefined))
  if (!rest) out[ANY_SURFACE] = false
  for (const key of [...keys].sort()) {
    const value = defined.every((e) => evaluate(e, key))
    if (value !== rest) out[key] = value
  }
  return Object.freeze(out) as Exposure
}
