// 최소 JSON Schema (draft-07) 검사기: 공식 server.schema.json 사본 대조용 (시험 전용, 의존성 없음).
// 지원 = $ref (#/definitions) · allOf · anyOf · type · required · properties · additionalProperties (스키마) · items · enum · const · not ·
// pattern · minLength · maxLength (코드 포인트) · format uri (URL 로 읽힘). 그 밖 키워드는 무시한다 (description · example 등)

type Schema = Record<string, unknown>

export function validateJsonSchema(root: Schema, value: unknown): string[] {
  const out: string[] = []
  check(root, value, "$", out)
  return out

  function resolve(schema: Schema): Schema {
    const ref = schema.$ref
    if (typeof ref !== "string") return schema
    const path = ref.replace(/^#\//, "").split("/")
    let node: unknown = root
    for (const part of path) node = (node as Record<string, unknown>)[part]
    const { $ref: _ref, ...rest } = schema
    return { ...(node as Schema), ...rest }
  }

  function check(raw: Schema, v: unknown, at: string, errors: string[]): void {
    const schema = resolve(raw)
    if (Array.isArray(schema.allOf)) for (const sub of schema.allOf as Schema[]) check(sub, v, at, errors)
    if (Array.isArray(schema.anyOf) && !(schema.anyOf as Schema[]).some((sub) => matches(sub, v))) errors.push(`${at}: matches none of anyOf`)
    if (schema.not !== undefined && matches(schema.not as Schema, v)) errors.push(`${at}: matches not`)
    if (schema.const !== undefined && v !== schema.const) errors.push(`${at}: must equal ${JSON.stringify(schema.const)}`)
    if (Array.isArray(schema.enum) && !schema.enum.includes(v)) errors.push(`${at}: not in enum`)
    const type = schema.type
    if (typeof type === "string" && !typeOk(type, v)) {
      errors.push(`${at}: must be ${type}`)
      return
    }
    if (typeof v === "string") {
      const n = Array.from(v).length
      if (typeof schema.minLength === "number" && n < schema.minLength) errors.push(`${at}: shorter than ${schema.minLength}`)
      if (typeof schema.maxLength === "number" && n > schema.maxLength) errors.push(`${at}: longer than ${schema.maxLength}`)
      if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(v)) errors.push(`${at}: pattern ${schema.pattern}`)
      if (schema.format === "uri" && !URL.canParse(v)) errors.push(`${at}: not a URI`)
    }
    if (Array.isArray(v) && schema.items !== undefined) v.forEach((item, i) => check(schema.items as Schema, item, `${at}[${i}]`, errors))
    if (typeof v === "object" && v !== null && !Array.isArray(v)) {
      const obj = v as Record<string, unknown>
      for (const key of (schema.required as string[] | undefined) ?? []) if (!(key in obj)) errors.push(`${at}: ${key} is required`)
      const props = (schema.properties as Record<string, Schema> | undefined) ?? {}
      for (const [key, sub] of Object.entries(props)) if (key in obj) check(sub, obj[key], `${at}.${key}`, errors)
      if (typeof schema.additionalProperties === "object" && schema.additionalProperties !== null) {
        for (const [key, item] of Object.entries(obj)) if (!(key in props)) check(schema.additionalProperties as Schema, item, `${at}.${key}`, errors)
      }
    }
  }

  function matches(schema: Schema, v: unknown): boolean {
    const errors: string[] = []
    check(schema, v, "$", errors)
    return errors.length === 0
  }
}

function typeOk(type: string, v: unknown): boolean {
  if (type === "array") return Array.isArray(v)
  if (type === "object") return typeof v === "object" && v !== null && !Array.isArray(v)
  if (type === "integer") return Number.isInteger(v)
  return typeof v === type
}
