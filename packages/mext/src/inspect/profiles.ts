import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { isSegment } from "../ids.ts"

/**
 * 호출자 프로필 (specs/inspector.md §2): 토큰 · 헤더 묶음에 이름을 붙인 것.
 * 파일에는 환경변수 이름만 적는다 (토큰 평문 금지). 값은 호출할 때마다 환경변수에서 읽고 저장 · 출력하지 않는다
 */

/** <프로젝트>/inspect */
export const INSPECT_DIR = "inspect"
export const PROFILES_FILE = "profiles.json"
/** 프로필 파일이 없을 때의 내장 프로필 이름 · 토큰 환경변수 */
export const DEFAULT_PROFILE = "default"
export const DEFAULT_TOKEN_ENV = "MEXT_TOKEN"
/** 가린 값의 표시 */
export const REDACTED = "[redacted]"

/** 환경변수 참조 */
export interface EnvRef {
  env: string
}

export interface Profile {
  name: string
  description?: string
  token?: EnvRef
  /** 이름 → 문자열 (비밀 아님) 또는 환경변수 참조 */
  headers: Record<string, string | EnvRef>
  clientInfo?: { name: string; version: string }
}

export interface ProfileSet {
  /** 읽은 파일 (절대 경로). 없음 = 내장 프로필 */
  file: string | undefined
  /** 프로필을 지정하지 않은 호출이 쓰는 이름 */
  default: string
  /** 파일에 적힌 순서 */
  profiles: Profile[]
}

/** 프로필 파일 형식 오류. issues = "<경로>: <문제>" */
export class ProfileFileError extends Error {
  readonly file: string
  readonly issues: readonly string[]
  constructor(file: string, issues: readonly string[]) {
    super(`${file}: invalid profiles file\n${issues.map((i) => `  ${i}`).join("\n")}`)
    this.name = "ProfileFileError"
    this.file = file
    this.issues = issues
  }
}

/** 환경변수가 없어 그 프로필로 호출할 수 없다. 호출을 보내지 않는다 */
export class ProfileUnavailableError extends Error {
  readonly code = "PROFILE_UNAVAILABLE"
  readonly profile: string
  /** 없는 환경변수 이름 */
  readonly missing: readonly string[]
  constructor(profile: string, missing: readonly string[]) {
    super(`Profile "${profile}" needs environment variable${missing.length === 1 ? "" : "s"} ${missing.join(", ")} (not set).`)
    this.name = "ProfileUnavailableError"
    this.profile = profile
    this.missing = missing
  }
}

/** 문자열 값을 허용하지 않는 헤더 (비밀): 환경변수 참조만 */
const SECRET_HEADERS = new Set(["authorization", "cookie", "proxy-authorization"])
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/

/** <cwd>/inspect/profiles.json 또는 지정한 경로 */
export function profilesPath(cwd: string, override?: string): string {
  return override === undefined ? join(resolve(cwd), INSPECT_DIR, PROFILES_FILE) : resolve(cwd, override)
}

/**
 * 프로필 파일 읽기. 파일 없음 = 내장 프로필 default (MEXT_TOKEN 이 있으면 그 토큰. override 로 지정한 파일이 없으면 오류).
 * 형식 오류 = ProfileFileError (문제를 모두 모아 한 번에)
 */
export function loadProfiles(cwd: string, options: { file?: string; env?: Record<string, string | undefined> } = {}): ProfileSet {
  const file = profilesPath(cwd, options.file)
  if (!existsSync(file)) {
    if (options.file !== undefined) throw new ProfileFileError(file, ["file not found"])
    const env = options.env ?? process.env
    const hasToken = env[DEFAULT_TOKEN_ENV] !== undefined && env[DEFAULT_TOKEN_ENV] !== ""
    return {
      file: undefined,
      default: DEFAULT_PROFILE,
      profiles: [
        {
          name: DEFAULT_PROFILE,
          description: hasToken ? `Token from ${DEFAULT_TOKEN_ENV}` : `No token (set ${DEFAULT_TOKEN_ENV}, or add ${INSPECT_DIR}/${PROFILES_FILE})`,
          ...(hasToken ? { token: { env: DEFAULT_TOKEN_ENV } } : {}),
          headers: {},
        },
      ],
    }
  }
  let value: unknown
  try {
    value = JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    throw new ProfileFileError(file, [`not valid JSON (${error instanceof Error ? error.message : String(error)})`])
  }
  return parseProfiles(value, file)
}

/** 프로필 파일 내용 검증 */
export function parseProfiles(value: unknown, file: string): ProfileSet {
  const issues: string[] = []
  if (!isObject(value)) throw new ProfileFileError(file, ['must be an object ({ "profiles": { … } })'])
  for (const key of Object.keys(value)) if (key !== "profiles" && key !== "default") issues.push(`${key}: unknown key`)
  const profiles: Profile[] = []
  if (!isObject(value.profiles) || Object.keys(value.profiles).length === 0) {
    issues.push("profiles: must be an object with at least one profile")
  } else {
    for (const [name, raw] of Object.entries(value.profiles)) {
      const profile = parseProfile(name, raw, issues)
      if (profile) profiles.push(profile)
    }
  }
  let fallback = profiles[0]?.name ?? DEFAULT_PROFILE
  if (value.default !== undefined) {
    if (typeof value.default !== "string" || !profiles.some((p) => p.name === value.default)) {
      issues.push(`default: must be one of the profile names (${profiles.map((p) => p.name).join(", ")})`)
    } else fallback = value.default
  }
  if (issues.length > 0) throw new ProfileFileError(file, issues)
  return { file, default: fallback, profiles }
}

