import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { MextConfig } from "../config.ts"
import { serverMeta, type ManifestRelease, type MetaOptions } from "./meta.ts"

/**
 * 루트 메타의 배포 식별 값 (specs/http.md §9). mext build (manifest.release) · mext dev · mext serve 가 시작 시 1회.
 * git · 파일을 읽으므로 런타임 무관 경로 (handler.js · mext start) 는 import 하지 않는다
 */

type Env = Record<string, string | undefined>

/** MEXT_RELEASE_ID > git rev-parse --short=12 HEAD (+ "-dirty") > 없음 */
export function releaseIdOf(cwd: string, env: Env): string | undefined {
  const fromEnv = env.MEXT_RELEASE_ID
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv
  try {
    const git = (args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
    const head = git(["rev-parse", "--short=12", "HEAD"])
    if (head === "") return undefined
    return git(["status", "--porcelain", "--untracked-files=no"]) === "" ? head : `${head}-dirty`
  } catch {
    // git 없음 · 저장소 아님 · 커밋 없음
    return undefined
  }
}

/** SOURCE_DATE_EPOCH (초) 가 있으면 그 시각, 없으면 now (ISO, 초 단위) */
export function builtAtOf(env: Env, now: Date = new Date()): string {
  const epoch = env.SOURCE_DATE_EPOCH
  const seconds = epoch !== undefined && /^\d+$/.test(epoch) ? Number(epoch) : undefined
  return isoSeconds(seconds !== undefined ? new Date(seconds * 1000) : now)
}

/** 도입 프로젝트 package.json 의 name · version */
export function appPackage(cwd: string): { name?: string; version?: string } {
  const file = join(cwd, "package.json")
  if (!existsSync(file)) return {}
  try {
    const pkg = JSON.parse(readFileSync(file, "utf8")) as { name?: unknown; version?: unknown }
    return {
      ...(typeof pkg.name === "string" && pkg.name !== "" ? { name: pkg.name } : {}),
      ...(typeof pkg.version === "string" && pkg.version !== "" ? { version: pkg.version } : {}),
    }
  } catch {
    return {}
  }
}

/** mext build 의 manifest.release */
export function buildRelease(cwd: string, env: Env): ManifestRelease {
  const id = releaseIdOf(cwd, env)
  return { ...(id !== undefined ? { id } : {}), builtAt: builtAtOf(env), ...appPackage(cwd) }
}

/** mext dev · serve: config.meta 가 켜져 있으면 소스 기준 메타 (시작 시각 · git) */
export function sourceMeta(cwd: string, config: Pick<MextConfig, "meta" | "mcp">, env: Env, dev: boolean): MetaOptions | undefined {
  if (config.meta !== "public" && config.meta !== "auth") return undefined
  const id = releaseIdOf(cwd, env)
  const release: ManifestRelease = { ...(id !== undefined ? { id } : {}), builtAt: isoSeconds(new Date()), ...appPackage(cwd) }
  return { access: config.meta, info: serverMeta(release, config.mcp?.name, env, dev) }
}

function isoSeconds(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`
}
