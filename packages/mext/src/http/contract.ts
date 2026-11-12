import { describeCommand } from "../manifest.ts"
import type { JsonSchema, Registry } from "../registry.ts"
import { RESERVED_ERROR_CODES } from "../errors.ts"
import { diffSchemas, type FindingLevel, type SchemaChange } from "./schema-diff.ts"

/**
 * 계약 비교 (specs/http.md §8). HTTP 버전 = OpenAPI 문서 (§5) 의 operation, MCP · CLI = mcp.json 의 명령어.
 * 결과 = 발견 사항 목록. 판정 수준 = §8.2 (error = 깨짐 · warn = 경고 · info = 안전)
 */

export interface Finding {
  level: FindingLevel
  /** v<N> (HTTP 버전) · mcp · scenario · config */
  scope: string
  command?: string
  /** input.<필드> · output.<필드> · 시나리오 파일 등 */
  path?: string
  message: string
}

/** _snapshot/mcp.json: MCP · CLI 계약 (expose 무관, 전체 명령어) */
export interface McpContract {
  commands: McpContractCommand[]
}

export interface McpContractCommand {
  id: string
  aliases: string[]
  inputSchema: JsonSchema
  outputSchema?: JsonSchema
  readOnly: boolean
  destructive: boolean
  requiresConfirmation: boolean
  needsApproval?: "conditional"
  scopes: string[]
  deprecated?: { replacement?: string; at?: string; message?: string }
}

/** Registry → MCP 계약 (ID 순) */
export function mcpContract(registry: Registry): McpContract {
  return {
    commands: [...registry.commands.values()]
      .map((entry) => {
        const c = describeCommand(entry)
        return {
          id: c.id,
          aliases: [...c.aliases].sort(),
          inputSchema: c.inputSchema,
          ...(c.outputSchema ? { outputSchema: c.outputSchema } : {}),
          readOnly: c.readOnly,
          destructive: c.destructive,
          requiresConfirmation: c.requiresConfirmation,
          ...(c.needsApproval ? { needsApproval: c.needsApproval } : {}),
          scopes: [...c.scopes].sort(),
          ...(c.deprecated ? { deprecated: { ...c.deprecated } } : {}),
        }
      })
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  }
}

/** 스냅샷 파일 내용 (2칸 들여쓰기 + 줄바꿈) */
export function contractJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

/** 승인 수준: none < conditional < required */
type Approval = "none" | "conditional" | "required"
const APPROVAL_RANK: Record<Approval, number> = { none: 0, conditional: 1, required: 2 }

interface Safety {
  readOnly: boolean
  scopes: string[]
  approval: Approval
  deprecated: boolean
}

/** 명령어 하나의 안전성 · deprecated 비교 (HTTP · MCP 공통) */
function compareSafety(before: Safety, after: Safety, add: (level: FindingLevel, message: string) => void): void {
  if (before.readOnly && !after.readOnly) add("error", "readOnly removed (anonymous · read-only callers are refused)")
  if (!before.readOnly && after.readOnly) add("info", "became readOnly")
  const added = after.scopes.filter((s) => !before.scopes.includes(s))
  const removed = before.scopes.filter((s) => !after.scopes.includes(s))
  if (added.length > 0) add("error", `scopes added: ${added.join(", ")}`)
  if (removed.length > 0) add("info", `scopes removed: ${removed.join(", ")}`)
  if (APPROVAL_RANK[after.approval] > APPROVAL_RANK[before.approval]) add("error", `approval ${before.approval} → ${after.approval}`)
  else if (APPROVAL_RANK[after.approval] < APPROVAL_RANK[before.approval]) add("info", `approval ${before.approval} → ${after.approval}`)
  if (!before.deprecated && after.deprecated) add("warn", "deprecated")
}

function schemaFindings(changes: SchemaChange[], prefix: "input" | "output", add: (level: FindingLevel, message: string, path?: string) => void): void {
  for (const change of changes) add(change.level, change.message, change.path === "" ? prefix : `${prefix}.${change.path}`)
}

