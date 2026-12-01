import * as z from "zod"
import { MextError, unauthenticated, type ArgumentIssue } from "./errors.ts"
import type { Principal } from "./principal.ts"
import { STATE_KEY_PREFIX, type MextState } from "./state.ts"

/**
 * structured settings (specs/extensions.md §3.3 com.openai/settings). 선언 = OpenAI SettingsReadResult 의 schema · values (기본값) · layout,
 * mext = capability · read · update 도구 · state 저장 (주체 단위, 기본값과 다른 값만)
 */

/** capabilities.extensions 키 (OpenAI 원문) */
export const SETTINGS_CAPABILITY = "openai/settings"
export const DEFAULT_SETTINGS_READ_TOOL = "settings.read"
export const DEFAULT_SETTINGS_UPDATE_TOOL = "settings.update"
/** 저장값 ttl (update 마다 새로). store 가 ttl 을 요구한다 (§12.1) */
export const SETTINGS_TTL_MS = 400 * 24 * 60 * 60 * 1000
const SETTINGS_KEY_PREFIX = `${STATE_KEY_PREFIX}settings:`

export type SettingValue = string | number | boolean
export type SettingsValues = Record<string, SettingValue>

export type SettingSchema = { title: string; description?: string } & (
  | { type: "boolean" }
  | { type: "string"; enum?: string[]; minLength?: number; maxLength?: number; pattern?: string }
  | { type: "number" | "integer"; minimum?: number; maximum?: number; multipleOf?: number }
)

export type SettingsLayoutItem = { kind: "property"; property: string } | { kind: "tool"; tool: string; description?: string }

export interface SettingsGroup {
  kind: "group"
  title: string
  items: SettingsLayoutItem[]
}

/** 선언 정규형 (mcp.extensions["com.openai"].settings) */
export interface SettingsDeclaration {
  schema: { type: "object"; properties: Record<string, SettingSchema>; required?: string[] }
  values: SettingsValues
  layout?: SettingsGroup[]
  readTool: string
  updateTool: string
}

/** 선언 입력 (mext.config.ts). schema.type · readTool · updateTool = 생략 가능 */
export interface SettingsInput {
  schema: { type?: "object"; properties: Record<string, SettingSchema>; required?: string[] }
  values: SettingsValues
  layout?: SettingsGroup[]
  readTool?: string
  updateTool?: string
}

const PROPERTY_KEY = /^[A-Za-z][A-Za-z0-9_]*$/
const text = z.string().trim().min(1, "must be a non-empty string")
const count = z.number().int().min(0)
const base = { title: text, description: z.string().optional() }

const propertySchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("boolean"), ...base }),
  z
    .strictObject({
      type: z.literal("string"),
      ...base,
      enum: z
        .array(z.string())
        .min(1, "must not be empty")
        .refine((v) => new Set(v).size === v.length, "has duplicates")
        .optional(),
      minLength: count.optional(),
      maxLength: count.optional(),
      pattern: z
        .string()
        .refine((v) => compiles(v), "must be a valid regular expression")
        .optional(),
    })
    .refine((v) => v.minLength === undefined || v.maxLength === undefined || v.minLength <= v.maxLength, { message: "must not exceed maxLength", path: ["minLength"] }),
  z
    .strictObject({
      type: z.enum(["number", "integer"]),
      ...base,
      minimum: z.number().finite().optional(),
      maximum: z.number().finite().optional(),
      multipleOf: z.number().finite().positive().optional(),
    })
    .refine((v) => v.minimum === undefined || v.maximum === undefined || v.minimum <= v.maximum, { message: "must not exceed maximum", path: ["minimum"] }),
])

const layoutItem = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("property"), property: text }),
  z.strictObject({ kind: z.literal("tool"), tool: text, description: z.string().optional() }),
])

