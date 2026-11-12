import type { JsonSchema } from "../registry.ts"

/**
 * JSON Schema 호환 판정 (specs/http.md §8.2). 이전 스키마 (스냅샷) ↔ 새 스키마.
 * input = 이전 클라이언트가 보내던 값을 새 서버가 받아야 한다 (좁아지면 깨짐), output = 새 서버가 보내는 값을 이전 클라이언트가 받아야 한다 (넓어지면 깨짐).
 * 판정 대상 = z.toJSONSchema 가 만드는 키워드. $ref (#/$defs/…) 는 펼쳐서 비교. 판정할 수 없는 차이 = warn
 */

export type FindingLevel = "error" | "warn" | "info"

export interface SchemaChange {
  level: FindingLevel
  /** 점 구분 필드 경로 ("" = 스키마 전체, 배열 요소 = []) */
  path: string
  message: string
}

export type SchemaDirection = "input" | "output"

/** 변경 종류 → 방향별 수준 */
const LEVELS = {
  typeChanged: ["error", "error"],
  typeWidened: ["info", "error"],
  typeNarrowed: ["error", "info"],
  propertyRemoved: ["warn", "error"],
  propertyAdded: ["info", "info"],
  requiredAdded: ["error", "info"],
  becameRequired: ["error", "info"],
  becameOptional: ["info", "error"],
  enumAdded: ["info", "warn"],
  enumRemoved: ["error", "info"],
  constChanged: ["error", "error"],
  tightened: ["error", "info"],
  loosened: ["info", "warn"],
  closed: ["error", "info"],
  opened: ["info", "info"],
  optionAdded: ["info", "error"],
  optionRemoved: ["error", "info"],
  formatAdded: ["error", "warn"],
  formatRemoved: ["info", "info"],
  defaultChanged: ["info", "info"],
  unknown: ["warn", "warn"],
} as const satisfies Record<string, readonly [FindingLevel, FindingLevel]>

type ChangeKind = keyof typeof LEVELS

const LOWER_BOUNDS = ["minimum", "exclusiveMinimum", "minLength", "minItems", "minProperties"]
const UPPER_BOUNDS = ["maximum", "exclusiveMaximum", "maxLength", "maxItems", "maxProperties"]
/** 판정하는 키워드. 그 외 (설명 · 예시 · title) 는 무시, 모르는 키워드 차이 = unknown */
const HANDLED = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "prefixItems",
  "enum",
  "const",
  "anyOf",
  "oneOf",
  "allOf",
  "pattern",
  "format",
  "default",
  "uniqueItems",
  "multipleOf",
  "$ref",
  "$defs",
  "$schema",
  "$id",
  "id",
  "description",
  "title",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
  ...LOWER_BOUNDS,
  ...UPPER_BOUNDS,
])

