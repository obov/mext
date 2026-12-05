import type { Approvals } from "./approval.ts"
import { readdirSync, statSync, type Dirent } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { MextApp } from "./command.ts"
import { MextBuildError, type BuildIssue } from "./errors.ts"
import { isSegment } from "./ids.ts"
import { assertResourceUri } from "./invoke.ts"
import { MAX_BODY_BYTES, MCP_PATH } from "./mcp/constants.ts"
import type { Principal } from "./principal.ts"

/**
 * Routes (§12.4): MCP 엔드포인트 밖 HTTP 경로. routes/**\/*.ts 파일 경로 = URL 경로.
 * HTTP (dev · start · server.js · handler.js) 전용. stdio · CLI 없음.
 * Origin 검사 · auth = 기본 없음. 모듈의 export origin · auth 로 route 마다 켠다 (설정 routes = 모든 route 의 기본값, export 가 덮어씀).
 * Registry 와 별개 집합 (D1): 명령어 계약 (help · tools · manifestHash) 과 공유하는 것이 없다
 */

export const ROUTE_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const
export type RouteMethod = (typeof ROUTE_METHODS)[number]

export interface RouteContext {
  /** [name] 세그먼트 값 (디코딩) */
  params: Readonly<Record<string, string>>
  app: MextApp
  /** 요청 취소 (클라이언트 연결 종료) */
  signal: AbortSignal
  /** 자원 갱신 알림 (§12.5). 명령어 ctx.resourceUpdated 와 같음 (state 없음 = no-op) */
  resourceUpdated(uri: string): Promise<void>
  /** 설정 auth 가 만든 주체. 모듈이 export auth (true · "optional") 를 둔 route 만, 그 외 undefined */
  principal?: Principal
  /** URL 승인 API (§4, 실험적). approval.url + state 가 있을 때만, 그 외 undefined */
  approvals?: Approvals
}

/** routes/ 모듈의 GET · POST · PUT · PATCH · DELETE export */
export type RouteHandler = (request: Request, ctx: RouteContext) => Response | Promise<Response>

/**
 * route 모듈의 선택 export.
 * auth   true = 설정 auth 필수 (anonymous · UNAUTHENTICATED = 401), "optional" = anonymous 허용 (UNAUTHENTICATED = 401). 없음 · false = auth 없음
 * origin true = /mcp 와 같은 Origin 규칙 (server.allowedOrigins). 없음 · false = 검사 없음
 * maxBodyBytes  양의 정수 = 본문 상한 (바이트), true = server.maxBodyBytes (기본 4 MiB). 없음 · false = 상한 없음. 넘으면 413
 */
export interface RouteOptions {
  auth?: RouteAuth
  origin?: boolean
  maxBodyBytes?: number | boolean
}

export type RouteAuth = boolean | "optional"

export type RouteModule = Partial<Record<RouteMethod, RouteHandler>> & RouteOptions

/**
 * route 경계 판정 (mcp/http.ts 가 구현). Response = 그 응답으로 끝 (403 · 401 · 500), 그 외 = 통과
 */
export interface RouteGuard {
  /** export origin = true. Origin 헤더가 있고 허용 밖 = 403 */
  origin(request: Request): Promise<Response | undefined>
  /** export auth. 반환 Principal = ctx.principal */
  authenticate(request: Request, auth: true | "optional", route: { method: RouteMethod; path: string }): Promise<Principal | Response>
}

/** export auth · origin · maxBodyBytes 의 형식 문제. 없으면 undefined */
export function routeOptionsProblem(mod: Record<string, unknown>): string | undefined {
  if (mod.auth !== undefined && typeof mod.auth !== "boolean" && mod.auth !== "optional") {
    return 'export auth must be true, false or "optional"'
  }
  if (mod.origin !== undefined && typeof mod.origin !== "boolean") return "export origin must be a boolean"
  const max = mod.maxBodyBytes
  if (max !== undefined && typeof max !== "boolean" && !(typeof max === "number" && Number.isSafeInteger(max) && max > 0)) {
    return "export maxBodyBytes must be a positive integer (bytes) or a boolean"
  }
  return undefined
}

