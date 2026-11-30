import * as z from "zod"
import { defineFeature, isFeature, type Feature } from "./features.ts"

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
  emit: { "com.openai": {} },
})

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
  emit: { "com.openai": {} },
})

/** 내장 기능. id 순 */
export const BUILTIN_FEATURES: readonly Feature[] = [openAiApps, openAiInterface] as readonly Feature[]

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
