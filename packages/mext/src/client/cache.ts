import { createHash, randomBytes } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { MextError, type MextErrorCode } from "../errors.ts"
import type { Help } from "../mcp/help.ts"
import { isRecord, RemoteTransportError, type RemoteTool } from "../remote/client.ts"
import { canonicalServerUrl, envPrefix } from "../remote/credentials.ts"
import { manifestHelp, type ClientManifest } from "./manifest.ts"

/**
 * 원격 스키마 캐시 · drift 감지 (§5 스키마 drift). 고객 CLI · mext run --url 공용 (번들 포함, Node 내장만 import).
 *
 * D4. 파일 = <cache dir>/<sha256(정규화 서버 URL) 앞 16 hex>.json, 쓰기 = 같은 폴더 임시 파일 → rename (원자적).
 * cache dir = <BIN>_CACHE_DIR → $XDG_CACHE_HOME/<bin> → $HOME/.cache/<bin>. 셋 다 없음 = 캐시 없음.
 * 내용 = SchemaCacheEntry. url · client (bin · version · mext 버전) 가 다르면 무효, 수명 = tools/list ttlMs.
 *
 * 이번 실행의 help 출처 (mode):
 *   cache     유효 캐시 (수명 안 · stale 아님). help = 캐시 → (해시 = 내장 manifest 면) 내장 manifest → 서버 (캐시에 추가)
 *   embedded  번들 형태 · 유효 캐시 없음 · 서버가 내장 manifest 와 다르다는 기록 없음. help = 내장 manifest
 *   server    그 외 (범용 · stale · 서버가 내장 manifest 와 다름). help = 서버 (tools/list + help), 캐시 새로 씀
 * tools/call 결과 _meta 의 manifestHash ≠ 이번 help 의 해시 = stale 표시 (이번 결과는 그대로, 다음 실행이 server).
 * 로컬 파싱 실패 = refetch() 로 server 전환 후 1회 재시도 (runner). 오프라인 = 남은 캐시 · 내장 manifest 로 help 만
 */

export const SCHEMA_CACHE_FORMAT = 1

/** 캐시 무효화 단위. 하나라도 다르면 캐시 무시 */
export interface CacheClient {
  /** 실행 파일 이름 (clientInfo.name) */
  bin: string
  /** clientInfo.version (고객 CLI = cli.version, mext = mext 버전) */
  version: string
  /** 클라이언트 런타임의 @obov/mext 버전 (help 해석 코드) */
  mext: string
}

/** help 결과 또는 UNKNOWN_COMMAND (경로 해석이 가장 긴 접두부터 시도하므로 없는 대상도 기록) */
export type CachedHelp = { help: Help } | { error: Record<string, unknown> & { code: string; message: string } }

export interface SchemaCacheEntry {
  format: typeof SCHEMA_CACHE_FORMAT
  /** 정규화 서버 URL (파일 이름 해시 충돌 확인) */
  url: string
  client: CacheClient
  /** help · tools 가 속한 서버 manifestHash. 없음 = 서버가 보내지 않음 */
  manifestHash?: string
  /** tools/list 받은 시각 (epoch ms) */
  fetchedAt: number
  /** tools/list ttlMs. 0 = 매 실행 재조회 (오프라인 help 용으로만 남김) */
  ttlMs: number
  /** 서버 manifestHash 가 help 와 다름을 관찰. 다음 실행에서 서버 help 재조회 */
  stale?: true
  /** tools/list 결과 */
  tools: RemoteTool[]
  /** server/discover _meta["dev.mext/tools"] (범용 형태). 없음 = dispatcher (execute · split) */
  exposure?: string
  /** help 대상 ("" = 루트) → 결과 */
  help: Record<string, CachedHelp>
}

/** <BIN>_CACHE_DIR → $XDG_CACHE_HOME/<bin> → $HOME/.cache/<bin> (USERPROFILE). 없으면 undefined (캐시 없음) */
export function schemaCacheDir(bin: string, env: Record<string, string | undefined>): string | undefined {
  const forced = env[`${envPrefix(bin)}_CACHE_DIR`]
  if (forced) return forced
  if (env.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, bin)
  const home = env.HOME || env.USERPROFILE
  return home ? join(home, ".cache", bin) : undefined
}

