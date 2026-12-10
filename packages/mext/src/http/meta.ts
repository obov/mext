import { surfaceOf } from "../caller.ts"
import { isMextError, unauthenticated, type MextError } from "../errors.ts"
import { exposedRegistry } from "../expose.ts"
import { authContextOf } from "../public-url.ts"
import type { McpAuthContext, McpAuthRequest } from "../mcp/http.ts"
import { META_PATH } from "../mcp/constants.ts"
import { registryManifestHash } from "../mcp/server.ts"
import { ANONYMOUS, assertCallerFields, type Principal } from "../principal.ts"
import type { Registry } from "../registry.ts"
import { VERSION } from "../version-constant.ts"
import { manifestApi, type ResolvedApi } from "./config.ts"

/**
 * 루트 메타 · /health (specs/http.md §9). meta 설정이 있을 때만. 런타임 무관 (Web Request → Response):
 * releaseId · builtAt 등 값은 시작 시 정해서 넘긴다 (http/release.ts · manifest.release)
 */

const noApp = (url: URL): McpAuthContext => authContextOf(async () => undefined, undefined, url)

export { META_PATH }
export const HEALTH_PATH = "/health"

/** 서버 · 배포 식별 값 (요청과 무관) */
export interface ServerMeta {
  /** mcp.name > package.json name > "mext" */
  name: string
  /** 앱 버전 (package.json version) */
  version?: string
  /** 배포된 코드 식별자 */
  releaseId?: string
  /** mext build 시각 (ISO). mext dev · serve = 시작 시각 */
  builtAt: string
  environment: string
}

/** .mext/manifest.json 의 release (선택. buildId 계산에 넣지 않는다) */
export interface ManifestRelease {
  id?: string
  builtAt: string
  /** 도입 프로젝트 package.json name · version (mext start 는 package.json 을 읽지 않는다) */
  name?: string
  version?: string
}

type Env = Record<string, string | undefined>

/** MEXT_ENV > NODE_ENV > mext dev = "development", 그 외 = "production" */
export function environmentOf(env: Env, dev: boolean): string {
  return env.MEXT_ENV || env.NODE_ENV || (dev ? "development" : "production")
}

/** 메타 값 (mext dev · serve = 소스, mext start = manifest.release) */
export function serverMeta(release: ManifestRelease, mcpName: string | undefined, env: Env, dev: boolean): ServerMeta {
  return {
    name: mcpName ?? release.name ?? "mext",
    ...(release.version !== undefined ? { version: release.version } : {}),
    ...(release.id !== undefined ? { releaseId: release.id } : {}),
    builtAt: release.builtAt,
    environment: environmentOf(env, dev),
  }
}

export interface MetaOptions {
  /** "public" = 누구나 · "auth" = anonymous 아닌 주체만 */
  access: "public" | "auth"
  info: ServerMeta
}

interface MetaHandlerOptions {
  meta: MetaOptions
  registry: Registry
  /** 전체 명령어 보기의 manifestHash (mext start = manifest 값). 없음 = 계산 */
  manifestHash?: string
  api?: ResolvedApi
  /** api.auth > 최상위 auth */
  auth?: (req: McpAuthRequest, ctx: McpAuthContext) => Principal | Promise<Principal>
  /** auth 의 두 번째 인자 (요청 URL 마다). 없음 = app() 가 undefined · publicUrl = 요청 URL origin */
  authContext?: (url: URL) => McpAuthContext
  challenge: (error: MextError<"UNAUTHENTICATED">, url: URL) => string
  report: (error: unknown) => void
  /** 사용자 route 가 있는 경로 (routes/index.ts = "/", routes/health.ts = "/health"). 메타가 양보한다 */
  routePaths: ReadonlySet<string>
}