/** 적용 값: export (undefined 가 아니면, false 포함) > 설정 기본값 (routes) > 없음. 키별 독립 */
export function resolveRouteOptions(mod: RouteOptions, defaults: RouteOptions | undefined): RouteOptions {
  const out: RouteOptions = {}
  const auth = mod.auth ?? defaults?.auth
  const origin = mod.origin ?? defaults?.origin
  const maxBodyBytes = mod.maxBodyBytes ?? defaults?.maxBodyBytes
  if (auth !== undefined) out.auth = auth
  if (origin !== undefined) out.origin = origin
  if (maxBodyBytes !== undefined) out.maxBodyBytes = maxBodyBytes
  return out
}

/** route 본문 상한 초과 응답 (specs/http.md REQUEST_REJECTED too_large 와 같은 모양) */
function tooLarge(limit: number): Response {
  const error = { code: "REQUEST_REJECTED", message: "Request body too large.", reason: "too_large", limit }
  return new Response(JSON.stringify({ error }), { status: 413, headers: { "Content-Type": "application/json" } })
}

/**
 * 본문을 limit 바이트로 제한한 Request. Content-Length 초과 = "too-large" (본문을 읽지 않는다).
 * 스트림이 넘으면 본문 읽기가 실패하고 exceeded() = true
 */
function limitBody(request: Request, limit: number): { request: Request; exceeded: () => boolean } | "too-large" {
  const declared = Number(request.headers.get("content-length") ?? "")
  if (Number.isFinite(declared) && declared > limit) return "too-large"
  if (request.body === null) return { request, exceeded: () => false }
  let size = 0
  let over = false
  const counted = request.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength
        if (size > limit) {
          over = true
          controller.error(new RangeError(`request body exceeds ${limit} bytes`))
          return
        }
        controller.enqueue(chunk)
      },
    }),
  )
  const limited = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: counted,
    signal: request.signal,
    duplex: "half",
  } as RequestInit)
  return { request: limited, exceeded: () => over }
}

export interface ScannedRoute {
  /** URL 경로 패턴. routes/items/[id].ts → "/items/[id]", routes/index.ts → "/" */
  path: string
  /** routes/ 기준 상대 경로 (posix) */
  file: string
}

/** 실행 가능한 route. eager (loadRoutes) = 모듈 그대로, lazy (manifest) = 처음 요청에서 import */
export interface RouteEntry {
  path: string
  file?: string
  /** export 한 메서드 (ROUTE_METHODS 순) */
  methods: readonly RouteMethod[]
  load: () => Promise<RouteModule>
}

/** RFC 9728 well-known 경로 (mcp/http.ts PROTECTED_RESOURCE_METADATA_PATH 와 같음) */
const PROTECTED_RESOURCE_PREFIX = "/.well-known/oauth-protected-resource"
const EXCLUDED_SUFFIXES = [".test.ts", ".spec.ts", ".d.ts"]
/** [name]: ctx.params 의 키 = JS 식별자 */
const DYNAMIC_SEGMENT = /^\[([A-Za-z_][A-Za-z0-9_]*)\]$/

/**
 * routes/ 파일 트리 해석 (import 없음). 폴더 없음 = route 없음.
 * index.ts = 폴더 경로 · [name] = 동적 · `_` `.` 접두 = private · *.test.ts *.spec.ts *.d.ts 제외 · 그 외 kebab-case.
 * 충돌 (MCP 엔드포인트 · /.well-known/oauth-protected-resource* · 같은 경로) = issue
 */