/** <dir>/<sha256(canonicalServerUrl(url)) 앞 16 hex>.json */
export function schemaCacheFile(dir: string, url: string): string {
  return join(dir, `${createHash("sha256").update(canonicalServerUrl(url)).digest("hex").slice(0, 16)}.json`)
}

/** 읽기 + 형식 · url · client 확인. 없음 · 깨짐 · 불일치 = undefined */
export async function readSchemaCache(file: string, url: string, client: CacheClient): Promise<SchemaCacheEntry | undefined> {
  let value: unknown
  try {
    value = JSON.parse(await readFile(file, "utf8"))
  } catch {
    return undefined
  }
  if (!isRecord(value) || value.format !== SCHEMA_CACHE_FORMAT || value.url !== canonicalServerUrl(url)) return undefined
  const c = value.client
  if (!isRecord(c) || c.bin !== client.bin || c.version !== client.version || c.mext !== client.mext) return undefined
  if (typeof value.fetchedAt !== "number" || typeof value.ttlMs !== "number") return undefined
  if (!Array.isArray(value.tools) || !isRecord(value.help)) return undefined
  if (value.manifestHash !== undefined && typeof value.manifestHash !== "string") return undefined
  if (value.exposure !== undefined && typeof value.exposure !== "string") return undefined
  return value as unknown as SchemaCacheEntry
}

