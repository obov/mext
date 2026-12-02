import * as z from "zod"
import { defineFeature, isFeature, type Feature, type MockHostAction } from "./features.ts"
import { SKILL_FILE, SKILL_NAME, SKILLS_DIR } from "./skills.ts"
import { advertisedSettings, SETTINGS_CAPABILITY, settingsCapability, settingsDeclarationSchema, settingsServerFindings } from "./settings.ts"
// ui.ts 상수를 import 하지 않는다: ui.ts → registry.ts → catalog.ts 순환에서 이 모듈 평가가 먼저 끝난다 (TDZ)
const UI_EXTENSION = "io.modelcontextprotocol/ui"
const UI_ENTRYPOINTS = ["global", "thread"] as const

/**
 * 내장 기능 카탈로그 (specs/extensions.md §3.3). 선언 이름 = 벤더 문서 그대로 (standard 가 되기 전에는 mext 고유 이름을 만들지 않는다)
 */

/** OpenAI plugin 디렉터리 category (developers.openai.com plugins/deploy/submission-errors "Listing and interface errors") */
export const OPENAI_CATEGORIES = [
  "Productivity",
  "Creativity",
  "Developer Tools",
  "Business & Operations",
  "Data & Analytics",
  "Communication",
  "Education & Research",
  "Security",
  "Finance",
  "Healthcare",
  "Travel",
  "Entertainment",
  "Other",
] as const

const text = z.string().trim().min(1, "must be a non-empty string")
const httpsUrl = text.refine((v) => {
  try {
    const url = new URL(v)
    return url.protocol === "https:" && url.username === "" && url.password === ""
  } catch {
    return false
  }
}, "must be an https URL")
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "must be a #rrggbb color")
/** plugin 루트 기준 상대 경로 (Agent Plugins §4.1). 파일 존재 · 루트 안은 target 생성이 검사한다 */
const relativePath = z
  .string()
  .regex(/^\.\/[^\\]+$/, 'must be a "./" relative path')
  .refine((v) => !v.split("/").includes(".."), 'must not contain ".."')

/** extensions["com.openai"].interface 의 경로 필드 (plugin 루트로 복사) */
export const OPENAI_INTERFACE_PATHS = ["composerIcon", "composerIconDark", "logo", "logoDark"] as const

const openAiInterfaceSchema = z.strictObject({
    displayName: text.optional(),
    shortDescription: text.optional(),
    longDescription: text.optional(),
    developerName: text.optional(),
    category: z.enum(OPENAI_CATEGORIES).optional(),
    websiteURL: httpsUrl.optional(),
    supportURL: httpsUrl.optional(),
    privacyPolicyURL: httpsUrl.optional(),
    termsOfServiceURL: httpsUrl.optional(),
    brandColor: color.optional(),
    brandColorDark: color.optional(),
    composerIcon: relativePath.optional(),
    composerIconDark: relativePath.optional(),
    logo: relativePath.optional(),
    logoDark: relativePath.optional(),
    capabilities: z.array(text).optional(),
    defaultPrompt: z.union([text, z.array(text)]).optional(),
})

/** com.openai/interface 의 키 (닫힌 목록. 통로 interfaceExtra 의 충돌 판정, specs/extensions.md §3.5) */
export const OPENAI_INTERFACE_KEYS: readonly string[] = Object.keys(openAiInterfaceSchema.shape)

export const openAiInterface = defineFeature({
  id: "com.openai/interface",
  scope: "plugin",
  status: "vendor",
  source: "https://developers.openai.com/plugins/build/plugins#add-openai-specific-metadata",
  declare: openAiInterfaceSchema,
  emit: {
    "com.openai": {
      // 경로 필드 = 프로젝트 루트의 같은 경로를 plugin 루트로 복사 (존재 · 루트 안 검사 = target)
      plugin: (value) => ({
        manifest: { interface: value },
        files: Object.fromEntries(OPENAI_INTERFACE_PATHS.flatMap((key) => (value[key] !== undefined ? [[value[key], { copy: value[key] }]] : []))),
      }),
    },
  },
})