/** mcp.json ↔ 지금 (§8.4) */
export function compareMcp(before: McpContract, after: McpContract): Finding[] {
  const findings: Finding[] = []
  const now = new Map(after.commands.map((c) => [c.id, c]))
  const then = new Map(before.commands.map((c) => [c.id, c]))
  for (const old of before.commands) {
    const add = (level: FindingLevel, message: string, path?: string): void => {
      findings.push({ level, scope: "mcp", command: old.id, ...(path !== undefined ? { path } : {}), message })
    }
    const cur = now.get(old.id)
    if (!cur) {
      add("error", "command removed (tool · command ID). Keep it with deprecated: { replacement }, or accept with mext api snapshot --force")
      continue
    }
    const aliasesRemoved = old.aliases.filter((a) => !cur.aliases.includes(a))
    if (aliasesRemoved.length > 0) add("error", `aliases removed: ${aliasesRemoved.join(", ")}`)
    const aliasesAdded = cur.aliases.filter((a) => !old.aliases.includes(a))
    if (aliasesAdded.length > 0) add("info", `aliases added: ${aliasesAdded.join(", ")}`)
    schemaFindings(diffSchemas(old.inputSchema, cur.inputSchema, "input"), "input", add)
    if (old.outputSchema && cur.outputSchema) schemaFindings(diffSchemas(old.outputSchema, cur.outputSchema, "output"), "output", add)
    else if (old.outputSchema && !cur.outputSchema) add("warn", "output schema removed (output changes cannot be judged)", "output")
    compareSafety(mcpSafety(old), mcpSafety(cur), add)
  }
  for (const cur of after.commands) {
    if (!then.has(cur.id)) findings.push({ level: "info", scope: "mcp", command: cur.id, message: "command added" })
  }
  return findings
}

function mcpSafety(c: McpContractCommand): Safety {
  return {
    readOnly: c.readOnly,
    scopes: c.scopes,
    approval: c.requiresConfirmation ? "required" : c.needsApproval ? "conditional" : "none",
    deprecated: c.deprecated !== undefined,
  }
}

/* OpenAPI */

export type OpenApiDoc = Record<string, unknown>

export interface OpenApiOperation {
  command: string
  method: string
  path: string
  /** 경로 변수 · query · 본문을 합친 입력 스키마 */
  input: JsonSchema
  /** 필드 → 위치 (path · query · body) */
  locations: Record<string, string>
  output: JsonSchema
  summary?: string
  safety: Safety
  /** CommandError code → 상태 (http.errors) */
  errors: Record<string, number>
}