/** 원자적 쓰기 (임시 파일 → rename). 실패는 호출자가 무시 (캐시는 최선) */
export async function writeSchemaCache(file: string, entry: SchemaCacheEntry): Promise<void> {
  const dir = join(file, "..")
  await mkdir(dir, { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  try {
    await writeFile(tmp, `${JSON.stringify(entry)}\n`)
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

export function isFresh(entry: SchemaCacheEntry, now: number): boolean {
  return entry.stale !== true && entry.ttlMs > 0 && now >= entry.fetchedAt && now < entry.fetchedAt + entry.ttlMs
}

/* 실행 하나의 스키마 상태 */

export type SchemaMode = "cache" | "embedded" | "server"

/** 서버 도구 목록 + 노출 방식 (command = 명령어별 도구, 없음 = dispatcher) */
export interface ToolListing {
  tools: RemoteTool[]
  exposure?: string
}

export interface FetchedHelp {
  value: CachedHelp
  /** 응답 _meta["dev.mext/manifestHash"] */
  hash: string | undefined
}

export interface SchemaOptions {
  /** 캐시 파일. undefined = 캐시 없음 (읽기 · 쓰기 안 함) */
  file: string | undefined
  url: string
  client: CacheClient
  /** 번들 형태의 내장 manifest + 빌드 시 manifestHash */
  embedded?: { manifest: ClientManifest; hash: string }
  /** 서버 help (tools/call help · command 노출 = tools/list). UNKNOWN_COMMAND 는 value.error, 그 외 오류 = throw */
  fetchHelp(target: string, listing: () => Promise<ToolListing>): Promise<FetchedHelp>
  /** 서버 tools/list (범용 형태 = + server/discover 의 노출 방식) */
  fetchTools(): Promise<{ tools: RemoteTool[]; ttlMs?: number; exposure?: string }>
  /** 오프라인 help 안내 (stderr) */
  warn(message: string): void
  now?: () => number
}

export interface Schema {
  readonly mode: SchemaMode
  /** HelpSource: 대상 → help. 없는 대상 = MextError UNKNOWN_COMMAND */
  help(target: string): Promise<Help>
  /** 로컬 (cache · embedded) 파싱 실패 후 서버 help 로 전환. 이미 server = false (재시도 안 함) */
  refetch(): boolean
  /** 도구 목록 (유효 캐시 = 네트워크 없음) */
  tools(): Promise<RemoteTool[]>
  /** fetchTools 의 노출 방식 (유효 캐시 = 네트워크 없음). 없음 = dispatcher */
  exposure(): Promise<string | undefined>
  /** tools/call 결과 _meta 의 manifestHash 관찰. 이번 help 의 해시와 다르면 stale */
  observe(hash: string | undefined): void
  /** 바뀐 내용이 있으면 캐시 파일 쓰기 (실패 무시) */
  save(): Promise<void>
}

export async function openSchema(options: SchemaOptions): Promise<Schema> {
  const clock = options.now ?? Date.now
  const started = clock()
  const { embedded } = options
  const previous = options.file ? await readSchemaCache(options.file, options.url, options.client) : undefined
  const diverged =
    previous !== undefined &&
    (previous.stale === true || (embedded !== undefined && previous.manifestHash !== undefined && previous.manifestHash !== embedded.hash))
  let mode: SchemaMode =
    previous !== undefined && isFresh(previous, started) ? "cache" : embedded && !diverged ? "embedded" : "server"
  const cached = mode === "cache" ? previous : undefined

  let hash = cached ? cached.manifestHash : mode === "embedded" ? embedded!.hash : undefined
  let help: Record<string, CachedHelp> = cached ? { ...cached.help } : {}
  let tools: RemoteTool[] | undefined = cached?.tools
  let exposure: string | undefined = cached?.exposure
  let fetchedAt = cached?.fetchedAt ?? started
  let ttlMs = cached?.ttlMs ?? 0
  let stale = false
  let dirty = false
  let refetched = false
  let warned = false
  let pendingTools: Promise<ToolListing> | undefined
  const listing = (list: RemoteTool[]): ToolListing => (exposure === undefined ? { tools: list } : { tools: list, exposure })

  const loadTools = (): Promise<ToolListing> => {
    if (tools) return Promise.resolve(listing(tools))
    return (pendingTools ??= options
      .fetchTools()
      .then((r) => {
        tools = r.tools
        exposure = r.exposure
        ttlMs = r.ttlMs ?? 0
        fetchedAt = clock()
        dirty = true
        return listing(r.tools)
      })
      .finally(() => {
        pendingTools = undefined
      }))
  }

  const local = (target: string): Help | undefined => {
    const hit = help[target]
    if (hit) return unpack(hit)
    if (embedded && mode !== "server" && hash === embedded.hash) return manifestHelp(embedded.manifest, target)
    return undefined
  }

  return {
    get mode() {
      return mode
    },
    async help(target) {
      const found = local(target)
      if (found) return found
      let fetched: FetchedHelp
      try {
        fetched = await options.fetchHelp(target, loadTools)
      } catch (error) {
        // 오프라인: 남은 캐시 (수명 지남 · stale) → 내장 manifest. refetch 중이면 runner 가 원래 로컬 오류를 낸다
        if (error instanceof RemoteTransportError && !refetched) {
          const old = previous?.help[target]
          if (old || embedded) {
            if (!warned) options.warn(`warning: ${error.message} Showing ${old ? "cached" : "built-in"} help.\n`)
            warned = true
            return old ? unpack(old) : manifestHelp(embedded!.manifest, target)
          }
        }
        throw error
      }
      if (fetched.hash !== undefined) {
        if (hash === undefined) hash = fetched.hash
        else if (fetched.hash !== hash) {
          if (mode === "server") {
            // 실행 중 서버 교체: 이전 응답 버림
            help = {}
            hash = fetched.hash
          } else stale = true
        }
      }
      help[target] = fetched.value
      dirty = true
      return unpack(fetched.value)
    },
    refetch() {
      if (mode === "server") return false
      mode = "server"
      refetched = true
      help = {}
      hash = undefined
      return true
    },
    tools: async () => (await loadTools()).tools,
    exposure: async () => (await loadTools()).exposure,
    observe(observed) {
      if (observed === undefined) return
      if (hash === undefined) {
        hash = observed
        dirty = true
      } else if (observed !== hash) {
        hash = observed
        stale = true
        dirty = true
      }
    },
    async save() {
      if (!options.file || !dirty || !tools) return
      const entry: SchemaCacheEntry = {
        format: SCHEMA_CACHE_FORMAT,
        url: canonicalServerUrl(options.url),
        client: options.client,
        ...(hash !== undefined ? { manifestHash: hash } : {}),
        fetchedAt,
        ttlMs,
        ...(stale ? { stale: true as const } : {}),
        tools,
        ...(exposure !== undefined ? { exposure } : {}),
        help,
      }
      await writeSchemaCache(options.file, entry).catch(() => {})
    },
  }
}

function unpack(cached: CachedHelp): Help {
  if ("help" in cached) return cached.help
  const { code, message, ...details } = cached.error
  throw new MextError(code as MextErrorCode, message, details as never)
}