/** .app.json (OpenAI plugin 루트) */
export const OPENAI_APP_FILE = ".app.json"
/** 등록 앱 id 형식 (submission-errors app_id_format) */
export const OPENAI_APP_ID = /^(?:asdk_app_|connector_|templated_apps_)[A-Za-z0-9][A-Za-z0-9_-]*$/
/** ChatGPT 브라우저 URL 의 연결 ID 접두 (plugin_asdk_app…) */
const APP_ID_URL_PREFIX = "plugin_"

export function appIdFormatMessage(alias: string, id: string): string {
  return `apps.${alias}.id "${id}" must start with asdk_app_, connector_ or templated_apps_ followed by letters, digits, _ or - (app_id_format)`
}

export const openAiApps = defineFeature({
  id: "com.openai/apps",
  scope: "plugin",
  status: "vendor",
  source: "https://developers.openai.com/plugins/deploy/submission-errors#mcp-server-reference-errors",
  declare: z
    .record(
      text,
      z.strictObject({
        id: text,
        required: z.boolean().optional(),
        optional: z.boolean().optional(),
      }),
    )
    .refine((v) => Object.keys(v).length > 0, "must map at least one alias to { id }"),
  emit: {
    "com.openai": {
      // plugin_ 접두 = 뗀다 (specs/extensions.md §3.3): 브라우저 URL = plugin_asdk_app…, 검사기 · 설치 캐시 = asdk_app_…
      plugin: (value) => {
        const warnings: string[] = []
        const apps = Object.fromEntries(
          Object.entries(value).map(([alias, app]) => {
            const id = app.id.startsWith(APP_ID_URL_PREFIX) ? app.id.slice(APP_ID_URL_PREFIX.length) : app.id
            if (id !== app.id) warnings.push(`apps.${alias}.id: removed the "${APP_ID_URL_PREFIX}" prefix of the ChatGPT URL (${app.id} → ${id})`)
            if (!OPENAI_APP_ID.test(id)) warnings.push(appIdFormatMessage(alias, id))
            return [alias, { ...app, id }]
          }),
        )
        return { manifest: { apps: `./${OPENAI_APP_FILE}` }, files: { [`./${OPENAI_APP_FILE}`]: `${JSON.stringify({ apps }, null, 2)}\n` }, warnings }
      },
    },
  },
})

/**
 * 설치 뒤 Setup 이 실행하는 Skill (specs/extensions.md §3.3). 선언 = 묶음의 Skill 이름, 출력 = plugin 루트 기준 SKILL.md 경로.
 * 묶음에 없는 Skill = target 의 경로 값 검사 (INVALID_PLUGIN)
 */
export const openAiOnboardingSkill = defineFeature({
  id: "com.openai/onboardingSkill",
  scope: "plugin",
  status: "vendor",
  source: "https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#plugin-onboarding",
  declare: z.string().regex(SKILL_NAME, "must be the name of a skill in skills/ (lowercase letters, digits and single hyphens)"),
  emit: { "com.openai": { plugin: (name) => ({ manifest: { onboardingSkill: `./${SKILLS_DIR}/${name}/${SKILL_FILE}` } }) } },
})

/** OpenAI MCP extensions 의 도구 _meta 키 (entrypoints) */
const OPENAI_UI = "openai/ui"

/** file entrypoint 의 확장자: HTML accept 의 확장자 형식 ("." 시작, 공백 · 쉼표 · 경로 구분자 없음) */
const FILE_EXTENSION = /^\.[^\s,/\\]+$/

const fileEntrypoint = z.strictObject({
  type: z.literal("file"),
  extensions: z
    .array(z.string().regex(FILE_EXTENSION, 'must be a file extension starting with "." (e.g. ".stl")'))
    .min(1, "must list at least one file extension")
    // accept 비교는 대소문자 무시 (.STL = .stl)
    .refine((v) => new Set(v.map((e) => e.toLowerCase())).size === v.length, "has duplicates (case-insensitive)"),
})

