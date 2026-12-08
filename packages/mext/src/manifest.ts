import { createHash } from "node:crypto"
import type { ExtensionValues, FeatureMetaEntry } from "./features.ts"
import type { ManifestApi } from "./http/config.ts"
import type { CommandDeprecation, CommandHttp } from "./http/definition.ts"
import type { ManifestRelease } from "./http/meta.ts"
import type { ToolExposure } from "./mcp/dispatch.ts"
import type { JsonSchema, RegisteredCommand, Registry } from "./registry.ts"
import type { ManifestPrompt } from "./prompt.ts"
import { resourceEntries, type ManifestResource } from "./resource.ts"
import type { RouteAuth, RouteMethod } from "./route.ts"
import { loadRegistry } from "./scan.ts"
import type { CommandUi } from "./ui.ts"
import type { Icon } from "./icons.ts"

export const MANIFEST_SCHEMA_VERSION = 1

export interface ManifestCommand {
  id: string
  description: string
  /** 사람이 읽는 이름 (defineCommand title). 없음 = 명령어 ID. manifestHash 에 넣지 않는다 */
  title?: string
  /** 별칭 전체 ID */
  aliases: string[]
  /** commands/ 기준 상대 경로 (posix) */
  file?: string
  readOnly: boolean
  destructive: boolean
  /** 항상 승인 필요 (requiresConfirmation: true · needsApproval: true, §4 승인) */
  requiresConfirmation: boolean
  /** 승인이 조건식 (needsApproval 함수) 일 때만: 호출에 따라 승인이 필요할 수 있다. 없음 = 조건식 아님 */
  needsApproval?: "conditional"
  scopes: string[]
  positional: string[]
  examples: unknown[]
  /** JSON Schema 2020-12 */
  inputSchema: JsonSchema
  outputSchema?: JsonSchema
  /** task 명령어 (§12.6). 없음 = 동기 명령어 */
  task?: { ttlMs: number }
  /** deprecated (specs/http.md §6.2). 없음 = deprecated 아님. 있으면 manifestHash 입력 */
  deprecated?: CommandDeprecation
  /** 별도 도구 (defineCommand tool: "standalone", §12.2). 명령어 ID 도구로 호출. 없음 = dispatcher 경로. 있으면 manifestHash 입력 */
  standalone?: true
  /** 이벤트 (defineCommand events, §11.2) 이름 → 페이로드 JSON Schema 2020-12. 없음 = 선언 없음. manifestHash 입력 아님 */
  events?: Record<string, JsonSchema>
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
    ...(c.title !== undefined ? { title: c.title } : {}),
    aliases: [...entry.aliases],
    readOnly: c.readOnly,
    destructive: c.destructive,
    requiresConfirmation: c.requiresConfirmation,
    scopes: [...c.scopes],
    positional: [...c.positional],
    examples: [...c.examples],
    inputSchema: entry.inputSchema,
  }
  if (c.needsApproval !== undefined) out.needsApproval = "conditional"
  if (entry.file !== undefined) out.file = entry.file
  if (entry.outputSchema !== undefined) out.outputSchema = entry.outputSchema
  if (c.task !== undefined) out.task = { ttlMs: c.task.ttlMs }
  if (c.deprecated !== undefined) out.deprecated = { ...c.deprecated }
  if (c.tool === "standalone") out.standalone = true
  if (entry.eventSchemas !== undefined) out.events = { ...entry.eventSchemas }
  return out
}

