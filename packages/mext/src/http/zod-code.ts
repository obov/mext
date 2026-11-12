import type { JsonSchema } from "../registry.ts"

/**
 * JSON Schema → Zod 코드 (mext api bump 의 변환 파일 뼈대, specs/http.md §8.3).
 * z.toJSONSchema 가 만드는 키워드만 옮긴다. 옮길 수 없는 부분 = z.unknown() + 주석 (사람이 고친다).
 * io = 스키마를 뽑은 방향 (input: additionalProperties false = z.strictObject, output: z.object 의 기본)
 */
export function zodCode(schema: JsonSchema, io: "input" | "output", indent = ""): string {
  return new ZodWriter(schema, io).write(schema, indent, [])
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/

/** format → Zod 최상위 함수 (pattern 은 그 함수가 만든다) */
const FORMATS: Readonly<Record<string, string>> = {
  email: "z.email()",
  uri: "z.url()",
  url: "z.url()",
  uuid: "z.uuid()",
  "date-time": "z.iso.datetime()",
  date: "z.iso.date()",
  time: "z.iso.time()",
  duration: "z.iso.duration()",
  ipv4: "z.ipv4()",
  ipv6: "z.ipv6()",
}

/** 옮기지 않아도 되는 키워드 (설명 · 메타 · 다른 키워드와 함께 처리) */
const IGNORED = new Set(["$schema", "$id", "$defs", "definitions", "title", "examples", "deprecated", "readOnly", "writeOnly", "propertyNames"])

class ZodWriter {
  private readonly root: JsonSchema
  private readonly io: "input" | "output"

  constructor(root: JsonSchema, io: "input" | "output") {
    this.root = root
    this.io = io
  }

  write(schema: JsonSchema, indent: string, refs: readonly string[]): string {
    if (typeof schema.$ref === "string") {
      const ref = schema.$ref
      if (refs.includes(ref)) return `z.unknown() /* TODO: recursive ${ref} */`
      const target = this.resolve(ref)
      if (target === undefined) return `z.unknown() /* TODO: unresolved ${ref} */`
      const { $ref: _ref, ...rest } = schema
      return this.write({ ...target, ...rest }, indent, [...refs, ref])
    }
    const code = this.base(schema, indent, refs)
    return typeof schema.description === "string" ? `${code}.describe(${JSON.stringify(schema.description)})` : code
  }

  private resolve(ref: string): JsonSchema | undefined {
    if (!ref.startsWith("#/")) return undefined
    let target: unknown = this.root
    for (const part of ref.slice(2).split("/")) {
      target = (target as Record<string, unknown> | undefined)?.[part.replace(/~1/g, "/").replace(/~0/g, "~")]
    }
    return isRecord(target) ? (target as JsonSchema) : undefined
  }

  private base(schema: JsonSchema, indent: string, refs: readonly string[]): string {
    const unknownKeys = Object.keys(schema).filter((k) => !HANDLED.has(k) && !IGNORED.has(k))
    if (unknownKeys.length > 0 || schema.allOf !== undefined) {
      const keys = [...(schema.allOf !== undefined ? ["allOf"] : []), ...unknownKeys]
      return `z.unknown() /* TODO: ${keys.join(", ")} not converted */`
    }
    for (const key of ["anyOf", "oneOf"] as const) {
      const list = schema[key]
      if (!Array.isArray(list)) continue
      const options = (list as JsonSchema[]).filter(isRecord)
      const nonNull = options.filter((o) => o.type !== "null")
      if (nonNull.length === 1 && options.length === 2) return `${this.write(nonNull[0]!, indent, refs)}.nullable()`
      return `z.union([${options.map((o) => this.write(o, indent, refs)).join(", ")}])`
    }
    if (schema.const !== undefined) return `z.literal(${JSON.stringify(schema.const)})`
    if (Array.isArray(schema.enum)) {
      const values = schema.enum as unknown[]
      if (values.length > 0 && values.every((v) => typeof v === "string")) return `z.enum(${JSON.stringify(values)})`
      if (values.length === 1) return `z.literal(${JSON.stringify(values[0])})`
      return `z.union([${values.map((v) => `z.literal(${JSON.stringify(v)})`).join(", ")}])`
    }
    if (Array.isArray(schema.type)) {
      const types = schema.type as string[]
      const rest = { ...schema }
      delete rest.type
      const nonNull = types.filter((t) => t !== "null")
      const one = (t: string): string => this.write({ ...rest, type: t }, indent, refs)
      const code = nonNull.length === 1 ? one(nonNull[0]!) : `z.union([${nonNull.map(one).join(", ")}])`
      return types.includes("null") ? `${code}.nullable()` : code
    }
    switch (schema.type) {
      case "string":
        return this.string(schema)
      case "integer":
      case "number":
        return this.number(schema)
      case "boolean":
        return "z.boolean()"
      case "null":
        return "z.null()"
      case "array":
        return this.array(schema, indent, refs)
      case "object":
        return this.object(schema, indent, refs)
      case undefined:
        if (isRecord(schema.properties)) return this.object(schema, indent, refs)
        return "z.unknown()"
      default:
        return `z.unknown() /* TODO: type ${String(schema.type)} */`
    }
  }

  private string(schema: JsonSchema): string {
    const format = typeof schema.format === "string" ? schema.format : undefined
    const known = format !== undefined ? FORMATS[format] : undefined
    let code = known ?? "z.string()"
    if (typeof schema.minLength === "number") code += `.min(${schema.minLength})`
    if (typeof schema.maxLength === "number") code += `.max(${schema.maxLength})`
    // 알려진 format 의 pattern = 그 함수가 만든다
    if (known === undefined && typeof schema.pattern === "string") code += `.regex(new RegExp(${JSON.stringify(schema.pattern)}))`
    if (format !== undefined && known === undefined) code += ` /* TODO: format ${format} not converted */`
    return code
  }

  private number(schema: JsonSchema): string {
    let code = schema.type === "integer" ? "z.int()" : "z.number()"
    if (typeof schema.minimum === "number") code += `.min(${schema.minimum})`
    if (typeof schema.exclusiveMinimum === "number") code += `.gt(${schema.exclusiveMinimum})`
    if (typeof schema.maximum === "number") code += `.max(${schema.maximum})`
    if (typeof schema.exclusiveMaximum === "number") code += `.lt(${schema.exclusiveMaximum})`
    if (typeof schema.multipleOf === "number") code += `.multipleOf(${schema.multipleOf})`
    return code
  }

  private array(schema: JsonSchema, indent: string, refs: readonly string[]): string {
    if (Array.isArray(schema.prefixItems)) {
      const items = (schema.prefixItems as JsonSchema[]).map((s) => this.write(s, indent, refs))
      const rest = isRecord(schema.items) ? `.rest(${this.write(schema.items, indent, refs)})` : ""
      return `z.tuple([${items.join(", ")}])${rest}`
    }
    let code = `z.array(${isRecord(schema.items) ? this.write(schema.items, indent, refs) : "z.unknown()"})`
    if (typeof schema.minItems === "number") code += `.min(${schema.minItems})`
    if (typeof schema.maxItems === "number") code += `.max(${schema.maxItems})`
    return code
  }

  private object(schema: JsonSchema, indent: string, refs: readonly string[]): string {
    const properties = isRecord(schema.properties) ? (schema.properties as Record<string, JsonSchema>) : {}
    const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : [])
    const extra = schema.additionalProperties
    const keys = Object.keys(properties)
    if (keys.length === 0 && isRecord(extra) && Object.keys(extra).length > 0) {
      return `z.record(z.string(), ${this.write(extra, indent, refs)})`
    }
    const inner = `${indent}  `
    const fields = keys.map((key) => {
      const field = properties[key]!
      let code = this.write(field, inner, refs)
      if (field.default !== undefined) code += `.default(${JSON.stringify(field.default)})`
      else if (!required.has(key)) code += ".optional()"
      return `${inner}${IDENTIFIER.test(key) ? key : JSON.stringify(key)}: ${code},`
    })
    const shape = fields.length === 0 ? "{}" : `{\n${fields.join("\n")}\n${indent}}`
    if (extra === false) return `${this.io === "input" ? "z.strictObject" : "z.object"}(${shape})`
    if (extra === true || (isRecord(extra) && Object.keys(extra).length === 0)) return `z.looseObject(${shape})`
    if (isRecord(extra)) return `z.object(${shape}).catchall(${this.write(extra, indent, refs)})`
    return `z.object(${shape})`
  }
}

const HANDLED = new Set([
  "$ref",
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
  "format",
  "pattern",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minItems",
  "maxItems",
  "default",
  "description",
])

function isRecord(value: unknown): value is JsonSchema {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