/** 선언 값 하나: "global" · "thread" · { type: "file", extensions } */
export type OpenAiEntrypoint = (typeof UI_ENTRYPOINTS)[number] | { type: "file"; extensions: string[] }

/** file entrypoint 의 표본 FileInput (validate · mockHost). name = 첫 확장자 (명령어 refine 이 확장자를 제한해도 통과하게) */
export function sampleFileInput(extension: string, resourceUri: string): { file: { name: string; resourceUri: string } } {
  return { file: { name: `sample${extension}`, resourceUri } }
}

/**
 * 사용자가 호스트 UI (사이드바 global · 대화 탭 thread · 파일 확장자 file) 에서 직접 여는 화면 (specs/apps.md §5.1). status proposed:
 * MCP Apps PR #847 (Draft) 이 사양에 들어가면 emit 에 "mcp" (_meta.ui.entrypoints) 를 더하고 ui.entrypoints 를 정식 별칭으로 (specs/extensions.md §3.4).
 * file 은 OpenAI 문서에만 있다 (ChatGPT Desktop 전용)
 */
export const openAiEntrypoints = defineFeature({
  id: "com.openai/entrypoints",
  scope: "command",
  status: "proposed",
  source: "https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#mcp-app-entrypoints",
  declare: z
    .array(z.union([z.enum(UI_ENTRYPOINTS), fileEntrypoint]))
    .min(1, `must be a non-empty array of ${UI_ENTRYPOINTS.map((e) => `"${e}"`).join(" · ")} · { type: "file", extensions }`)
    // 종류마다 1개 (OpenAI 문서 "up to three entrypoints": global · thread · file)
    .refine((v) => new Set(v.map(entrypointType)).size === v.length, "has the same entrypoint type twice (one each of global · thread · file)"),
  validate(value, { command, ui }) {
    if (ui?.entry === undefined) return ["needs ui.entry (there is no view to open)"]
    const problems: string[] = []
    // global · thread = 호스트는 입력 {} 로 부른다 (두 문서 모두 서버가 {} 를 받아야 한다)
    if (value.some((e) => typeof e === "string")) {
      const parsed = command.input.safeParse({})
      if (!parsed.success) {
        const required = parsed.error.issues.map((i) => i.path.join(".")).filter(Boolean)
        problems.push(`hosts open the view with input {}, but the input requires ${required.length > 0 ? required.join(", ") : "a value"} (make it optional or give it a default)`)
      }
    }
    // file = 호스트는 FileInput 으로 부른다. 불일치 = 열 때마다 INVALID_ARGUMENT 라 빌드 오류 (specs/apps.md §5.1)
    const file = value.find((e) => typeof e !== "string")
    if (file !== undefined) {
      const sample = sampleFileInput(file.extensions[0]!, "host-resource://example")
      const parsed = command.input.safeParse(sample)
      if (!parsed.success) {
        const paths = [...new Set(parsed.error.issues.map((i) => i.path.join(".") || "(input)"))]
        problems.push(`file entrypoint: hosts call the tool with { file: { name, resourceUri } }, but the input rejects it at ${paths.join(", ")}`)
      } else {
        const got = (parsed.data as { file?: { name?: unknown; resourceUri?: unknown } } | null)?.file
        if (got?.name !== sample.file.name || got?.resourceUri !== sample.file.resourceUri) {
          problems.push("file entrypoint: the input drops file.name or file.resourceUri (declare file: z.object({ name: z.string(), resourceUri: z.string() }))")
        }
      }
    }
    return problems
  },
  aliases: [{ path: "ui.entrypoints", deprecated: true }],
  emit: {
    "com.openai": {
      toolMeta: (value) => ({
        [OPENAI_UI]: { entrypoints: value.map((e) => (typeof e === "string" ? { type: e } : { type: e.type, extensions: [...e.extensions] })) },
      }),
      // 화면 (resourceUri) 없이 열 수 없는 선언이라 MCP Apps 를 선언한 클라이언트에만 (specs/apps.md §7)
      requires: [UI_EXTENSION],
    },
  },
  checks: (tool) => entrypointChecks(tool),
  mockHost(tool) {
    return entrypointList(tool._meta?.[OPENAI_UI]).flatMap((entry): MockHostAction[] => {
      if (entry.type === "file") {
        const ext = entry.extensions?.[0] ?? ".txt"
        const args = sampleFileInput(ext, `host-resource://mext-test/sample${ext}`)
        return [{ kind: "call", label: `open a ${args.file.name} file (file entrypoint, FileInput; ChatGPT Desktop only)`, arguments: args }]
      }
      const open: MockHostAction = { kind: "call", label: `open the ${entry.type} entrypoint (arguments {})`, arguments: {} }
      // global = deep link 로 열 수 있다: 화면은 hostContext["openai/deepLink"] 로 받는다 (기본 "/")
      if (entry.type !== "global") return [open]
      return [open, { kind: "hostContext", label: "deep link into the global entrypoint", context: { "openai/deepLink": { url: "/" } } }]
    })
  },
})