/** registry 명령어 메타데이터 · 자원 uri · 프롬프트 이름 · 스키마의 manifestHash (빌드 manifest 와 같은 계산) */
export function registryManifestHash(registry: Registry): string {
  const resources = registry.resources ? resourceEntries(registry.resources).map((r) => r.uri) : []
  const prompts = [...(registry.prompts?.values() ?? [])].map((p) => ({ name: p.name, argsSchema: p.argsSchema }))
  return manifestHash([...registry.commands.values()].map(describeCommand), { resources, prompts })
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

/** mext build 의 .mext/manifest.json 명령어: Manifest 명령어 + 번들 모듈 경로 */
export interface BuildManifestCommand extends ManifestCommand {
  /** .mext/ 기준 상대 경로 (posix). commands/users/get.ts → "commands/users/get.js". default export = defineCommand 결과 */
  module: string
  /**
   * 표면별 노출 (defineCommand expose, §4). 없음 = 모든 표면. 서버 (mext start · handler.js · 로컬 bin) 가 실행 시 판정.
   * help · tools/list · 고객 CLI 내장 manifest 에는 싣지 않는다
   */
  expose?: Record<string, boolean>
  /** HTTP API 메타데이터 (defineCommand http, specs/http.md §3.1). 없음 = 기본 경로. help · 고객 CLI 내장 manifest 에는 싣지 않는다 */
  http?: CommandHttp | false
  /** MCP Apps 화면 (defineCommand ui, specs/apps.md §3). 없음 = ui 없는 명령어. help · 고객 CLI 내장 manifest 에는 싣지 않는다 */
  ui?: BuildManifestUi
  /** 확장 기능 선언 정규형 (specs/extensions.md §2.1). help · 고객 CLI 내장 manifest 에는 싣지 않는다 */
  extensions?: ExtensionValues
  /** 기능의 도구 _meta 출력 (specs/extensions.md §4). mext start 는 features 를 읽지 않고 이 값을 쓴다 */
  featureMeta?: FeatureMetaEntry[]
  /** 도구 icons (상대 경로 = 인라인 data: URI, spec §4 아이콘). help · 고객 CLI 내장 manifest 에는 싣지 않는다 */
  icons?: Icon[]
  /**
   * 적용된 폴더 정책 모듈 (.mext/ 기준, 루트부터. spec §4 폴더 정책). 없음 = 정책 없음.
   * scopes · expose · 승인 필드는 이미 합친 값. mext start 는 명령어 모듈을 import 할 때 이 모듈들도 import 해 합친다
   */
  policies?: string[]
}

/** .mext/manifest.json 의 commands[].ui. entry 가 있으면 uri (UI 자원) · entry (명령어 파일 기준 원래 경로) · file (번들 HTML) */
export interface BuildManifestUi extends Omit<CommandUi, "entry"> {
  /** ui://<mcp.name>/<명령어 ID>. entry 가 있을 때만 */
  uri?: string
  /** 선언한 entry (명령어 파일 기준). 참고용 */
  entry?: string
  /** 번들 HTML (.mext 기준, ui/<명령어 경로>.html). mext start 가 읽는다 (specs/apps.md §9) */
  file?: string
}

/** mext build 의 .mext/manifest.json 자원: 자원 메타데이터 + 번들 모듈 경로 */
export interface BuildManifestResource extends ManifestResource {
  /** .mext/ 기준 상대 경로 (posix). resources/users/profile.ts → "resources/users/profile.js". default export = defineResource 결과 */
  module: string
}

/** mext build 의 .mext/manifest.json 프롬프트: 프롬프트 메타데이터 + 번들 모듈 경로 */
export interface BuildManifestPrompt extends ManifestPrompt {
  /** .mext/ 기준 상대 경로 (posix). prompts/github/review.ts → "prompts/github/review.js". default export = definePrompt 결과 */
  module: string
}

/**
 * .mext/manifest.json (mext build 산출, mext start · handler.js 가 읽는다).
 * namespaces · description = Manifest 와 같음
 */
export interface BuildManifest extends Omit<Manifest, "commands"> {
  /** 빌드한 @obov/mext 버전. 실행 시 설치된 버전과 다르면 시작 오류 */
  mextVersion: string
  /** 빌드 식별자 (D3: mextVersion · manifestHash · 번들 코드의 sha256 앞 16자, 같은 입력 = 같은 값) */
  buildId: string
  /**
   * manifestHash(commands, { resources: 자원 uri, prompts: 이름 · argsSchema }). 전체 명령어 기준.
   * expose 로 숨긴 명령어가 있는 호출자에게는 서버가 그 보기의 값을 계산해 보낸다 (§4)
   */
  manifestHash: string
  /** MCP 도구 노출 방식 (mext.config.ts tools, 기본 execute). 고객 CLI 번들 형태의 호출 방식 (§12.2) */
  tools: ToolExposure
  /** mext.config.ts 번들 (.mext/ 기준). 설정 파일이 없으면 생략 */
  config?: string
  /** instrumentation.ts 번들 (.mext/ 기준). 없으면 생략 */
  instrumentation?: string
  /** ID 순 */
  commands: BuildManifestCommand[]
  /** MCP 자원 (§12.3). uri 순. 자원이 없으면 생략 */
  resources?: BuildManifestResource[]
  /** MCP 프롬프트 (§12.3). 이름 순. 프롬프트가 없으면 생략 */
  prompts?: BuildManifestPrompt[]
  /** routes/ (§12.4). 경로 순. route 가 없으면 생략. manifestHash 에 포함하지 않는다 (명령어 계약 아님) */
  routes?: BuildManifestRoute[]
  /** HTTP API 설정 (specs/http.md §2). api 설정이 없으면 생략 */
  api?: ManifestApi
  /** 변환 파일 (specs/http.md §7). 버전 · 명령어 순. 없으면 생략 */
  versions?: BuildManifestVersionFile[]
  /** 배포 식별 (루트 메타, specs/http.md §9). meta 설정이 있을 때만. buildId 계산에 넣지 않는다 */
  release?: ManifestRelease
  /** mext.config.ts mcp.icons (인라인 값, spec §6). mext start 는 번들 설정의 상대 경로 대신 이 값을 쓴다 */
  mcpIcons?: Icon[]
  /** 빌드 시점 도입 프로젝트 package.json version (spec §10 버전). mext start 의 serverInfo.version 기본값. 없음 = 생략 */
  projectVersion?: string
}

/** .mext/manifest.json 의 변환 파일. 모듈은 그 버전 · 명령어를 처음 부를 때 import */
export interface BuildManifestVersionFile {
  version: string
  command: string
  /** versionsDir 기준 상대 경로 (posix) */
  file: string
  /** .mext/ 기준 번들 */
  module: string
  http?: { method?: string; path?: string; errors?: Record<string, number> }
  inputSchema?: JsonSchema
  outputSchema?: JsonSchema
}

/** .mext/manifest.json 의 route */
export interface BuildManifestRoute {
  /** URL 경로 패턴 ("/items/[id]") */
  path: string
  /** routes/ 기준 상대 경로 (posix) */
  file: string
  /** export 한 메서드. 그 외 = 405 (모듈 import 없음) */
  methods: RouteMethod[]
  /** .mext/ 기준 상대 경로. routes/items/[id].ts → "routes/items/[id].js" */
  module: string
  /** 적용 값 (export > 설정 routes > 없음 = false). 참고용: 실행은 모듈 export + 설정으로 판정. 0.7.0 전 빌드 = 없음 */
  auth?: RouteAuth
  origin?: boolean
  /** 바이트 (true = server.maxBodyBytes 값) · false = 상한 없음 */
  maxBodyBytes?: number | false
}

/**
 * 명령어 계약의 지문: ID · 별칭 · positional · 입력 스키마 · 안전성 메타데이터 (readOnly · destructive ·
 * requiresConfirmation · needsApproval (조건식일 때만) · scopes) · deprecated · standalone (있을 때만) 의 정규화 JSON (키 정렬, ID 순) sha256 hex.
 * 설명 · examples · outputSchema · task · 파일 경로는 제외 (클라이언트의 help 캐시 · 플래그 파싱에 영향 없음).
 * extra.resources = 자원 uri (고정 URI · 템플릿 원문, §12.3), extra.prompts = 프롬프트 이름 · args JSON Schema (§12.3).
 * 둘 다 없거나 비면 명령어만의 값과 같다.
 * 빌드 manifest · 서버 (_meta["dev.mext/manifestHash"]) · 클라이언트가 같은 함수로 계산한다
 */
export function manifestHash(
  commands: readonly ManifestCommand[],
  extra: { resources?: readonly string[]; prompts?: readonly { name: string; argsSchema?: JsonSchema | undefined }[] } = {},
): string {
  const normalized = [...commands]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((c) => ({
      id: c.id,
      aliases: [...c.aliases].sort(),
      positional: c.positional,
      inputSchema: c.inputSchema,
      readOnly: c.readOnly,
      destructive: c.destructive,
      requiresConfirmation: c.requiresConfirmation,
      // 조건식일 때만 (없으면 속성 생략 = 기존 값과 같다)
      needsApproval: c.needsApproval,
      // deprecated 명령어만 (없으면 속성 생략 = 기존 값과 같다)
      deprecated: c.deprecated,
      // 별도 도구만 (없으면 속성 생략 = 기존 값과 같다)
      standalone: c.standalone,
      scopes: [...c.scopes].sort(),
    }))
  const resources = [...(extra.resources ?? [])].sort()
  const prompts = [...(extra.prompts ?? [])]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((p) => ({ name: p.name, argsSchema: p.argsSchema }))
  const value =
    resources.length > 0 || prompts.length > 0
      ? { commands: normalized, ...(resources.length > 0 ? { resources } : {}), ...(prompts.length > 0 ? { prompts } : {}) }
      : normalized
  return createHash("sha256").update(canonicalJson(value)).digest("hex")
}

/** 키 정렬 JSON (배열 순서 유지, undefined 속성 생략) */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`
}