/** OpenAPI 문서 → operationId (명령어 ID) 별 operation */
export function openApiOperations(doc: OpenApiDoc): Map<string, OpenApiOperation> {
  const out = new Map<string, OpenApiOperation>()
  const paths = (doc.paths ?? {}) as Record<string, Record<string, Record<string, unknown>>>
  for (const [path, item] of Object.entries(paths)) {
    for (const [method, op] of Object.entries(item)) {
      const command = (op["x-mext-command"] ?? op.operationId) as string | undefined
      if (typeof command !== "string") continue
      const properties: Record<string, JsonSchema> = {}
      const required: string[] = []
      const locations: Record<string, string> = {}
      for (const p of (op.parameters ?? []) as { name: string; in: string; required?: boolean; schema?: JsonSchema }[]) {
        properties[p.name] = p.schema ?? {}
        locations[p.name] = p.in
        if (p.required) required.push(p.name)
      }
      const body = (op.requestBody as { content?: Record<string, { schema?: JsonSchema }> } | undefined)?.content?.["application/json"]?.schema
      const extra: JsonSchema = {}
      if (body) {
        for (const [name, schema] of Object.entries((body.properties ?? {}) as Record<string, JsonSchema>)) {
          properties[name] = schema
          locations[name] = "body"
        }
        if (Array.isArray(body.required)) required.push(...(body.required as string[]))
        if (body.additionalProperties !== undefined) extra.additionalProperties = body.additionalProperties
        // $ref (#/$defs/…) 대상
        if (body.$defs !== undefined) extra.$defs = body.$defs
      }
      const input: JsonSchema = { type: "object", properties, ...(required.length > 0 ? { required: [...new Set(required)].sort() } : {}), ...extra }
      const responses = (op.responses ?? {}) as Record<string, { content?: Record<string, { schema?: JsonSchema }> }>
      const output = responses["200"]?.content?.["application/json"]?.schema ?? {}
      const errors: Record<string, number> = {}
      for (const [status, response] of Object.entries(responses)) {
        const schema = response.content?.["application/json"]?.schema as { properties?: { error?: { properties?: { code?: { enum?: unknown } } } } } | undefined
        const codes = schema?.properties?.error?.properties?.code?.enum
        if (!Array.isArray(codes)) continue
        for (const code of codes) if (typeof code === "string" && !RESERVED_ERROR_CODES.includes(code)) errors[code] = Number(status)
      }
      const safety = (op["x-mext-safety"] ?? {}) as { readOnly?: boolean }
      const approval = op["x-mext-approval"]
      out.set(command, {
        command,
        method: method.toUpperCase(),
        path,
        input,
        locations,
        output,
        ...(typeof op.summary === "string" ? { summary: op.summary } : {}),
        safety: {
          readOnly: safety.readOnly === true,
          scopes: [...((op["x-mext-scopes"] ?? []) as string[])].sort(),
          approval: approval === "required" || approval === "conditional" ? approval : "none",
          deprecated: op.deprecated === true,
        },
        errors,
      })
    }
  }
  return out
}

/** 버전 문서 ↔ 문서 (§8.2). path = 버전 접두를 뺀 경로로 비교 (bump 된 다음 버전 문서와도 비교할 수 있게) */
export function compareOpenApi(before: OpenApiDoc, after: OpenApiDoc, scope: string): Finding[] {
  const findings: Finding[] = []
  const a = openApiOperations(before)
  const b = openApiOperations(after)
  for (const [id, old] of a) {
    const add = (level: FindingLevel, message: string, path?: string): void => {
      findings.push({ level, scope, command: id, ...(path !== undefined ? { path } : {}), message })
    }
    const cur = b.get(id)
    if (!cur) {
      add("error", `${old.method} ${versionPath(before, old.path)} removed`)
      continue
    }
    const from = `${old.method} ${versionPath(before, old.path)}`
    const to = `${cur.method} ${versionPath(after, cur.path)}`
    if (from !== to) add("error", `${from} → ${to}`)
    for (const [name, where] of Object.entries(old.locations)) {
      const now = cur.locations[name]
      if (now !== undefined && now !== where) add("error", `moved from ${where} to ${now}`, `input.${name}`)
    }
    schemaFindings(diffSchemas(old.input, cur.input, "input"), "input", add)
    schemaFindings(diffSchemas(old.output, cur.output, "output"), "output", add)
    compareSafety(old.safety, cur.safety, add)
    for (const [code, status] of Object.entries(old.errors)) {
      const now = cur.errors[code]
      if (now === undefined) add("info", `error ${code} no longer has its own status (${status} → 422)`)
      else if (now !== status) add("error", `error ${code} status ${status} → ${now}`)
    }
    for (const code of Object.keys(cur.errors)) if (old.errors[code] === undefined) add("info", `error ${code} status added (${cur.errors[code]})`)
    if (old.summary !== cur.summary) add("info", "description changed")
  }
  for (const id of b.keys()) if (!a.has(id)) findings.push({ level: "info", scope, command: id, message: "command added" })
  return findings
}

/** 문서 경로 → 버전 접두 뒤 경로 ({basePath}/v2/users/{id} → /users/{id}) */
export function versionPath(doc: OpenApiDoc, path: string): string {
  const version = (doc.info as { version?: string } | undefined)?.version
  const at = version === undefined ? -1 : path.indexOf(`/${version}/`)
  return at === -1 ? path : path.slice(at + version!.length + 1)
}