function entrypointType(entry: OpenAiEntrypoint): string {
  return typeof entry === "string" ? entry : entry.type
}

/** _meta["openai/ui"].entrypoints 의 항목 (형식이 맞는 항목만, 선언 순서). extensions = 문자열 배열일 때 */
function entrypointList(value: unknown): { type: string; extensions?: string[] }[] {
  const list = (value as { entrypoints?: unknown } | null | undefined)?.entrypoints
  if (!Array.isArray(list)) return []
  return list.flatMap((e) => {
    const entry = e as { type?: unknown; extensions?: unknown } | null
    if (typeof entry?.type !== "string") return []
    const extensions = Array.isArray(entry.extensions) && entry.extensions.every((x) => typeof x === "string") ? (entry.extensions as string[]) : undefined
    return [{ type: entry.type, ...(extensions ? { extensions } : {}) }]
  })
}

/**
 * file entrypoint 항목 하나의 점검 (mext test · mext inspect app): extensions 형식 · inputSchema 에 file { name, resourceUri }.
 * entry = tools/list 의 항목 그대로 (mext 서버가 아니어도 같은 규칙)
 */
export function fileEntrypointWarnings(entry: Record<string, unknown>, inputSchema: unknown, where = "entrypoints"): string[] {
  const warnings: string[] = []
  const extensions = entry.extensions
  if (!Array.isArray(extensions) || extensions.length === 0) warnings.push(`${where}: file entrypoint needs a non-empty extensions array`)
  else {
    for (const e of extensions) if (typeof e !== "string" || !FILE_EXTENSION.test(e)) warnings.push(`${where}: file extension ${JSON.stringify(e)} must start with "." (e.g. ".stl")`)
    const lower = extensions.filter((e) => typeof e === "string").map((e) => (e as string).toLowerCase())
    if (new Set(lower).size !== lower.length) warnings.push(`${where}: file extensions have duplicates (case-insensitive)`)
  }
  const schema = inputSchema as { properties?: Record<string, unknown>; required?: unknown } | undefined
  const file = schema?.properties?.file as { properties?: Record<string, unknown> } | undefined
  if (typeof file?.properties?.name !== "object" || typeof file.properties.resourceUri !== "object") {
    warnings.push(`${where}: file entrypoint hosts call the tool with { file: { name, resourceUri } }, but inputSchema has no file.name · file.resourceUri`)
  }
  const required = Array.isArray(schema?.required) ? (schema.required as unknown[]).filter((r) => r !== "file") : []
  if (required.length > 0) warnings.push(`${where}: file entrypoint hosts send only { file }, but inputSchema requires ${required.map(String).join(", ")}`)
  return warnings
}

