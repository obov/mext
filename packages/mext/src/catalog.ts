import * as z from "zod"
import { defineFeature, isFeature, type Feature } from "./features.ts"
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

export const openAiInterface = defineFeature({
  id: "com.openai/interface",
  scope: "plugin",
  status: "vendor",
  source: "https://developers.openai.com/plugins/build/plugins#add-openai-specific-metadata",
  declare: z.strictObject({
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
  }),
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
      plugin: (value) => ({
        manifest: { apps: `./${OPENAI_APP_FILE}` },
        files: { [`./${OPENAI_APP_FILE}`]: `${JSON.stringify({ apps: value }, null, 2)}\n` },
        // 문서 차이 (specs/extensions.md §3.3): 검사기 = asdk_app_ · connector_ · templated_apps_, 로컬 시험 안내 = plugin_asdk_app…
        warnings: Object.entries(value)
          .filter(([, app]) => app.id.startsWith("plugin_"))
          .map(([alias]) => `apps.${alias}.id starts with "plugin_" (the submission validator expects asdk_app_ · connector_ · templated_apps_; check in ChatGPT)`),
      }),
    },
  },
})

/** OpenAI MCP extensions 의 도구 _meta 키 (entrypoints) */
const OPENAI_UI = "openai/ui"

/**
 * 사용자가 호스트 UI (사이드바 global · 대화 탭 thread) 에서 직접 여는 화면 (specs/apps.md §5.1). status proposed:
 * MCP Apps PR #847 (Draft) 이 사양에 들어가면 emit 에 "mcp" (_meta.ui.entrypoints) 를 더하고 ui.entrypoints 를 정식 별칭으로 (specs/extensions.md §3.4)
 */
export const openAiEntrypoints = defineFeature({
  id: "com.openai/entrypoints",
  scope: "command",
  status: "proposed",
  source: "https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#mcp-app-entrypoints",
  declare: z
    .array(z.enum(UI_ENTRYPOINTS))
    .min(1, `must be a non-empty array of ${UI_ENTRYPOINTS.map((e) => `"${e}"`).join(" · ")}`)
    .refine((v) => new Set(v).size === v.length, "has duplicates"),
  validate(_value, { command, ui }) {
    if (ui?.entry === undefined) return ["needs ui.entry (there is no view to open)"]
    // 호스트는 입력 {} 로 부른다 (두 문서 모두 서버가 {} 를 받아야 한다)
    const parsed = command.input.safeParse({})
    if (parsed.success) return []
    const required = parsed.error.issues.map((i) => i.path.join(".")).filter(Boolean)
    return [`hosts open the view with input {}, but the input requires ${required.length > 0 ? required.join(", ") : "a value"} (make it optional or give it a default)`]
  },
  aliases: [{ path: "ui.entrypoints", deprecated: true }],
  emit: {
    "com.openai": {
      toolMeta: (value) => ({ [OPENAI_UI]: { entrypoints: value.map((type) => ({ type })) } }),
      // 화면 (resourceUri) 없이 열 수 없는 선언이라 MCP Apps 를 선언한 클라이언트에만 (specs/apps.md §7)
      requires: [UI_EXTENSION],
    },
  },
  checks: (tool) => entrypointChecks(tool),
  mockHost(tool) {
    const types = entrypointTypes(tool._meta?.[OPENAI_UI])
    return types.map((type) => ({ kind: "call" as const, label: `open the ${type} entrypoint (arguments {})`, arguments: {} }))
  },
})

/** _meta["openai/ui"].entrypoints 의 type (형식이 맞는 항목만, 선언 순서) */
function entrypointTypes(value: unknown): string[] {
  const list = (value as { entrypoints?: unknown } | null | undefined)?.entrypoints
  if (!Array.isArray(list)) return []
  return list.flatMap((e) => (typeof (e as { type?: unknown } | null)?.type === "string" ? [(e as { type: string }).type] : []))
}

/** 서버가 준 openai/ui entrypoints 점검 (mext test · specs/apps.md §5.1 권장). mext inspect app 은 draft 키까지 따로 본다 */
function entrypointChecks(tool: { inputSchema?: Record<string, unknown>; annotations?: Record<string, unknown>; _meta?: Record<string, unknown> }): string[] {
  const types = entrypointTypes(tool._meta?.[OPENAI_UI])
  if (types.length === 0) return []
  const warnings: string[] = []
  const ui = tool._meta?.ui as { resourceUri?: unknown; visibility?: unknown } | undefined
  if (ui?.resourceUri === undefined) warnings.push("entrypoints without _meta.ui.resourceUri (there is no view to open)")
  const required = Array.isArray(tool.inputSchema?.required) ? (tool.inputSchema.required as unknown[]) : []
  if (required.length > 0) warnings.push(`entrypoints: hosts call the tool with {}, but inputSchema requires ${required.map(String).join(", ")}`)
  if (tool.annotations?.readOnlyHint !== true) warnings.push("entrypoints: opening the view should not change anything (annotations.readOnlyHint is not true)")
  if (Array.isArray(ui?.visibility) && !ui.visibility.includes("model")) warnings.push('entrypoints: visibility has no "model"; hosts that open entrypoints through the agent cannot open it')
  for (const type of types) if (!["global", "thread", "file"].includes(type)) warnings.push(`entrypoints: unknown type ${JSON.stringify(type)}`)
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

/** 내장 기능. id 순 */
export const BUILTIN_FEATURES: readonly Feature[] = [openAiApps, openAiDisplayModes, openAiEntrypoints, openAiInterface] as readonly Feature[]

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