export function diffSchemas(before: JsonSchema, after: JsonSchema, direction: SchemaDirection): SchemaChange[] {
  const changes: SchemaChange[] = []
  const add = (kind: ChangeKind, path: string, message: string): void => {
    changes.push({ level: LEVELS[kind][direction === "input" ? 0 : 1], path, message })
  }
  const roots = { before, after }
  const visit = (a: JsonSchema, b: JsonSchema, path: string, depth: number): void => {
    if (depth > 32) {
      add("unknown", path, "schema is too deep or recursive to compare")
      return
    }
    a = deref(a, roots.before)
    b = deref(b, roots.after)
    if (canonical(a) === canonical(b)) return

    // anyOf · oneOf: 선택지 집합 비교 (z.nullable · union)
    for (const key of ["anyOf", "oneOf"] as const) {
      if (a[key] !== undefined || b[key] !== undefined) {
        const xs = options(a, key)
        const ys = options(b, key)
        const left = new Set(xs.map((x) => canonical(deref(x, roots.before))))
        const right = new Set(ys.map((y) => canonical(deref(y, roots.after))))
        const removed = [...left].filter((x) => !right.has(x))
        const added = [...right].filter((y) => !left.has(y))
        if (removed.length > 0 && added.length > 0) {
          // 선택지 하나가 바뀐 경우 = 그 선택지끼리 비교
          if (removed.length === 1 && added.length === 1) {
            visit(JSON.parse(removed[0]!) as JsonSchema, JSON.parse(added[0]!) as JsonSchema, path, depth + 1)
          } else add("unknown", path, `${key} options changed`)
        } else {
          for (const y of added) add("optionAdded", path, `${key} option added: ${describe(JSON.parse(y) as JsonSchema)}`)
          for (const x of removed) add("optionRemoved", path, `${key} option removed: ${describe(JSON.parse(x) as JsonSchema)}`)
        }
        // 한쪽만 anyOf = 나머지 키워드는 선택지 비교에 들어갔다
        if (a[key] !== undefined && b[key] !== undefined) compareRest(a, b, path, depth, new Set([key]))
        return
      }
    }
    compareRest(a, b, path, depth, new Set())
  }

  const compareRest = (a: JsonSchema, b: JsonSchema, path: string, depth: number, skip: ReadonlySet<string>): void => {
    // type
    const ta = types(a)
    const tb = types(b)
    if (ta && tb) {
      // integer ⊂ number
      const accepts = (set: ReadonlySet<string>, t: string): boolean => set.has(t) || (t === "integer" && set.has("number"))
      const change = `type ${[...ta].join("|")} → ${[...tb].join("|")}`
      const narrowed = [...ta].some((t) => !accepts(tb, t))
      const widened = [...tb].some((t) => !accepts(ta, t))
      if (narrowed && widened) add("typeChanged", path, change)
      else if (narrowed) add("typeNarrowed", path, change)
      else if (widened) add("typeWidened", path, change)
    } else if ((ta === undefined) !== (tb === undefined)) {
      add(ta ? "typeWidened" : "typeNarrowed", path, ta ? "type constraint removed" : "type constraint added")
    }

    // enum · const
    if (a.enum !== undefined || b.enum !== undefined) {
      if (Array.isArray(a.enum) && Array.isArray(b.enum)) {
        const left = new Set(a.enum.map((v) => JSON.stringify(v)))
        const right = new Set(b.enum.map((v) => JSON.stringify(v)))
        for (const v of right) if (!left.has(v)) add("enumAdded", path, `enum value added: ${v}`)
        for (const v of left) if (!right.has(v)) add("enumRemoved", path, `enum value removed: ${v}`)
      } else add(Array.isArray(a.enum) ? "loosened" : "tightened", path, Array.isArray(a.enum) ? "enum removed" : "enum added")
    }
    if (JSON.stringify(a.const) !== JSON.stringify(b.const)) {
      if (a.const === undefined) add("tightened", path, `const added: ${JSON.stringify(b.const)}`)
      else if (b.const === undefined) add("loosened", path, "const removed")
      else add("constChanged", path, `const ${JSON.stringify(a.const)} → ${JSON.stringify(b.const)}`)
    }

    // 수치 · 문자열 · 배열 제약
    for (const key of LOWER_BOUNDS) bound(a, b, key, path, "lower")
    for (const key of UPPER_BOUNDS) bound(a, b, key, path, "upper")
    if (a.pattern !== b.pattern) {
      if (b.pattern === undefined) add("loosened", path, "pattern removed")
      else add("tightened", path, a.pattern === undefined ? `pattern added: ${text(b.pattern)}` : `pattern ${text(a.pattern)} → ${text(b.pattern)}`)
    }
    if (a.multipleOf !== b.multipleOf) add(b.multipleOf === undefined ? "loosened" : "tightened", path, "multipleOf changed")
    if (a.uniqueItems !== b.uniqueItems) add(b.uniqueItems === true ? "tightened" : "loosened", path, `uniqueItems ${text(a.uniqueItems ?? false)} → ${text(b.uniqueItems ?? false)}`)
    if (a.format !== b.format) {
      if (b.format === undefined) add("formatRemoved", path, `format ${text(a.format)} removed`)
      else add("formatAdded", path, a.format === undefined ? `format added: ${text(b.format)}` : `format ${text(a.format)} → ${text(b.format)}`)
    }
    if (canonical(a.default, "data") !== canonical(b.default, "data")) add("defaultChanged", path, "default changed")

    // 객체
    const pa = record(a.properties)
    const pb = record(b.properties)
    if (pa || pb) {
      const ra = new Set(Array.isArray(a.required) ? (a.required as string[]) : [])
      const rb = new Set(Array.isArray(b.required) ? (b.required as string[]) : [])
      for (const key of Object.keys(pa ?? {})) {
        const at = join(path, key)
        if (!pb || !(key in pb)) {
          add("propertyRemoved", at, `field removed`)
          continue
        }
        if (!ra.has(key) && rb.has(key)) add("becameRequired", at, "optional → required")
        if (ra.has(key) && !rb.has(key)) add("becameOptional", at, "required → optional")
        visit(pa![key]!, pb[key]!, at, depth + 1)
      }
      for (const key of Object.keys(pb ?? {})) {
        if (pa && key in pa) continue
        const at = join(path, key)
        if (rb.has(key)) add("requiredAdded", at, "required field added")
        else add("propertyAdded", at, "optional field added")
      }
    }
    const xa = a.additionalProperties
    const xb = b.additionalProperties
    if (canonical(xa) !== canonical(xb)) {
      if (xb === false) add("closed", path, "additionalProperties → false")
      else if (xa === false) add("opened", path, "additionalProperties false removed")
      else if (isSchema(xa) && isSchema(xb)) visit(xa, xb, join(path, "*"), depth + 1)
      else add("unknown", path, "additionalProperties changed")
    }

    // 배열
    if (isSchema(a.items) && isSchema(b.items)) visit(a.items, b.items, `${path}[]`, depth + 1)
    else if (canonical(a.items) !== canonical(b.items)) add("unknown", `${path}[]`, "items changed")
    if (Array.isArray(a.prefixItems) || Array.isArray(b.prefixItems)) {
      const xs = Array.isArray(a.prefixItems) ? (a.prefixItems as JsonSchema[]) : []
      const ys = Array.isArray(b.prefixItems) ? (b.prefixItems as JsonSchema[]) : []
      if (xs.length !== ys.length) add("unknown", path, "prefixItems length changed")
      else xs.forEach((x, i) => visit(x, ys[i]!, `${path}[${i}]`, depth + 1))
    }

    // allOf · 그 외 키워드 = 같아야 한다 (판정하지 않음)
    if (canonical(a.allOf) !== canonical(b.allOf)) add("unknown", path, "allOf changed")
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (HANDLED.has(key) || skip.has(key)) continue
      if (canonical(a[key]) !== canonical(b[key])) add("unknown", path, `${key} changed`)
    }
  }

  const bound = (a: JsonSchema, b: JsonSchema, key: string, path: string, side: "lower" | "upper"): void => {
    const x = a[key]
    const y = b[key]
    if (x === y) return
    if (typeof x !== "number" && typeof y !== "number") return
    // lower: 값이 커지면 좁아짐. upper: 값이 작아지면 좁아짐. 새로 생김 = 좁아짐, 없어짐 = 넓어짐
    const tighter = typeof y !== "number" ? false : typeof x !== "number" ? true : side === "lower" ? y > x : y < x
    add(tighter ? "tightened" : "loosened", path, `${key} ${typeof x === "number" ? x : "-"} → ${typeof y === "number" ? y : "-"}`)
  }

  visit(before, after, "", 0)
  return changes
}