/** 서버가 준 openai/ui entrypoints 점검 (mext test · specs/apps.md §5.1 권장). mext inspect app 은 draft 키까지 따로 본다 */
function entrypointChecks(tool: { inputSchema?: Record<string, unknown>; annotations?: Record<string, unknown>; _meta?: Record<string, unknown> }): string[] {
  const entries = entrypointList(tool._meta?.[OPENAI_UI])
  if (entries.length === 0) return []
  const warnings: string[] = []
  const ui = tool._meta?.ui as { resourceUri?: unknown; visibility?: unknown } | undefined
  if (ui?.resourceUri === undefined) warnings.push("entrypoints without _meta.ui.resourceUri (there is no view to open)")
  if (entries.some((e) => e.type === "global" || e.type === "thread")) {
    const required = Array.isArray(tool.inputSchema?.required) ? (tool.inputSchema.required as unknown[]) : []
    if (required.length > 0) warnings.push(`entrypoints: hosts call the tool with {}, but inputSchema requires ${required.map(String).join(", ")}`)
  }
  if (tool.annotations?.readOnlyHint !== true) warnings.push("entrypoints: opening the view should not change anything (annotations.readOnlyHint is not true)")
  if (Array.isArray(ui?.visibility) && !ui.visibility.includes("model")) warnings.push('entrypoints: visibility has no "model"; hosts that open entrypoints through the agent cannot open it')
  const raw = (tool._meta?.[OPENAI_UI] as { entrypoints?: Record<string, unknown>[] } | undefined)?.entrypoints ?? []
  for (const entry of raw) if (entry?.type === "file") warnings.push(...fileEntrypointWarnings(entry, tool.inputSchema))
  for (const { type } of entries) if (!["global", "thread", "file"].includes(type)) warnings.push(`entrypoints: unknown type ${JSON.stringify(type)}`)
  return warnings
}

/** ChatGPT 표시 방식 (pip 없음) */
export const OPENAI_DISPLAY_MODES = ["inline", "fullscreen"] as const

/**
 * UI 자원 content item 의 _meta["openai/ui"] 표시 방식 (specs/extensions.md §3.3). 화면 초기화 전에 ChatGPT 가 방식을 고른다
 * (MCP Apps appCapabilities.availableDisplayModes 는 초기화 뒤에만 알 수 있다)
 */
export const openAiDisplayModes = defineFeature({
  id: "com.openai/displayModes",
  scope: "command",
  status: "vendor",
  source: "https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#display-modes",
  declare: z
    .strictObject({
      availableDisplayModes: z
        .array(z.enum(OPENAI_DISPLAY_MODES))
        .min(1, "must not be empty (omit it to support every mode)")
        .refine((v) => new Set(v).size === v.length, "has duplicates")
        .optional(),
      preferredDisplayMode: z.enum(OPENAI_DISPLAY_MODES).optional(),
    })
    .refine((v) => v.availableDisplayModes !== undefined || v.preferredDisplayMode !== undefined, "needs availableDisplayModes or preferredDisplayMode")
    .refine(
      (v) => v.preferredDisplayMode === undefined || v.availableDisplayModes === undefined || v.availableDisplayModes.includes(v.preferredDisplayMode),
      { message: "must be one of availableDisplayModes", path: ["preferredDisplayMode"] },
    ),
  emit: { "com.openai": { resourceMeta: (value) => ({ [OPENAI_UI]: value }) } },
  checks: (_tool, context) => displayModeChecks(context?.resource?._meta),
})

/** UI 자원 content item 의 openai/ui 표시 방식 점검 (mext 서버가 아니어도 같은 규칙) */
function displayModeChecks(meta: unknown): string[] {
  const ui = (meta as Record<string, unknown> | undefined)?.[OPENAI_UI] as { availableDisplayModes?: unknown; preferredDisplayMode?: unknown } | undefined
  if (typeof ui !== "object" || ui === null) return []
  const warnings: string[] = []
  const known = (v: unknown): boolean => (OPENAI_DISPLAY_MODES as readonly unknown[]).includes(v)
  const available = ui.availableDisplayModes
  if (available !== undefined) {
    if (!Array.isArray(available) || available.length === 0) warnings.push("displayModes: availableDisplayModes must be a non-empty array")
    else for (const v of available.filter((x) => !known(x))) warnings.push(`displayModes: ${JSON.stringify(v)} is not a ChatGPT display mode (inline · fullscreen)`)
  }
  const preferred = ui.preferredDisplayMode
  if (preferred !== undefined) {
    if (!known(preferred)) warnings.push(`displayModes: preferredDisplayMode ${JSON.stringify(preferred)} is not a ChatGPT display mode (inline · fullscreen)`)
    else if (Array.isArray(available) && !available.includes(preferred)) warnings.push(`displayModes: preferredDisplayMode ${JSON.stringify(preferred)} is not in availableDisplayModes`)
  }
  return warnings
}

