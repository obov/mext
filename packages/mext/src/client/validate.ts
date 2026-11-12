/**
 * JSON Schema 부분 검사기 (specs/http.md §11 런타임 검사, D1). 의존성 · eval · new Function 없음 (CSP).
 * 지원 = §8.2 판정 대상 키워드 (type · properties · required · additionalProperties · items · prefixItems · enum · const · anyOf · oneOf ·
 * allOf · 수치 · 문자열 · 배열 제약 · $ref) + format (email · uuid · date-time · uri). 모르는 키워드 · format = 통과 (서버가 최종 판정).
 * 이 모듈은 브라우저 번들에 들어간다: Node 내장 모듈 · Zod import 금지
 */

/** 서버 INVALID_ARGUMENT 의 issues 와 같은 모양 */
export interface SchemaIssue {
  /** 점 구분 경로. "" = 값 전체 */
  path: string
  code: string
  message: string
}

type Schema = Record<string, unknown>

/** 값 검사. 문제 없음 = 빈 목록. 경로 순서 = 값 순회 순서 */
export function validateValue(schema: unknown, value: unknown): SchemaIssue[] {
  const issues: SchemaIssue[] = []
  if (isObject(schema)) check(schema, value, "", schema, issues, 0)
  return issues
}

/** 원본 값에 없는 필수 필드 (서버 missing_fields 와 같은 판정: required 누락) */
export function missingFields(issues: readonly SchemaIssue[]): string[] {
  return issues.filter((i) => i.code === "invalid_type" && i.message === "Required").map((i) => i.path)
}

const FORMATS: Readonly<Record<string, RegExp>> = {
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  uuid: /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
  "date-time": /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i,
  uri: /^[A-Za-z][A-Za-z0-9+.-]*:[^\s]*$/,
}

const patterns = new Map<string, RegExp | null>()

function check(schema: Schema, value: unknown, path: string, root: Schema, issues: SchemaIssue[], depth: number): void {
  if (depth > 64) return
  const add = (code: string, message: string, at = path): void => {
    issues.push({ path: at, code, message })
  }
  if (typeof schema.$ref === "string") {
    const target = resolveRef(root, schema.$ref)
    if (target) check(target, value, path, root, issues, depth + 1)
  }

  // 조합
  if (Array.isArray(schema.allOf)) for (const s of schema.allOf) if (isObject(s)) check(s, value, path, root, issues, depth + 1)
  for (const key of ["anyOf", "oneOf"] as const) {
    const options = schema[key]
    if (!Array.isArray(options)) continue
    const passing = options.filter((s) => isObject(s) && validateAt(s, value, root, depth).length === 0).length
    if (passing === 0) add("invalid_union", "Invalid input: no matching option")
    else if (key === "oneOf" && passing > 1) add("invalid_union", "Invalid input: matches more than one option")
  }

  if (schema.const !== undefined && !same(schema.const, value)) add("invalid_value", `Invalid input: expected ${JSON.stringify(schema.const)}`)
  if (Array.isArray(schema.enum) && !schema.enum.some((v) => same(v, value))) {
    add("invalid_value", `Invalid option: expected one of ${schema.enum.map((v) => JSON.stringify(v)).join("|")}`)
  }

  // type
  const types = typeof schema.type === "string" ? [schema.type] : Array.isArray(schema.type) ? (schema.type as string[]) : undefined
  if (types && !types.some((t) => hasType(value, t))) {
    add("invalid_type", value === undefined ? "Required" : `Invalid input: expected ${types.join(" | ")}, received ${typeName(value)}`)
    return
  }

  if (typeof value === "string") {
    // 서버 (Zod) 와 같은 UTF-16 길이. 판정이 갈리면 서버 통과 값을 클라이언트가 막는다
    const length = value.length
    if (typeof schema.minLength === "number" && length < schema.minLength) add("too_small", `Too small: expected string to have >=${schema.minLength} characters`)
    if (typeof schema.maxLength === "number" && length > schema.maxLength) add("too_big", `Too big: expected string to have <=${schema.maxLength} characters`)
    if (typeof schema.pattern === "string") {
      const re = pattern(schema.pattern)
      if (re && !re.test(value)) add("invalid_format", `Invalid string: must match pattern ${schema.pattern}`)
    }
    if (typeof schema.format === "string") {
      const re = FORMATS[schema.format]
      if (re && !re.test(value)) add("invalid_format", `Invalid ${schema.format}`)
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) add("too_small", `Too small: expected number to be >=${schema.minimum}`)
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) add("too_small", `Too small: expected number to be >${schema.exclusiveMinimum}`)
    if (typeof schema.maximum === "number" && value > schema.maximum) add("too_big", `Too big: expected number to be <=${schema.maximum}`)
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) add("too_big", `Too big: expected number to be <${schema.exclusiveMaximum}`)
    if (typeof schema.multipleOf === "number" && schema.multipleOf > 0 && !isMultiple(value, schema.multipleOf)) {
      add("not_multiple_of", `Invalid number: must be a multiple of ${schema.multipleOf}`)
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) add("too_small", `Too small: expected array to have >=${schema.minItems} items`)
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) add("too_big", `Too big: expected array to have <=${schema.maxItems} items`)
    if (schema.uniqueItems === true && new Set(value.map((v) => canonical(v))).size !== value.length) add("invalid_value", "Invalid array: items must be unique")
    const prefix = Array.isArray(schema.prefixItems) ? schema.prefixItems : []
    value.forEach((item, i) => {
      const at = join(path, String(i))
      const s = i < prefix.length ? prefix[i] : schema.items
      if (s === false) add("too_big", "Too big: unexpected item", at)
      else if (isObject(s)) check(s, item, at, root, issues, depth + 1)
    })
  }

  if (isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties : {}
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === "string" && value[key] === undefined) add("invalid_type", "Required", join(path, key))
      }
    }
    for (const [key, item] of Object.entries(value)) {
      const at = join(path, key)
      const s = properties[key]
      if (isObject(s)) {
        if (item !== undefined) check(s, item, at, root, issues, depth + 1)
        continue
      }
      if (schema.additionalProperties === false) add("unrecognized_keys", `Unrecognized key: "${key}"`, at)
      else if (isObject(schema.additionalProperties) && item !== undefined) check(schema.additionalProperties, item, at, root, issues, depth + 1)
    }
  }
}