/** com.openai/settings declare 스키마. 정규형 = schema.type · readTool · updateTool 채움 */
export const settingsDeclarationSchema: z.ZodType<SettingsDeclaration> = z
  .strictObject({
    schema: z.strictObject({
      type: z.literal("object").optional(),
      properties: z
        .record(z.string(), propertySchema)
        .refine((v) => Object.keys(v).length > 0, "must declare at least one property"),
      required: z.array(z.string()).optional(),
    }),
    values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
    layout: z.array(z.strictObject({ kind: z.literal("group"), title: text, items: z.array(layoutItem) })).optional(),
    readTool: text.optional(),
    updateTool: text.optional(),
  })
  .superRefine((v, ctx) => {
    const properties = v.schema.properties
    for (const key of Object.keys(properties)) {
      if (!PROPERTY_KEY.test(key)) ctx.addIssue({ code: "custom", path: ["schema", "properties", key], message: "property names must match ^[A-Za-z][A-Za-z0-9_]*$" })
    }
    for (const key of v.schema.required ?? []) if (!(key in properties)) ctx.addIssue({ code: "custom", path: ["schema", "required"], message: `"${key}" is not a property` })
    for (const [key, property] of Object.entries(properties)) {
      if (!(key in v.values)) {
        ctx.addIssue({ code: "custom", path: ["values", key], message: "is missing (every property needs a default value)" })
        continue
      }
      const problem = settingValueProblem(property, v.values[key])
      if (problem !== undefined) ctx.addIssue({ code: "custom", path: ["values", key], message: problem })
    }
    for (const key of Object.keys(v.values)) if (!(key in properties)) ctx.addIssue({ code: "custom", path: ["values", key], message: "is not a property" })
    const placed = new Set<string>()
    for (const [g, group] of (v.layout ?? []).entries()) {
      for (const [i, item] of group.items.entries()) {
        if (item.kind !== "property") continue
        const path = ["layout", g, "items", i, "property"]
        if (!(item.property in properties)) ctx.addIssue({ code: "custom", path, message: `"${item.property}" is not a property` })
        else if (placed.has(item.property)) ctx.addIssue({ code: "custom", path, message: `"${item.property}" appears twice in layout` })
        placed.add(item.property)
      }
    }
    const read = v.readTool ?? DEFAULT_SETTINGS_READ_TOOL
    if (read === (v.updateTool ?? DEFAULT_SETTINGS_UPDATE_TOOL)) ctx.addIssue({ code: "custom", path: ["updateTool"], message: "must differ from readTool" })
  })
  .transform((v) => ({
    schema: { type: "object" as const, properties: v.schema.properties, ...(v.schema.required ? { required: v.schema.required } : {}) },
    values: v.values,
    ...(v.layout ? { layout: v.layout } : {}),
    readTool: v.readTool ?? DEFAULT_SETTINGS_READ_TOOL,
    updateTool: v.updateTool ?? DEFAULT_SETTINGS_UPDATE_TOOL,
  })) as unknown as z.ZodType<SettingsDeclaration>

function compiles(pattern: string): boolean {
  try {
    new RegExp(pattern, "u")
    return true
  } catch {
    return false
  }
}

/**
 * 값 하나가 property 규칙 (원문 SettingSchema) 을 통과하는가. 문제 문자열 또는 undefined.
 * property = 서버가 준 값 (mext test) 일 수 있어 모양을 가정하지 않는다
 */
export function settingValueProblem(property: unknown, value: unknown): string | undefined {
  const p = (typeof property === "object" && property !== null ? property : {}) as Record<string, unknown>
  switch (p.type) {
    case "boolean":
      return typeof value === "boolean" ? undefined : "must be a boolean"
    case "string": {
      if (typeof value !== "string") return "must be a string"
      if (Array.isArray(p.enum) && !p.enum.includes(value)) return `must be one of ${p.enum.map((e) => JSON.stringify(e)).join(", ")}`
      // JSON Schema 길이 = 코드 포인트 수
      const length = Array.from(value).length
      if (typeof p.minLength === "number" && length < p.minLength) return `must be at least ${p.minLength} characters`
      if (typeof p.maxLength === "number" && length > p.maxLength) return `must be at most ${p.maxLength} characters`
      if (typeof p.pattern === "string" && compiles(p.pattern) && !new RegExp(p.pattern, "u").test(value)) return `must match ${p.pattern}`
      return undefined
    }
    case "number":
    case "integer": {
      if (typeof value !== "number" || !Number.isFinite(value)) return `must be ${p.type === "integer" ? "an integer" : "a number"}`
      if (p.type === "integer" && !Number.isInteger(value)) return "must be an integer"
      if (typeof p.minimum === "number" && value < p.minimum) return `must be at least ${p.minimum}`
      if (typeof p.maximum === "number" && value > p.maximum) return `must be at most ${p.maximum}`
      if (typeof p.multipleOf === "number" && p.multipleOf > 0 && !isMultiple(value, p.multipleOf)) return `must be a multiple of ${p.multipleOf}`
      return undefined
    }
    default:
      return `has an unsupported type ${JSON.stringify(p.type)} (boolean · string · number · integer)`
  }
}