/**
 * ChatGPT plugin 상세 화면의 설정 (specs/extensions.md §3.3). 선언 = 원문 SettingsReadResult 의 schema · values (기본값) · layout.
 * 출력 = capability. 두 도구 · 저장 = mext 서버 (settings.ts, mcp/server.ts)
 */
export const openAiSettings = defineFeature({
  id: "com.openai/settings",
  scope: "server",
  status: "vendor",
  source: "https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#structured-settings",
  declare: settingsDeclarationSchema,
  emit: { "com.openai": { capability: (value) => ({ [SETTINGS_CAPABILITY]: settingsCapability(value) }) } },
  // 도구 모양 (read · update). tools/list 에 없는 도구 = mext test 단계 2 가 목록 전체로 본다
  checks: (tool, context) =>
    settingsServerFindings(context?.server, [tool])
      .warn.filter((w) => w.tool === tool.name)
      .map((w) => w.message),
  mockHost(tool, context) {
    const advertised = advertisedSettings(context?.server)
    if (advertised?.readTool !== tool.name || typeof advertised.updateTool !== "string") return []
    return [{ kind: "settings", label: "settings round trip (read {} · update { set } · read · restore)", readTool: tool.name, updateTool: advertised.updateTool }]
  },
})

/**
 * Claude plugin.json 의 Claude 전용 키 (specs/extensions.md §3.3 com.anthropic). 키 하나 = 기능 하나, 이름 = Claude 문서 키 그대로.
 * 출력 = .claude-plugin/plugin.json 최상위 같은 키 (claude target)
 */
const CLAUDE_DOCS = "https://code.claude.com/docs/en/plugins-reference"

function claudeManifestKey<V>(key: string, declare: z.ZodType<V>, anchor: string): Feature<V> {
  return defineFeature({
    id: `com.anthropic/${key}`,
    scope: "plugin",
    status: "vendor",
    source: `${CLAUDE_DOCS}#${anchor}`,
    declare,
    emit: { "com.anthropic": { plugin: (value) => ({ manifest: { [key]: value } }) } },
  })
}

export const claudeDisplayName = claudeManifestKey("displayName", text, "displayname")
/**
 * 디렉터리 권장 위치 (specs/extensions.md §3.3 com.anthropic/icon): 원본 경로와 상관없이 .claude-plugin/icon.png
 * (.jpg · .jpeg = icon.jpg, 그 밖 = icon.<확장자 소문자>). 원본 경로에는 남기지 않는다
 */
export function claudeIconPath(source: string): string {
  const ext = /\.([^./]+)$/.exec(source)?.[1]?.toLowerCase()
  const name = ext === "jpg" || ext === "jpeg" ? "icon.jpg" : ext === undefined ? "icon.png" : `icon.${ext}`
  return `./.claude-plugin/${name}`
}

export const claudeIcon = defineFeature({
  id: "com.anthropic/icon",
  scope: "plugin",
  status: "vendor",
  source: `${CLAUDE_DOCS}#directory-listing-fields`,
  declare: relativePath,
  emit: { "com.anthropic": { plugin: (value) => ({ manifest: { icon: claudeIconPath(value) }, files: { [claudeIconPath(value)]: { copy: value } } }) } },
})
export const claudeDocumentationUrl = claudeManifestKey("documentationUrl", httpsUrl, "directory-listing-fields")
export const claudeSupportUrl = claudeManifestKey("supportUrl", httpsUrl, "directory-listing-fields")
export const claudePrivacyPolicyUrl = claudeManifestKey("privacyPolicyUrl", httpsUrl, "directory-listing-fields")
export const claudeTermsOfServiceUrl = claudeManifestKey("termsOfServiceUrl", httpsUrl, "directory-listing-fields")