export function walkRoutes(dir: string): { routes: ScannedRoute[]; issues: BuildIssue[] } {
  const root = resolve(dir)
  const routes: ScannedRoute[] = []
  const issues: BuildIssue[] = []
  if (!isDirectory(root)) return { routes, issues }

  const visit = (abs: string, segments: string[]): void => {
    const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
    for (const entry of entries) {
      const name = entry.name
      if (name.startsWith("_") || name.startsWith(".")) continue
      const rel = [...segments, name].join("/")
      if (isDirEntry(abs, entry)) {
        if (!isRouteSegment(name)) {
          issues.push({ code: "INVALID_SEGMENT", message: `directory "${name}" is not kebab-case or [name]`, file: rel })
          continue
        }
        visit(join(abs, name), [...segments, name])
        continue
      }
      if (!name.endsWith(".ts") || EXCLUDED_SUFFIXES.some((s) => name.endsWith(s))) continue
      if (!isFileEntry(abs, entry)) continue
      const base = name.slice(0, -".ts".length)
      if (base !== "index" && !isRouteSegment(base)) {
        issues.push({ code: "INVALID_SEGMENT", message: `file "${name}" is not kebab-case or [name]`, file: rel })
        continue
      }
      const pathSegments = base === "index" ? segments : [...segments, base]
      const path = `/${pathSegments.join("/")}`
      const params = pathSegments.map((s) => DYNAMIC_SEGMENT.exec(s)?.[1]).filter((p): p is string => p !== undefined)
      const repeated = params.find((p, i) => params.indexOf(p) !== i)
      if (repeated !== undefined) {
        issues.push({ code: "INVALID_SEGMENT", message: `route ${path}: parameter [${repeated}] appears twice`, file: rel, id: path })
        continue
      }
      routes.push({ path, file: rel })
    }
  }
  visit(root, [])

  const accepted: ScannedRoute[] = []
  const seen = new Map<string, ScannedRoute>()
  for (const route of routes) {
    const where = { file: route.file, id: route.path }
    if (route.path === MCP_PATH) {
      issues.push({ code: "ROUTE_CONFLICT", message: `route ${route.path} conflicts with the MCP endpoint`, ...where })
      continue
    }
    if (route.path.startsWith(PROTECTED_RESOURCE_PREFIX)) {
      issues.push({ code: "ROUTE_CONFLICT", message: `route ${route.path} conflicts with ${PROTECTED_RESOURCE_PREFIX}*`, ...where })
      continue
    }
    // 동적 세그먼트 이름만 다른 경로 (/items/[id] · /items/[slug]) = 같은 경로
    const shape = route.path.replace(/\[[^\]/]*\]/g, "[]")
    const prev = seen.get(shape)
    if (prev) {
      issues.push({ code: "DUPLICATE_ROUTE", message: `route ${route.path} duplicates ${prev.path} (${prev.file})`, ...where })
      continue
    }
    seen.set(shape, route)
    accepted.push(route)
  }
  return { routes: accepted, issues }
}

/** walkRoutes + 모듈 import · export 검사의 수집형 (mext build 일괄 검증용). 던지지 않는다 */
export async function collectRoutes(
  dir: string,
): Promise<{ dir: string; routes: (ScannedRoute & { methods: RouteMethod[]; module: RouteModule })[]; issues: BuildIssue[] }> {
  const root = resolve(dir)
  const walked = walkRoutes(root)
  const issues = [...walked.issues]
  const routes: (ScannedRoute & { methods: RouteMethod[]; module: RouteModule })[] = []
  for (const route of walked.routes) {
    const where = { file: route.file, id: route.path }
    let mod: Record<string, unknown>
    try {
      mod = (await import(pathToFileURL(join(root, route.file)).href)) as Record<string, unknown>
    } catch (error) {
      issues.push({ code: "LOAD_FAILED", message: error instanceof Error ? error.message : String(error), ...where })
      continue
    }
    const bad = ROUTE_METHODS.filter((m) => mod[m] !== undefined && typeof mod[m] !== "function")
    if (bad.length > 0) {
      issues.push({ code: "INVALID_ROUTE", message: `export ${bad.join(", ")} must be a function (request, ctx) => Response`, ...where })
      continue
    }
    const methods = ROUTE_METHODS.filter((m) => typeof mod[m] === "function")
    if (methods.length === 0) {
      issues.push({ code: "INVALID_ROUTE", message: `no handler export (${ROUTE_METHODS.join(" · ")})`, ...where })
      continue
    }
    const problem = routeOptionsProblem(mod)
    if (problem !== undefined) {
      issues.push({ code: "INVALID_ROUTE", message: problem, ...where })
      continue
    }
    routes.push({ ...route, methods, module: mod as RouteModule })
  }
  return { dir: root, routes, issues }
}

/** 개발 모드 런타임 스캔: routes/ → RouteEntry[] (eager). 규칙 위반 = MextBuildError */
export async function loadRoutes(dir: string): Promise<RouteEntry[]> {
  const { routes, issues } = await collectRoutes(dir)
  if (issues.length > 0) throw new MextBuildError(issues)
  return routes.map((r) => ({ path: r.path, file: r.file, methods: r.methods, load: () => Promise.resolve(r.module) }))
}