function isMultiple(value: number, step: number): boolean {
  const ratio = value / step
  return Math.abs(ratio - Math.round(ratio)) < 1e-9
}

/** capabilities.extensions["openai/settings"] */
export function settingsCapability(declaration: SettingsDeclaration): { readTool: string; updateTool: string } {
  return { readTool: declaration.readTool, updateTool: declaration.updateTool }
}

/** 서버 도구 정의 (tools/list 항목). inputSchema · outputSchema = 원문 예시 모양 */
export interface SettingsToolDefinition {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  outputSchema: Record<string, unknown>
  annotations: Record<string, unknown>
}

export function settingsTools(declaration: SettingsDeclaration): { read: SettingsToolDefinition; update: SettingsToolDefinition } {
  const valueSchemas = Object.fromEntries(Object.entries(declaration.schema.properties).map(([key, property]) => [key, { ...property }]))
  return {
    read: {
      name: declaration.readTool,
      title: "Settings",
      description: "Read this app's settings for the current user: schema, current values and layout.",
      inputSchema: { type: "object", additionalProperties: false },
      outputSchema: {
        type: "object",
        properties: { schema: { type: "object" }, values: { type: "object" }, layout: { type: "array", items: { type: "object" } } },
        required: ["schema", "values"],
      },
      annotations: { title: "Settings", readOnlyHint: true },
    },
    update: {
      name: declaration.updateTool,
      title: "Update settings",
      description: "Change this app's settings for the current user. set = only the settings that changed.",
      inputSchema: {
        type: "object",
        properties: { set: { type: "object", properties: valueSchemas, minProperties: 1, additionalProperties: false } },
        required: ["set"],
        additionalProperties: false,
      },
      outputSchema: { type: "object", properties: { values: { type: "object" } }, required: ["values"] },
      annotations: { title: "Update settings", readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
  }
}

/** read 결과 (structuredContent) */
export function settingsReadResult(declaration: SettingsDeclaration, values: SettingsValues): Record<string, unknown> {
  return {
    schema: structuredClone(declaration.schema),
    values,
    ...(declaration.layout ? { layout: structuredClone(declaration.layout) } : {}),
  }
}

export interface SettingsRuntime {
  declaration: SettingsDeclaration
  /** 주체의 현재 값 (기본값 포함 전부). ANONYMOUS = 기본값 */
  read(principal: Principal): Promise<SettingsValues>
  /** update 도구 arguments 검사 → 저장 → 현재 값 전부. 검사 실패 = MextError INVALID_ARGUMENT, ANONYMOUS = UNAUTHENTICATED */
  update(principal: Principal, args: unknown): Promise<SettingsValues>
}

export function createSettingsRuntime(declaration: SettingsDeclaration, state: MextState): SettingsRuntime {
  const { properties } = declaration.schema
  const keyOf = (principal: Principal): string => `${SETTINGS_KEY_PREFIX}${principal.id}`
  /** 저장된 기본값 밖 값. 선언에 없는 키 · 규칙에 맞지 않는 값 · 기본값과 같은 값 = 버린다 */
  const stored = async (principal: Principal): Promise<SettingsValues> => {
    const raw = await state.store.get(keyOf(principal))
    if (raw === undefined) return {}
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return {}
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {}
    const out: SettingsValues = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (key in properties && settingValueProblem(properties[key], value) === undefined && value !== declaration.values[key]) out[key] = value as SettingValue
    }
    return out
  }
  const isAnonymous = (principal: Principal): boolean => principal.kind === "anonymous"
  return {
    declaration,
    async read(principal) {
      return { ...declaration.values, ...(isAnonymous(principal) ? {} : await stored(principal)) }
    },
    async update(principal, args) {
      const set = parseUpdate(declaration, args)
      if (isAnonymous(principal)) throw unauthenticated("missing_token")
      const next: SettingsValues = { ...(await stored(principal)), ...set }
      for (const key of Object.keys(next)) if (next[key] === declaration.values[key]) delete next[key]
      if (Object.keys(next).length === 0) await state.store.delete(keyOf(principal))
      else await state.store.set(keyOf(principal), JSON.stringify(next), { ttlMs: SETTINGS_TTL_MS })
      return { ...declaration.values, ...next }
    },
  }
}

/** read 도구 arguments 검사: {} 만. 아님 = INVALID_ARGUMENT */
export function assertReadArguments(declaration: SettingsDeclaration, args: unknown): void {
  if (args === undefined || (isPlainObject(args) && Object.keys(args).length === 0)) return
  const keys = isPlainObject(args) ? Object.keys(args) : []
  const issues = keys.length > 0 ? keys.map((k) => ({ path: k, code: "unrecognized_keys", message: "the read tool takes no arguments" })) : [{ path: "", code: "invalid_type", message: "expected object" }]
  throw invalidSettings(declaration.readTool, issues, settingsTools(declaration).read.inputSchema)
}

/** update arguments → set (검사 통과 값). 위반 = INVALID_ARGUMENT (아무것도 저장하지 않는다) */
function parseUpdate(declaration: SettingsDeclaration, args: unknown): SettingsValues {
  const schema = settingsTools(declaration).update.inputSchema
  const fail = (issues: ArgumentIssue[], missing: string[] = []): never => {
    throw invalidSettings(declaration.updateTool, issues, schema, missing)
  }
  if (!isPlainObject(args)) return fail([{ path: "", code: "invalid_type", message: "expected object" }])
  const extra = Object.keys(args).filter((k) => k !== "set")
  if (extra.length > 0) fail(extra.map((k) => ({ path: k, code: "unrecognized_keys", message: "unknown argument (only set)" })))
  const set = args.set
  if (set === undefined) fail([{ path: "set", code: "invalid_type", message: "required" }], ["set"])
  if (!isPlainObject(set)) return fail([{ path: "set", code: "invalid_type", message: "expected object" }])
  if (Object.keys(set).length === 0) fail([{ path: "set", code: "too_small", message: "must change at least one setting" }])
  const issues: ArgumentIssue[] = []
  for (const [key, value] of Object.entries(set)) {
    const property = declaration.schema.properties[key]
    if (property === undefined) {
      issues.push({ path: `set.${key}`, code: "unrecognized_keys", message: "is not a setting" })
      continue
    }
    const problem = settingValueProblem(property, value)
    if (problem !== undefined) issues.push({ path: `set.${key}`, code: "invalid_value", message: problem })
  }
  if (issues.length > 0) fail(issues)
  return set as SettingsValues
}

function invalidSettings(tool: string, issues: ArgumentIssue[], expected: Record<string, unknown>, missing: string[] = []): MextError<"INVALID_ARGUMENT"> {
  const summary = issues.map((i) => `${i.path === "" ? "(arguments)" : i.path}: ${i.message}`).join("; ")
  return new MextError("INVALID_ARGUMENT", `Invalid arguments for ${tool}: ${summary}`, {
    command: tool,
    missing_fields: missing,
    issues,
    expected_schema: expected,
    examples: [],
  })
}

/**
 * 서버 생성 시 검사 (specs/extensions.md §3.3): settings 도구 이름 = 다른 도구와 겹침, layout tool = 도구 목록에 없음 · {} 를 받지 못함 · settings 도구 자신.
 * tools = 그 노출 방식의 도구 (명령어 · dispatcher). acceptsEmpty = 입력 {} 통과
 */
export function settingsToolProblems(declaration: SettingsDeclaration, tools: readonly { name: string; acceptsEmpty: boolean }[]): string[] {
  const problems: string[] = []
  const byName = new Map(tools.map((t) => [t.name, t]))
  for (const name of [declaration.readTool, declaration.updateTool]) {
    if (byName.has(name)) problems.push(`tool name ${name} is already used by another tool (set readTool · updateTool)`)
  }
  for (const group of declaration.layout ?? []) {
    for (const item of group.items) {
      if (item.kind !== "tool") continue
      if (item.tool === declaration.readTool || item.tool === declaration.updateTool) {
        problems.push(`layout tool ${item.tool} is a settings tool`)
        continue
      }
      const tool = byName.get(item.tool)
      if (tool === undefined) problems.push(`layout tool ${item.tool} is not a tool of this server (with tools "command", every command has a tool; otherwise only ui commands)`)
      else if (!tool.acceptsEmpty) problems.push(`layout tool ${item.tool}: hosts call it with {}, but its input requires a value`)
    }
  }
  return problems.map((p) => `com.openai/settings: ${p}`)
}

/* 실서버 출력 점검 (mext test · inspector, specs/extensions.md §6). mext 서버가 아니어도 같은 규칙: 모양을 가정하지 않는다 */

/** tools/list 항목 (점검에 쓰는 필드) */
export interface SettingsRemoteTool {
  name: string
  title?: unknown
  inputSchema?: Record<string, unknown>
  outputSchema?: unknown
  annotations?: Record<string, unknown>
  _meta?: Record<string, unknown>
}

/** server capabilities 의 settings 광고: extensions["openai/settings"] 없으면 experimental. 없음 = undefined */
export function advertisedSettings(server: unknown): { readTool: unknown; updateTool: unknown } | undefined {
  const caps = isPlainObject(server) ? server : {}
  for (const place of ["extensions", "experimental"]) {
    const block = caps[place]
    const value = isPlainObject(block) ? block[SETTINGS_CAPABILITY] : undefined
    if (isPlainObject(value)) return { readTool: value.readTool, updateTool: value.updateTool }
  }
  return undefined
}

/** 단계 2: 도구 이름 · tools/list 존재 = fail 문제, 도구 모양 = warn */
export function settingsServerFindings(server: unknown, tools: readonly SettingsRemoteTool[]): { fail: string[]; warn: { tool: string; message: string }[] } {
  const advertised = advertisedSettings(server)
  if (advertised === undefined) return { fail: [], warn: [] }
  const fail: string[] = []
  const warn: { tool: string; message: string }[] = []
  const byName = new Map(tools.map((t) => [t.name, t]))
  for (const field of ["readTool", "updateTool"] as const) {
    const name = advertised[field]
    if (typeof name !== "string" || name.trim() === "") fail.push(`${field} must be a non-blank tool name`)
    else if (!byName.has(name)) fail.push(`${field} ${name} is not in tools/list`)
  }
  const read = typeof advertised.readTool === "string" ? byName.get(advertised.readTool) : undefined
  if (read) {
    if (requiredOf(read.inputSchema).length > 0) warn.push({ tool: read.name, message: `hosts call the read tool with {}, but inputSchema requires ${requiredOf(read.inputSchema).join(", ")}` })
    if (read.annotations?.readOnlyHint !== true) warn.push({ tool: read.name, message: `the read tool should be read-only (annotations.readOnlyHint is not true)` })
    const output = isPlainObject(read.outputSchema) ? read.outputSchema : undefined
    if (output === undefined) warn.push({ tool: read.name, message: `the read tool must declare an outputSchema (SettingsReadResult)` })
    else {
      const missing = ["schema", "values"].filter((k) => !requiredOf(output).includes(k))
      if (missing.length > 0) warn.push({ tool: read.name, message: `outputSchema.required lacks ${missing.join(", ")}` })
    }
  }
  const update = typeof advertised.updateTool === "string" ? byName.get(advertised.updateTool) : undefined
  if (update) {
    const properties = update.inputSchema?.properties
    if (!isPlainObject(properties) || !isPlainObject(properties.set)) warn.push({ tool: update.name, message: `inputSchema has no set object (SettingsUpdateArguments)` })
    else if (!requiredOf(update.inputSchema).includes("set")) warn.push({ tool: update.name, message: `inputSchema.required lacks set` })
  }
  return { fail, warn }
}

/** 단계 3: read 결과 (structuredContent) 의 모양 문제 (원문 SettingsReadResult). tools = tools/list (layout tool 참조) */
export function settingsReadProblems(result: unknown, tools: readonly SettingsRemoteTool[]): string[] {
  if (!isPlainObject(result)) return ["read result has no structuredContent object"]
  const problems: string[] = []
  const schema = isPlainObject(result.schema) ? result.schema : undefined
  const properties = isPlainObject(schema?.properties) ? schema.properties : undefined
  if (properties === undefined) return ["schema.properties is missing"]
  const values = isPlainObject(result.values) ? result.values : undefined
  if (values === undefined) problems.push("values is missing")
  for (const [key, property] of Object.entries(properties)) {
    const type = isPlainObject(property) ? property.type : undefined
    if (!["boolean", "string", "number", "integer"].includes(type as string)) {
      problems.push(`schema.properties.${key}: type ${JSON.stringify(type)} is not boolean · string · number · integer`)
      continue
    }
    if (!isPlainObject(property) || typeof property.title !== "string" || property.title.trim() === "") problems.push(`schema.properties.${key}: title is missing`)
    if (values === undefined) continue
    if (!(key in values)) problems.push(`values.${key} is missing (every property needs a current or default value)`)
    else {
      const problem = settingValueProblem(property, values[key])
      if (problem !== undefined) problems.push(`values.${key} ${problem}`)
    }
  }
  const byName = new Map(tools.map((t) => [t.name, t]))
  if (result.layout !== undefined) {
    if (!Array.isArray(result.layout)) problems.push("layout must be an array")
    else {
      for (const [g, group] of result.layout.entries()) {
        const items = isPlainObject(group) && Array.isArray(group.items) ? group.items : undefined
        if (!isPlainObject(group) || group.kind !== "group" || typeof group.title !== "string" || items === undefined) {
          problems.push(`layout[${g}] must be { kind: "group", title, items }`)
          continue
        }
        for (const item of items) {
          if (isPlainObject(item) && item.kind === "property" && typeof item.property === "string") {
            if (!(item.property in properties)) problems.push(`layout[${g}]: property ${item.property} is not in schema.properties`)
          } else if (isPlainObject(item) && item.kind === "tool" && typeof item.tool === "string") {
            const tool = byName.get(item.tool)
            if (tool === undefined) problems.push(`layout[${g}]: tool ${item.tool} is not in tools/list`)
            else if (requiredOf(tool.inputSchema).length > 0) problems.push(`layout[${g}]: tool ${item.tool} is called with {}, but inputSchema requires ${requiredOf(tool.inputSchema).join(", ")}`)
          } else problems.push(`layout[${g}]: item ${JSON.stringify(item)} is not { kind: "property", property } or { kind: "tool", tool }`)
        }
      }
    }
  }
  return problems
}

/** 왕복에 쓸 다른 유효 값 (boolean = 반대 · enum = 다른 값 · number · integer = 범위 안 다른 값 · 그 외 = 같은 값) */
export function otherSettingValue(property: unknown, current: unknown): unknown {
  const p = isPlainObject(property) ? property : {}
  if (p.type === "boolean") return current !== true
  if (p.type === "string") {
    const other = Array.isArray(p.enum) ? p.enum.find((e) => e !== current) : undefined
    return other ?? current
  }
  if ((p.type === "number" || p.type === "integer") && typeof current === "number") {
    const step = typeof p.multipleOf === "number" && p.multipleOf > 0 ? p.multipleOf : 1
    for (const candidate of [current + step, current - step]) if (settingValueProblem(p, candidate) === undefined) return candidate
  }
  return current
}

function requiredOf(schema: unknown): string[] {
  return isPlainObject(schema) && Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : []
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