/** JSON 값이 아닌 곳 (경로 + 이유). 통과 = undefined (specs/extensions.md §3.5 값) */
export function jsonValueProblem(value: unknown, at = "", seen: Set<object> = new Set()): string | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") return undefined
  if (typeof value === "number") return Number.isFinite(value) ? undefined : `${at || "value"}: not a JSON value (${value})`
  if (typeof value !== "object") return `${at || "value"}: not a JSON value (${typeof value})`
  if (seen.has(value)) return `${at || "value"}: not a JSON value (circular reference)`
  const proto = Object.getPrototypeOf(value) as unknown
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) return `${at || "value"}: not a JSON value (${(value as object).constructor?.name ?? "object"})`
  seen.add(value)
  const entries: Array<[string, unknown]> = Array.isArray(value) ? value.map((v, i) => [`[${i}]`, v]) : Object.entries(value).map(([k, v]) => [`.${k}`, v])
  for (const [key, v] of entries) {
    const problem = jsonValueProblem(v, `${at}${key}`, seen)
    if (problem !== undefined) return problem
  }
  seen.delete(value)
  return undefined
}

/** 통로 값 { <키>: <JSON 값> } (specs/extensions.md §3.5). 값은 바꾸지 않는다 */
const passthrough = z.record(z.string(), z.unknown()).superRefine((value, ctx) => {
  for (const [key, v] of Object.entries(value)) {
    if (key === "") ctx.addIssue({ code: "custom", message: "keys must be non-empty strings", path: [key] })
    const problem = jsonValueProblem(v, key)
    if (problem !== undefined) ctx.addIssue({ code: "custom", message: problem, path: [key] })
  }
})

/** 통로 기능: 검사 없이 내보낼 키. emit = 없음 (target 이 정식 키 뒤에 병합한다) */
function passthroughFeature(ns: "com.anthropic" | "com.openai", key: "manifestExtra" | "interfaceExtra"): Feature<Record<string, unknown>> {
  return defineFeature({
    id: `${ns}/${key}`,
    scope: "plugin",
    status: "vendor",
    source: "https://github.com/obov/mext/blob/main/specs/extensions.md#35-문서화-전-키-통로-manifestextra--interfaceextra",
    declare: passthrough,
    emit: { [ns]: { plugin: () => ({}) } },
  })
}

export const claudeManifestExtra = passthroughFeature("com.anthropic", "manifestExtra")
export const openAiManifestExtra = passthroughFeature("com.openai", "manifestExtra")
export const openAiInterfaceExtra = passthroughFeature("com.openai", "interfaceExtra")

/**
 * Anthropic 이 Verified 로 표시한 조직 (specs/extensions.md §3.3 · §5.2 제한 파일). 묶음에 쓰는 것 없음:
 * true = claude target 의 제한 파일 경고를 끈다
 */
export const claudeVerifiedOrganization = defineFeature({
  id: "com.anthropic/verifiedOrganization",
  scope: "plugin",
  status: "vendor",
  source: "https://claude.ai/directory/manage",
  declare: z.boolean(),
  emit: { "com.anthropic": { plugin: () => ({}) } },
})

/** marketplace 파일 (plugin 루트 = marketplace 루트) */
export const CLAUDE_MARKETPLACE_FILE = ".claude-plugin/marketplace.json"

/** marketplace-reference "Reserved names" 중 고정 이름 (사칭 판정은 claude plugin validate 몫) */
const CLAUDE_RESERVED_MARKETPLACES = [
  "claude-code-marketplace",
  "claude-code-plugins",
  "claude-plugins-official",
  "anthropic-marketplace",
  "anthropic-plugins",
  "agent-skills",
  "anthropic-agent-skills",
  "life-sciences",
  "knowledge-work-plugins",
  "claude-for-legal",
  "claude-for-financial-services",
  "financial-services-plugins",
  "first-party-plugins",
  "claude-tag-plugins",
  "claude-community",
  "claude-plugins-community",
  "healthcare",
  "anthropic-plugin-directory",
  "claude-plugin-directory",
  "inline",
  "builtin",
  "skills-dir",
  "synced",
  "claude-plugin-test",
]