/** 메타 경로면 Response, 아니면 undefined */
export function createMetaHandler(options: MetaHandlerOptions): (request: Request, url: URL) => Promise<Response | undefined> {
  const { meta, api } = options
  const hashes = new WeakMap<Registry, string>()
  const hashOf = (registry: Registry): string => {
    if (registry === options.registry && options.manifestHash !== undefined) return options.manifestHash
    let hash = hashes.get(registry)
    if (hash === undefined) {
      hash = registryManifestHash(registry)
      hashes.set(registry, hash)
    }
    return hash
  }

  return async (request, url) => {
    const path = url.pathname
    const isMeta = path === META_PATH || (path === "/" && !options.routePaths.has("/"))
    const isHealth = path === HEALTH_PATH && !options.routePaths.has(HEALTH_PATH)
    if (!isMeta && !isHealth) return undefined
    const head = request.method === "HEAD"
    if (request.method !== "GET" && !head) {
      await request.body?.cancel().catch(() => {})
      return json(405, { error: { code: "REQUEST_REJECTED", message: `Method ${request.method} is not allowed for ${path}.`, reason: "method" } }, false, {
        Allow: "GET, HEAD",
      })
    }
    // /health = 항상 공개 (프로세스가 응답함)
    if (isHealth) {
      const info = meta.info
      const body =
        meta.access === "public"
          ? { status: "pass", ...(info.version !== undefined ? { version: info.version } : {}), ...(info.releaseId !== undefined ? { releaseId: info.releaseId } : {}) }
          : { status: "pass" }
      return json(200, body, head, { "Content-Type": "application/health+json" })
    }
    const principal = await principalOf(request, url)
    if (principal instanceof Response) return principal
    if (meta.access === "auth" && principal.kind === "anonymous") {
      const error = unauthenticated("missing_token")
      return json(401, { error: error.toJSON() }, head, { "WWW-Authenticate": options.challenge(error, url) })
    }
    return json(200, body(hashOf(exposedRegistry(options.registry, surfaceOf(principal, "http", "http")))), head)
  }

  /** "public" = 잘못된 토큰도 anonymous 로 (공개 문서). "auth" = 401 */
  async function principalOf(request: Request, url: URL): Promise<Principal | Response> {
    if (!options.auth) return ANONYMOUS
    try {
      const principal = await options.auth(
        {
          authorization: request.headers.get("authorization") ?? undefined,
          headers: new Headers(request.headers),
          surface: "http",
          client: undefined,
        },
        (options.authContext ?? noApp)(url),
      )
      assertCallerFields(principal, "auth")
      return principal
    } catch (error) {
      if (isMextError(error, "UNAUTHENTICATED")) {
        if (meta.access === "public") return ANONYMOUS
        return json(401, { error: error.toJSON() }, request.method === "HEAD", { "WWW-Authenticate": options.challenge(error, url) })
      }
      options.report(error)
      return json(500, { error: { code: "EXECUTION_ERROR", message: "Internal server error" } }, request.method === "HEAD")
    }
  }

  function body(manifestHash: string): Record<string, unknown> {
    const info = meta.info
    const links: Record<string, string> = {}
    if (api) {
      links.openapi = `${api.basePath}/${api.current}/openapi.json`
      if (api.docs !== false) links.docs = `${api.basePath}${api.docs}`
    }
    links.mcp = "/mcp"
    links.health = HEALTH_PATH
    return {
      name: info.name,
      ...(info.version !== undefined ? { version: info.version } : {}),
      ...(info.releaseId !== undefined ? { releaseId: info.releaseId } : {}),
      mext: VERSION,
      builtAt: info.builtAt,
      environment: info.environment,
      manifestHash,
      ...(api ? { api: { current: api.current, versions: manifestApi(api).versions } } : {}),
      links,
    }
  }
}

function json(status: number, body: unknown, head: boolean, headers: Record<string, string> = {}): Response {
  return new Response(head ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  })
}

/** auth 미설정 + meta "auth" = 항상 401 (설정 경고 1줄, specs/http.md §9). 없음 = undefined */
export function metaWarning(meta: unknown, hasAuth: boolean): string | undefined {
  if (meta !== "auth" || hasAuth) return undefined
  return 'warning: meta: "auth" without auth (or api.auth): GET /.well-known/mext always answers 401\n'
}