/**
 * 키 정렬 JSON (같은 스키마 판정). 스키마 위치에서는 호환과 무관한 키워드 (설명 · 예시) 를 뺀다.
 * mode: schema = 스키마 객체, map = 이름 → 스키마 (properties · $defs), data = 값 그대로 (enum · const · default)
 */
export function canonical(value: unknown, mode: "schema" | "map" | "data" = "schema"): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v, mode === "data" ? "data" : "schema")).join(",")}]`
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>
    const entries = Object.keys(object)
      .filter((k) => object[k] !== undefined && !(mode === "schema" && IGNORED.has(k)))
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(object[k], childMode(mode, k))}`)
    return `{${entries.join(",")}}`
  }
  return JSON.stringify(value) ?? "undefined"
}

function childMode(mode: "schema" | "map" | "data", key: string): "schema" | "map" | "data" {
  if (mode === "data") return "data"
  if (mode === "map") return "schema"
  if (MAP_KEYS.has(key)) return "map"
  if (DATA_KEYS.has(key)) return "data"
  return "schema"
}

/** 호환과 무관한 키워드 (설명 · 예시) */
const IGNORED = new Set(["description", "title", "examples", "$schema", "$id"])
const MAP_KEYS = new Set(["properties", "$defs", "definitions", "patternProperties", "dependentSchemas"])
const DATA_KEYS = new Set(["enum", "const", "default", "required", "examples"])

function deref(schema: JsonSchema, root: JsonSchema): JsonSchema {
  let current = schema
  for (let i = 0; i < 8 && typeof current.$ref === "string"; i++) {
    const ref = current.$ref
    if (!ref.startsWith("#/")) break
    let target: unknown = root
    for (const part of ref.slice(2).split("/")) {
      target = (target as Record<string, unknown> | undefined)?.[part.replace(/~1/g, "/").replace(/~0/g, "~")]
    }
    if (!isSchema(target)) break
    const { $ref: _ref, ...rest } = current
    current = { ...target, ...rest }
  }
  return current
}

function options(schema: JsonSchema, key: "anyOf" | "oneOf"): JsonSchema[] {
  const list = schema[key]
  if (Array.isArray(list)) return list.filter(isSchema)
  // anyOf 가 없는 쪽 = 선택지 1개 (anyOf 를 뺀 스키마 자신)
  const { anyOf: _a, oneOf: _o, ...rest } = schema
  return [rest]
}

function types(schema: JsonSchema): Set<string> | undefined {
  if (typeof schema.type === "string") return new Set([schema.type])
  if (Array.isArray(schema.type)) return new Set(schema.type as string[])
  return undefined
}

function record(value: unknown): Record<string, JsonSchema> | undefined {
  return isSchema(value) ? (value as Record<string, JsonSchema>) : undefined
}

function isSchema(value: unknown): value is JsonSchema {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 메시지용 값 표시 */
function text(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "undefined")
}

function join(path: string, key: string): string {
  return path === "" ? key : `${path}.${key}`
}

function describe(schema: JsonSchema): string {
  if (typeof schema.type === "string") return schema.type
  if (schema.const !== undefined) return JSON.stringify(schema.const)
  return canonical(schema).slice(0, 60)
}