/** marketplace name 문제 (marketplace-reference "Top-level fields" · "Reserved names"). 없음 = undefined */
export function claudeMarketplaceNameProblem(name: string): string | undefined {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes("..") || name.length > 128) {
    return 'must be letters, digits, ".", "_" and "-", starting with a letter or digit (no "..", at most 128)'
  }
  if (CLAUDE_RESERVED_MARKETPLACES.includes(name.toLowerCase()) || name.toLowerCase().startsWith("claudeai-")) return `"${name}" is a reserved marketplace name`
  return undefined
}

const claudeOwner = z.strictObject({ name: text, email: text.optional(), url: text.optional() })

/**
 * .claude-plugin/marketplace.json (specs/extensions.md §3.3): 묶음 폴더 = marketplace 루트, 항목 1개 (source "./").
 * owner 기본 = plugin.author · description 기본 = plugin.description. owner 없음 = target 검사 (INVALID_PLUGIN)
 */
export const claudeMarketplace = defineFeature({
  id: "com.anthropic/marketplace",
  scope: "plugin",
  status: "vendor",
  source: "https://code.claude.com/docs/en/plugins/marketplace-reference",
  declare: z.strictObject({
    name: z.string().superRefine((v, ctx) => {
      const problem = claudeMarketplaceNameProblem(v)
      if (problem !== undefined) ctx.addIssue({ code: "custom", message: problem })
    }),
    owner: claudeOwner.optional(),
    description: text.optional(),
  }),
  emit: {
    "com.anthropic": {
      plugin: (value, { plugin }) => {
        const author = plugin.author?.name !== undefined ? plugin.author : undefined
        const owner = value.owner ?? (author !== undefined ? Object.fromEntries((["name", "email", "url"] as const).flatMap((k) => (author[k] !== undefined ? [[k, author[k]]] : []))) : undefined)
        const description = value.description ?? plugin.description
        const marketplace = {
          name: value.name,
          ...(owner !== undefined ? { owner } : {}),
          ...(description !== undefined ? { description } : {}),
          plugins: [{ name: plugin.name, source: "./" }],
        }
        return { files: { [`./${CLAUDE_MARKETPLACE_FILE}`]: `${JSON.stringify(marketplace, null, 2)}\n` } }
      },
    },
  },
})

/** 내장 기능. id 순 */
export const BUILTIN_FEATURES: readonly Feature[] = [
  claudeDisplayName,
  claudeDocumentationUrl,
  claudeIcon,
  claudeMarketplace,
  claudePrivacyPolicyUrl,
  claudeSupportUrl,
  claudeTermsOfServiceUrl,
  claudeVerifiedOrganization,
  claudeManifestExtra,
  openAiManifestExtra,
  openAiInterfaceExtra,
  openAiApps,
  openAiDisplayModes,
  openAiEntrypoints,
  openAiInterface,
  openAiOnboardingSkill,
  openAiSettings,
] as readonly Feature[]

/** 카탈로그 = 내장 + 프로젝트 features (id → 기능, id 순). 중복 id = TypeError */
export function featureCatalog(extra: readonly Feature[] = []): ReadonlyMap<string, Feature> {
  const out = new Map<string, Feature>()
  for (const feature of [...BUILTIN_FEATURES, ...extra]) {
    if (!isFeature(feature)) throw new TypeError("features must be defineFeature results")
    if (out.has(feature.id)) {
      throw new TypeError(`feature ${feature.id} is defined twice${BUILTIN_FEATURES.includes(out.get(feature.id)!) ? " (built in)" : ""}`)
    }
    out.set(feature.id, feature)
  }
  return new Map([...out].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}