/** 처음 호출에서 1회 (실패는 다음 호출에서 재시도) */
export function onceApp(factory: (() => MextApp | Promise<MextApp>) | undefined): () => Promise<MextApp> {
  if (!factory) return async () => ({}) as MextApp
  let pending: Promise<MextApp> | undefined
  return () =>
    (pending ??= Promise.resolve()
      .then(factory)
      .catch((error: unknown) => {
        pending = undefined
        throw error
      }))
}

export interface RouteDispatchOptions {
  routes: readonly RouteEntry[]
  app: () => Promise<MextApp>
  /** 예외 보고. 기본 console.error (stderr) */
  log?: (line: string) => void
  /** ctx.resourceUpdated. 기본 = no-op (uri 형식만 검사) */
  resourceUpdated?: (uri: string) => Promise<void>
  /** ctx.approvals (URL 승인). 기본 = 없음 */
  approvals?: Approvals
  /** export origin · auth 판정 (HTTP 어댑터). 없으면 그 export 를 둔 route = 500 (구성 오류) */
  guard?: RouteGuard
  /** export maxBodyBytes = true 의 상한 (server.maxBodyBytes). 기본 MAX_BODY_BYTES */
  maxBodyBytes?: number
  /** 설정 routes: export 가 없는 키의 기본값 */
  defaults?: RouteOptions
}

/**
 * route 처리기. 맞는 route 없음 = undefined (호출자가 404).
 * 매칭 = 세그먼트 수가 같고 앞 세그먼트부터 고정이 동적보다 우선. 끝 "/" 1개 무시. MCP 엔드포인트 · well-known 은 대상 아님.
 * export 없는 메서드 = 405 (Allow). HEAD = GET 의 본문 제거. 예외 · Response 아닌 반환 = 500 + log (onCommandError 미보고)
 */