function validateAt(schema: Schema, value: unknown, root: Schema, depth: number): SchemaIssue[] {
  const issues: SchemaIssue[] = []
  check(schema, value, "", root, issues, depth + 1)
  return issues
}

function resolveRef(root: Schema, ref: string): Schema | undefined {
  if (ref === "#") return root
  if (!ref.startsWith("#/")) return undefined
  let target: unknown = root
  for (const part of ref.slice(2).split("/")) {
    if (!isObject(target)) return undefined
    target = target[part.replace(/~1/g, "/").replace(/~0/g, "~")]
  }
  return isObject(target) ? target : undefined
}

function hasType(value: unknown, type: string): boolean {
  switch (type) {
    case "string":
      return typeof value === "string"
    case "number":
      return typeof value === "number" && Number.isFinite(value)
    case "integer":
      return typeof value === "number" && Number.isInteger(value)
    case "boolean":
      return typeof value === "boolean"
    case "null":
      return value === null
    case "array":
      return Array.isArray(value)
    case "object":
      return isObject(value)
    default:
      return true
  }
}

function typeName(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  return typeof value
}

/** 잘못된 pattern = 검사하지 않는다 (서버가 최종) */
function pattern(source: string): RegExp | undefined {
  if (!patterns.has(source)) {
    try {
      patterns.set(source, new RegExp(source, "u"))
    } catch {
      try {
        patterns.set(source, new RegExp(source))
      } catch {
        patterns.set(source, null)
      }
    }
  }
  return patterns.get(source) ?? undefined
}

function isMultiple(value: number, step: number): boolean {
  const q = value / step
  return Math.abs(q - Math.round(q)) < 1e-9
}

function same(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b)
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`
  }
  return JSON.stringify(value) ?? "undefined"
}

function join(path: string, key: string): string {
  return path === "" ? key : `${path}.${key}`
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
