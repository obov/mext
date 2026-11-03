import type { JsonSchema, RegisteredCommand, Registry } from "./registry.ts"
import { loadRegistry } from "./scan.ts"

export const MANIFEST_SCHEMA_VERSION = 1

export interface ManifestCommand {
  id: string
  description: string
  /** 별칭 전체 ID */
  aliases: string[]
  /** commands/ 기준 상대 경로 (posix) */
  file?: string
  readOnly: boolean
  destructive: boolean
  requiresConfirmation: boolean
  scopes: string[]
  positional: string[]
  examples: unknown[]
  /** JSON Schema 2020-12 */
  inputSchema: JsonSchema
  outputSchema?: JsonSchema
}

export interface ManifestNamespace {
  id: string
  /** _index.md 내용 */
  description?: string
}

export interface Manifest {
  schemaVersion: typeof MANIFEST_SCHEMA_VERSION
  /** commands/_index.md 내용 */
  description?: string
  /** 루트 제외, ID 순 */
  namespaces: ManifestNamespace[]
  /** ID 순 */
  commands: ManifestCommand[]
}

/** 명령어 하나의 메타데이터 (manifest · help 공통) */
export function describeCommand(entry: RegisteredCommand): ManifestCommand {
  const c = entry.command
  const out: ManifestCommand = {
    id: entry.id,
    description: c.description,
    aliases: [...entry.aliases],
    readOnly: c.readOnly,
    destructive: c.destructive,
    requiresConfirmation: c.requiresConfirmation,
    scopes: [...c.scopes],
    positional: [...c.positional],
    examples: [...c.examples],
    inputSchema: entry.inputSchema,
  }
  if (entry.file !== undefined) out.file = entry.file
  if (entry.outputSchema !== undefined) out.outputSchema = entry.outputSchema
  return out
}

export function buildManifest(registry: Registry): Manifest {
  const manifest: Manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    namespaces: [],
    commands: [...registry.commands.values()].map(describeCommand),
  }
  for (const ns of registry.namespaces.values()) {
    if (ns.id === "") {
      if (ns.description !== undefined) manifest.description = ns.description
      continue
    }
    manifest.namespaces.push(ns.description === undefined ? { id: ns.id } : { id: ns.id, description: ns.description })
  }
  return manifest
}

/** 빌드 시 manifest 생성: commands/ 스캔 → Manifest (JSON 직렬화 가능) */
export async function generateManifest(dir: string): Promise<Manifest> {
  return buildManifest(await loadRegistry(dir))
}