export function createRouteDispatcher(options: RouteDispatchOptions): (request: Request, url: URL) => Promise<Response | undefined> {
  const log = options.log ?? ((line: string) => console.error(line))
  const resourceUpdated = options.resourceUpdated ?? (async (uri: string) => assertResourceUri(uri))
  const compiled = options.routes
    .map((route) => ({ route, segments: route.path === "/" ? [] : route.path.slice(1).split("/") }))
    .map(({ route, segments }) => ({
      route,
      segments: segments.map((s) => ({ literal: DYNAMIC_SEGMENT.exec(s) ? undefined : s, param: DYNAMIC_SEGMENT.exec(s)?.[1] })),
    }))
    .sort((a, b) => compareSpecificity(a.segments, b.segments) || (a.route.path < b.route.path ? -1 : 1))
  // 모듈 로드 1회 캐시 (lazy 실패는 다음 요청에서 재시도)
  const modules = new Map<RouteEntry, Promise<RouteModule>>()
  const loadModule = (route: RouteEntry): Promise<RouteModule> => {
    let pending = modules.get(route)
    if (!pending) {
      pending = route.load().catch((error: unknown) => {
        modules.delete(route)
        throw error
      })
      modules.set(route, pending)
    }
    return pending
  }

  const match = (pathname: string): { route: RouteEntry; params: Record<string, string> } | undefined => {
    if (pathname === MCP_PATH || pathname.startsWith(PROTECTED_RESOURCE_PREFIX)) return undefined
    const trimmed = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname
    const parts = trimmed === "/" ? [] : trimmed.slice(1).split("/")
    candidates: for (const { route, segments } of compiled) {
      if (segments.length !== parts.length) continue
      const params: Record<string, string> = {}
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!
        const seg = segments[i]!
        if (seg.literal !== undefined) {
          if (part !== seg.literal) continue candidates
          continue
        }
        if (part === "") continue candidates
        try {
          params[seg.param!] = decodeURIComponent(part)
        } catch {
          continue candidates
        }
      }
      return { route, params }
    }
    return undefined
  }

  return async (request, url) => {
    const found = match(url.pathname)
    if (!found) return undefined
    const { route, params } = found
    const head = request.method === "HEAD"
    const method = (head ? "GET" : request.method) as RouteMethod
    if (!route.methods.includes(method)) {
      const allow = route.methods.includes("GET") ? [...route.methods, "HEAD"] : [...route.methods]
      return new Response("Method Not Allowed\n", {
        status: 405,
        headers: { Allow: allow.join(", "), "Content-Type": "text/plain; charset=utf-8" },
      })
    }
    // export maxBodyBytes 의 스트림 초과 = 핸들러 결과 · 예외와 무관하게 413
    let limited: { exceeded: () => boolean; limit: number } | undefined
    try {
      const mod = await loadModule(route)
      const handler = mod[method]
      if (typeof handler !== "function") throw new TypeError(`${route.file ?? route.path}: export ${method} is not a function`)
      // export origin · maxBodyBytes · auth (§12.4). 순서 = Origin → 본문 상한 → auth → 핸들러
      const problem = routeOptionsProblem(mod as Record<string, unknown>)
      if (problem !== undefined) throw new TypeError(`${route.file ?? route.path}: ${problem}`)
      const applied = resolveRouteOptions(mod, options.defaults)
      const guard = options.guard
      if (applied.origin === true) {
        if (!guard) throw new TypeError(`${route.file ?? route.path}: export origin needs the HTTP adapter`)
        const rejected = await guard.origin(request)
        if (rejected) return head ? await withoutBody(rejected) : rejected
      }
      let input = request
      if (applied.maxBodyBytes !== undefined && applied.maxBodyBytes !== false) {
        const limit = applied.maxBodyBytes === true ? (options.maxBodyBytes ?? MAX_BODY_BYTES) : applied.maxBodyBytes
        const body = limitBody(request, limit)
        if (body === "too-large") {
          await request.body?.cancel().catch(() => {})
          return tooLarge(limit)
        }
        input = body.request
        limited = { exceeded: body.exceeded, limit }
      }
      let principal: Principal | undefined
      if (applied.auth === true || applied.auth === "optional") {
        if (!guard) throw new TypeError(`${route.file ?? route.path}: export auth needs the HTTP adapter`)
        const result = await guard.authenticate(request, applied.auth, { method, path: route.path })
        if (result instanceof Response) return head ? await withoutBody(result) : result
        principal = result
      }
      const ctx: RouteContext = {
        params: Object.freeze(params),
        app: await options.app(),
        signal: request.signal,
        resourceUpdated,
        ...(principal !== undefined ? { principal } : {}),
        ...(options.approvals ? { approvals: options.approvals } : {}),
      }
      const response: unknown = await handler(input, ctx)
      if (limited?.exceeded()) {
        if (response instanceof Response) await response.body?.cancel().catch(() => {})
        return tooLarge(limited.limit)
      }
      if (!(response instanceof Response)) throw new TypeError(`route ${method} ${route.path} did not return a Response`)
      return head ? await withoutBody(response) : response
    } catch (error) {
      if (limited?.exceeded()) return tooLarge(limited.limit)
      try {
        log(`route ${request.method} ${route.path}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
      } catch {
        // 보고는 응답을 바꾸지 않는다
      }
      return new Response("Internal Server Error\n", { status: 500, headers: { "Content-Type": "text/plain; charset=utf-8" } })
    }
  }
}

/** HEAD 응답: 본문 제거 · 상태 · 헤더 유지 */
async function withoutBody(response: Response): Promise<Response> {
  await response.body?.cancel().catch(() => {})
  return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers })
}

/** 앞 세그먼트부터 고정 < 동적 */
function compareSpecificity(a: readonly { literal?: string }[], b: readonly { literal?: string }[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i]!.literal === undefined ? 1 : 0
    const y = b[i]!.literal === undefined ? 1 : 0
    if (x !== y) return x - y
  }
  return a.length - b.length
}

function isRouteSegment(name: string): boolean {
  return isSegment(name) || DYNAMIC_SEGMENT.test(name)
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function isDirEntry(parent: string, entry: Dirent): boolean {
  return entry.isDirectory() || (entry.isSymbolicLink() && isDirectory(join(parent, entry.name)))
}

function isFileEntry(parent: string, entry: Dirent): boolean {
  if (entry.isFile()) return true
  if (!entry.isSymbolicLink()) return false
  try {
    return statSync(join(parent, entry.name)).isFile()
  } catch {
    return false
  }
}