function parseProfile(name: string, raw: unknown, issues: string[]): Profile | undefined {
  const at = `profiles.${name}`
  const before = issues.length
  if (!isSegment(name)) issues.push(`${at}: profile name must be kebab-case`)
  if (!isObject(raw)) {
    issues.push(`${at}: must be an object`)
    return undefined
  }
  for (const key of Object.keys(raw)) {
    if (!["description", "token", "headers", "clientInfo"].includes(key)) issues.push(`${at}.${key}: unknown key`)
  }
  const profile: Profile = { name, headers: {} }
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string") issues.push(`${at}.description: must be a string`)
    else profile.description = raw.description
  }
  if (raw.token !== undefined) {
    const ref = envRef(raw.token)
    if (ref) profile.token = ref
    else if (typeof raw.token === "string") {
      issues.push(`${at}.token: must be { "env": "<variable name>" }. Do not write token values in this file`)
    } else issues.push(`${at}.token: must be { "env": "<variable name>" }`)
  }
  if (raw.headers !== undefined) {
    if (!isObject(raw.headers)) issues.push(`${at}.headers: must be an object`)
    else {
      for (const [header, v] of Object.entries(raw.headers)) {
        const where = `${at}.headers.${header}`
        if (!HEADER_NAME.test(header)) issues.push(`${where}: not a valid header name`)
        const ref = envRef(v)
        if (ref) profile.headers[header] = ref
        else if (typeof v !== "string") issues.push(`${where}: must be a string or { "env": "<variable name>" }`)
        else if (SECRET_HEADERS.has(header.toLowerCase())) {
          issues.push(`${where}: must be { "env": "<variable name>" }. Do not write secret header values in this file`)
        } else profile.headers[header] = v
      }
    }
  }
  if (raw.clientInfo !== undefined) {
    const c = raw.clientInfo
    if (!isObject(c) || typeof c.name !== "string" || c.name === "" || (c.version !== undefined && typeof c.version !== "string")) {
      issues.push(`${at}.clientInfo: must be { "name": string, "version"?: string }`)
    } else profile.clientInfo = { name: c.name, version: typeof c.version === "string" ? c.version : "0.0.0" }
  }
  return issues.length > before ? undefined : profile
}

function envRef(value: unknown): EnvRef | undefined {
  if (!isObject(value)) return undefined
  const keys = Object.keys(value)
  return keys.length === 1 && typeof value.env === "string" && ENV_NAME.test(value.env) ? { env: value.env } : undefined
}

export function findProfile(set: ProfileSet, name: string | undefined): Profile | undefined {
  return set.profiles.find((p) => p.name === (name ?? set.default))
}

/** 호출 직전에 읽은 값. secrets = 가려야 하는 값 (환경변수에서 읽은 것 전부) */
export interface ResolvedProfile {
  token: string | undefined
  headers: Record<string, string>
  secrets: string[]
}

/** 환경변수에서 값 읽기. 없는 변수 = ProfileUnavailableError */
export function resolveProfile(profile: Profile, env: Record<string, string | undefined> = process.env): ResolvedProfile {
  const missing: string[] = []
  const secrets: string[] = []
  const read = (ref: EnvRef): string => {
    const value = env[ref.env]
    if (value === undefined || value === "") {
      if (!missing.includes(ref.env)) missing.push(ref.env)
      return ""
    }
    secrets.push(value)
    return value
  }
  const token = profile.token ? read(profile.token) : undefined
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(profile.headers)) headers[name] = typeof value === "string" ? value : read(value)
  if (missing.length > 0) throw new ProfileUnavailableError(profile.name, missing)
  return { token, headers, secrets }
}

/** 표시용 프로필 (값 없음): 토큰 환경변수 이름 · 설정 여부 · 헤더 (비밀 = 환경변수 이름) */
export interface ProfileView {
  name: string
  description?: string
  default: boolean
  token?: { env: string; set: boolean }
  headers: { name: string; value?: string; env?: string; set?: boolean }[]
  clientInfo?: { name: string; version: string }
  /** 필요한 환경변수가 모두 있다 */
  available: boolean
}

export function describeProfiles(set: ProfileSet, env: Record<string, string | undefined> = process.env): ProfileView[] {
  const isSet = (name: string): boolean => env[name] !== undefined && env[name] !== ""
  return set.profiles.map((p) => {
    const headers = Object.entries(p.headers).map(([name, value]) =>
      typeof value === "string" ? { name, value } : { name, env: value.env, set: isSet(value.env) },
    )
    const view: ProfileView = {
      name: p.name,
      default: p.name === set.default,
      headers,
      available: (p.token === undefined || isSet(p.token.env)) && headers.every((h) => h.set !== false),
    }
    if (p.description !== undefined) view.description = p.description
    if (p.token) view.token = { env: p.token.env, set: isSet(p.token.env) }
    if (p.clientInfo) view.clientInfo = p.clientInfo
    return view
  })
}

/** 문자열 안의 비밀 값을 [redacted] 로 (긴 값부터: 한 값이 다른 값의 일부일 때 긴 쪽이 남지 않게) */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret !== "") out = out.split(secret).join(REDACTED)
  }
  return out
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
