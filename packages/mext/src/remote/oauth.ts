import { createHash, randomBytes } from "node:crypto"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { setTimeout as delay } from "node:timers/promises"
import type { BearerChallenge } from "./client.ts"
import { canonicalServerUrl, type StoredCredentials } from "./credentials.ts"

/**
 * MCP authorization (2026-07-28) 클라이언트 쪽: OAuth 2.1 authorization code + PKCE (S256) + loopback redirect.
 * 보호 자원 메타데이터 (RFC 9728: WWW-Authenticate resource_metadata → 경로 삽입 well-known → 루트) →
 * 인가 서버 메타데이터 (RFC 8414 · OIDC Discovery, issuer 일치 검증) → 클라이언트 등록 (사전 등록 client_id ·
 * Client ID Metadata Document URL · RFC 7591 동적 등록) → 인가 요청 (resource = RFC 8707) → iss 검증 (RFC 9207) →
 * 토큰 교환. refresh_token 갱신.
 * headless: redirect URL 붙여넣기 (loopback 과 먼저 온 쪽) · device authorization grant (RFC 8628, 인가 서버 메타데이터에
 * device_authorization_endpoint 가 있을 때만. MCP 사양 밖). logout = token revocation (RFC 7009).
 */

export class OAuthFlowError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "OAuthFlowError"
  }
}

export interface ProtectedResourceMetadata {
  resource?: string
  authorization_servers: string[]
  scopes_supported?: string[]
  [key: string]: unknown
}

export interface AuthorizationServerMetadata {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  registration_endpoint?: string
  code_challenge_methods_supported?: string[]
  scopes_supported?: string[]
  authorization_response_iss_parameter_supported?: boolean
  client_id_metadata_document_supported?: boolean
  /** RFC 8628 */
  device_authorization_endpoint?: string
  /** RFC 7009 */
  revocation_endpoint?: string
  [key: string]: unknown
}

type Fetch = typeof fetch

/* 보호 자원 메타데이터 (RFC 9728) */

/** 보호 자원 메타데이터 후보 URL: challenge 의 resource_metadata, 없으면 경로 삽입 well-known → 루트 well-known */
export function protectedResourceMetadataUrls(serverUrl: string, challenge?: BearerChallenge): string[] {
  if (challenge?.resourceMetadata) return [challenge.resourceMetadata]
  const u = new URL(serverUrl)
  const path = u.pathname.replace(/\/$/, "")
  const urls: string[] = []
  if (path !== "") urls.push(`${u.origin}/.well-known/oauth-protected-resource${path}`)
  urls.push(`${u.origin}/.well-known/oauth-protected-resource`)
  return urls
}

export async function discoverProtectedResource(
  serverUrl: string,
  challenge: BearerChallenge | undefined,
  doFetch: Fetch = fetch,
): Promise<ProtectedResourceMetadata> {
  const canonical = canonicalServerUrl(serverUrl)
  for (const url of protectedResourceMetadataUrls(serverUrl, challenge)) {
    const doc = await getJson(url, doFetch)
    if (!doc) continue
    const servers = doc.authorization_servers
    if (!Array.isArray(servers) || servers.length === 0 || !servers.every((s) => typeof s === "string")) {
      throw new OAuthFlowError(`${url}: protected resource metadata has no authorization_servers.`)
    }
    if (typeof doc.resource === "string") {
      const resource = canonicalServerUrl(doc.resource)
      if (resource !== canonical && resource !== new URL(canonical).origin) {
        throw new OAuthFlowError(`${url}: resource ${doc.resource} does not match ${canonical}.`)
      }
    }
    return doc as ProtectedResourceMetadata
  }
  throw new OAuthFlowError(
    `${serverUrl} does not publish OAuth protected resource metadata (/.well-known/oauth-protected-resource). ` +
      "Use an API key (MEXT_TOKEN) instead.",
  )
}

/* 인가 서버 메타데이터 (RFC 8414 · OIDC Discovery) */

/** issuer → 메타데이터 후보 URL (MCP authorization-server-discovery 순서) */
export function authorizationServerMetadataUrls(issuer: string): string[] {
  const u = new URL(issuer)
  const path = u.pathname.replace(/\/$/, "")
  if (path === "") {
    return [`${u.origin}/.well-known/oauth-authorization-server`, `${u.origin}/.well-known/openid-configuration`]
  }
  return [
    `${u.origin}/.well-known/oauth-authorization-server${path}`,
    `${u.origin}/.well-known/openid-configuration${path}`,
    `${u.origin}${path}/.well-known/openid-configuration`,
  ]
}

export async function discoverAuthorizationServer(issuer: string, doFetch: Fetch = fetch): Promise<AuthorizationServerMetadata> {
  for (const url of authorizationServerMetadataUrls(issuer)) {
    const doc = await getJson(url, doFetch)
    if (!doc) continue
    // issuer 는 메타데이터 URL 을 만든 값과 정확히 같아야 한다 (다르면 사용 금지)
    if (doc.issuer !== issuer) throw new OAuthFlowError(`${url}: issuer ${String(doc.issuer)} does not match ${issuer}.`)
    if (typeof doc.authorization_endpoint !== "string" || typeof doc.token_endpoint !== "string") {
      throw new OAuthFlowError(`${url}: authorization_endpoint and token_endpoint are required.`)
    }
    const methods = doc.code_challenge_methods_supported
    if (!Array.isArray(methods) || !methods.includes("S256")) {
      throw new OAuthFlowError(`${issuer} does not advertise PKCE S256 (code_challenge_methods_supported).`)
    }
    return doc as AuthorizationServerMetadata
  }
  throw new OAuthFlowError(`Authorization server metadata not found for ${issuer}.`)
}

/* 클라이언트 등록 */

export interface OAuthClient {
  client_id: string
  client_secret?: string
  token_endpoint_auth_method?: string
}

export interface RegisterOptions {
  /** 사전 등록 client_id 또는 Client ID Metadata Document URL (https) */
  clientId?: string
  clientName?: string
  /** 없으면 redirect 없는 등록 (device flow) */
  redirectUri?: string
  scope?: string
}

export const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"

/**
 * 등록 순서: 사전 등록 client_id (https URL 이면 Client ID Metadata Document) → 동적 등록 (registration_endpoint).
 * 둘 다 없으면 오류 (--client-id 안내).
 */
export async function registerClient(
  as: AuthorizationServerMetadata,
  options: RegisterOptions,
  doFetch: Fetch = fetch,
): Promise<OAuthClient> {
  if (options.clientId !== undefined) {
    if (options.clientId.startsWith("https://") && as.client_id_metadata_document_supported !== true) {
      throw new OAuthFlowError(`${as.issuer} does not support Client ID Metadata Documents (client_id ${options.clientId}).`)
    }
    return { client_id: options.clientId, token_endpoint_auth_method: "none" }
  }
  if (typeof as.registration_endpoint !== "string") {
    throw new OAuthFlowError(
      `${as.issuer} has no dynamic client registration. Pass a pre-registered client ID with --client-id.`,
    )
  }
  const body: Record<string, unknown> =
    options.redirectUri !== undefined
      ? {
          client_name: options.clientName ?? "mext",
          redirect_uris: [options.redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          application_type: "native",
        }
      : {
          client_name: options.clientName ?? "mext",
          grant_types: [DEVICE_CODE_GRANT, "refresh_token"],
          response_types: [],
          token_endpoint_auth_method: "none",
          application_type: "native",
        }
  if (options.scope) body.scope = options.scope
  const res = await doFetch(as.registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  })
  const doc = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined
  if (!res.ok || typeof doc?.client_id !== "string") {
    throw new OAuthFlowError(`Client registration failed (HTTP ${res.status})${describeOAuthError(doc)}.`)
  }
  const client: OAuthClient = { client_id: doc.client_id }
  if (typeof doc.client_secret === "string") client.client_secret = doc.client_secret
  if (typeof doc.token_endpoint_auth_method === "string") client.token_endpoint_auth_method = doc.token_endpoint_auth_method
  return client
}

/* PKCE */

export interface Pkce {
  verifier: string
  challenge: string
}

export function createPkce(): Pkce {
  const verifier = base64url(randomBytes(32))
  return { verifier, challenge: base64url(createHash("sha256").update(verifier).digest()) }
}

/* loopback redirect */

export interface Loopback {
  redirectUri: string
  port: number
  /** 첫 callback 요청의 query. signal abort · 시간 초과 = reject */
  callback: Promise<URLSearchParams>
  close(): Promise<void>
}

export const CALLBACK_PATH = "/callback"

/** 127.0.0.1 의 임의 포트 (port 지정 가능) 에 callback 수신 서버 */
export async function startLoopback(options: { port?: number; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Loopback> {
  let settle!: { resolve: (q: URLSearchParams) => void; reject: (e: unknown) => void }
  const callback = new Promise<URLSearchParams>((resolve, reject) => (settle = { resolve, reject }))
  callback.catch(() => {})
  let done = false
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    if (req.method !== "GET" || url.pathname !== CALLBACK_PATH || done) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found\n")
      return
    }
    done = true
    const ok = url.searchParams.has("code") && !url.searchParams.has("error")
    res
      .writeHead(ok ? 200 : 400, { "Content-Type": "text/html; charset=utf-8", Connection: "close" })
      .end(
        ok
          ? "<!doctype html><title>mext login</title><p>Login complete. You can close this window.</p>\n"
          : "<!doctype html><title>mext login</title><p>Login failed. Return to the terminal.</p>\n",
      )
    settle.resolve(url.searchParams)
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  const port = (server.address() as AddressInfo).port
  const timer = setTimeout(
    () => settle.reject(new OAuthFlowError("Timed out waiting for the authorization callback.")),
    options.timeoutMs ?? 300_000,
  )
  const onAbort = () => settle.reject(options.signal?.reason ?? new Error("aborted"))
  if (options.signal?.aborted) onAbort()
  options.signal?.addEventListener("abort", onAbort, { once: true })
  const close = async () => {
    clearTimeout(timer)
    options.signal?.removeEventListener("abort", onAbort)
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  return { redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`, port, callback, close }
}

/* 인가 요청 · 응답 검증 · 토큰 */

export interface AuthorizationRequest {
  url: string
  state: string
  pkce: Pkce
}

export function authorizationRequest(
  as: AuthorizationServerMetadata,
  client: OAuthClient,
  options: { redirectUri: string; resource: string; scope?: string },
): AuthorizationRequest {
  const pkce = createPkce()
  const state = base64url(randomBytes(16))
  const url = new URL(as.authorization_endpoint)
  url.searchParams.set("response_type", "code")
  url.searchParams.set("client_id", client.client_id)
  url.searchParams.set("redirect_uri", options.redirectUri)
  url.searchParams.set("code_challenge", pkce.challenge)
  url.searchParams.set("code_challenge_method", "S256")
  url.searchParams.set("state", state)
  url.searchParams.set("resource", options.resource)
  if (options.scope) url.searchParams.set("scope", options.scope)
  return { url: url.href, state, pkce }
}

/** callback query → code. state · iss (RFC 9207) 검증 후 error 를 본다 (iss 불일치면 error 내용도 쓰지 않음) */
export function authorizationCode(
  query: URLSearchParams,
  as: AuthorizationServerMetadata,
  expectedState: string,
): string {
  const iss = query.get("iss")
  if (iss !== null && iss !== as.issuer) throw new OAuthFlowError("Authorization response issuer mismatch.")
  if (iss === null && as.authorization_response_iss_parameter_supported === true) {
    throw new OAuthFlowError("Authorization response is missing iss.")
  }
  if (query.get("state") !== expectedState) throw new OAuthFlowError("Authorization response state mismatch.")
  const error = query.get("error")
  if (error !== null) {
    const description = query.get("error_description")
    throw new OAuthFlowError(`Authorization failed: ${error}${description ? ` (${description})` : ""}.`)
  }
  const code = query.get("code")
  if (code === null || code === "") throw new OAuthFlowError("Authorization response has no code.")
  return code
}

interface TokenContext {
  issuer: string
  token_endpoint: string
  client: OAuthClient
  resource?: string
}

export async function exchangeCode(
  context: TokenContext,
  options: { code: string; redirectUri: string; verifier: string },
  doFetch: Fetch = fetch,
): Promise<StoredCredentials> {
  return tokenRequest(
    context,
    { grant_type: "authorization_code", code: options.code, redirect_uri: options.redirectUri, code_verifier: options.verifier },
    undefined,
    doFetch,
  )
}

/** refresh_token 갱신. 새 refresh_token 이 없으면 기존 값 유지 */
export async function refreshCredentials(credentials: StoredCredentials, doFetch: Fetch = fetch): Promise<StoredCredentials> {
  if (!credentials.refresh_token) throw new OAuthFlowError("No refresh token.")
  if (credentials.issuer === undefined || credentials.token_endpoint === undefined || credentials.client_id === undefined) {
    throw new OAuthFlowError("Stored credentials have no OAuth client.")
  }
  return tokenRequest(
    {
      issuer: credentials.issuer,
      token_endpoint: credentials.token_endpoint,
      client: storedClient(credentials, credentials.client_id),
      ...(credentials.resource !== undefined ? { resource: credentials.resource } : {}),
    },
    { grant_type: "refresh_token", refresh_token: credentials.refresh_token },
    credentials,
    doFetch,
  )
}

function storedClient(credentials: StoredCredentials, clientId: string): OAuthClient {
  const client: OAuthClient = { client_id: clientId }
  if (credentials.client_secret !== undefined) client.client_secret = credentials.client_secret
  if (credentials.token_endpoint_auth_method !== undefined) client.token_endpoint_auth_method = credentials.token_endpoint_auth_method
  return client
}

/** 클라이언트 인증 (token · revocation · device authorization 공통): secret 없음 = client_id 본문, basic · post */
function clientAuth(client: OAuthClient, body: URLSearchParams, headers: Record<string, string>): void {
  const method = client.token_endpoint_auth_method ?? (client.client_secret ? "client_secret_basic" : "none")
  if (client.client_secret && method === "client_secret_basic") {
    const pair = `${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`
    headers.Authorization = `Basic ${Buffer.from(pair).toString("base64")}`
  } else {
    body.set("client_id", client.client_id)
    if (client.client_secret && method === "client_secret_post") body.set("client_secret", client.client_secret)
  }
}

function formHeaders(): Record<string, string> {
  return { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }
}

async function tokenRequest(
  context: TokenContext,
  grant: Record<string, string>,
  previous: StoredCredentials | undefined,
  doFetch: Fetch,
): Promise<StoredCredentials> {
  const res = await postTokenEndpoint(context, grant, doFetch)
  const doc = res.doc
  if (!res.ok || typeof doc?.access_token !== "string") {
    throw new OAuthFlowError(`Token request failed (HTTP ${res.status})${describeOAuthError(doc)}.`)
  }
  return credentialsFrom(context, doc as Record<string, unknown> & { access_token: string }, previous)
}

async function postTokenEndpoint(
  context: TokenContext,
  grant: Record<string, string>,
  doFetch: Fetch,
): Promise<{ ok: boolean; status: number; doc: Record<string, unknown> | undefined }> {
  const body = new URLSearchParams(grant)
  if (context.resource !== undefined) body.set("resource", context.resource)
  const headers = formHeaders()
  clientAuth(context.client, body, headers)
  const res = await doFetch(context.token_endpoint, { method: "POST", headers, body })
  const doc = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined
  return { ok: res.ok, status: res.status, doc }
}

function credentialsFrom(
  context: TokenContext,
  doc: Record<string, unknown> & { access_token: string },
  previous: StoredCredentials | undefined,
): StoredCredentials {
  const { client } = context
  const out: StoredCredentials = {
    access_token: doc.access_token,
    issuer: context.issuer,
    token_endpoint: context.token_endpoint,
    client_id: client.client_id,
  }
  if (context.resource !== undefined) out.resource = context.resource
  if (typeof doc.token_type === "string") out.token_type = doc.token_type
  const refresh = typeof doc.refresh_token === "string" ? doc.refresh_token : previous?.refresh_token
  if (refresh !== undefined) out.refresh_token = refresh
  if (typeof doc.expires_in === "number") out.expires_at = Date.now() + doc.expires_in * 1000
  const scope = typeof doc.scope === "string" ? doc.scope : previous?.scope
  if (scope !== undefined) out.scope = scope
  if (client.client_secret !== undefined) out.client_secret = client.client_secret
  if (client.token_endpoint_auth_method !== undefined) out.token_endpoint_auth_method = client.token_endpoint_auth_method
  return out
}

/** 만료 30초 전부터 만료로 본다 */
export function isExpired(credentials: StoredCredentials, now = Date.now()): boolean {
  return credentials.expires_at !== undefined && credentials.expires_at - 30_000 <= now
}

/* 전체 흐름 */

/** login 대상: 보호 자원 메타데이터 → 인가 서버 메타데이터 · resource · scope */
export interface LoginTarget {
  serverUrl: string
  as: AuthorizationServerMetadata
  /** RFC 8707 resource */
  resource: string
  scope?: string
}

export interface DiscoverLoginOptions {
  serverUrl: string
  /** 서버 401 의 WWW-Authenticate (없으면 well-known 탐색) */
  challenge?: BearerChallenge
  /** 기본: challenge 의 scope → 보호 자원 메타데이터 scopes_supported → 생략 */
  scope?: string
  fetch?: Fetch
}

export async function discoverLoginTarget(options: DiscoverLoginOptions): Promise<LoginTarget> {
  const doFetch = options.fetch ?? fetch
  const prm = await discoverProtectedResource(options.serverUrl, options.challenge, doFetch)
  // 여러 인가 서버 중 첫 번째 (RFC 9728 7.6: 선택은 클라이언트 몫)
  const as = await discoverAuthorizationServer(prm.authorization_servers[0]!, doFetch)
  const resource = typeof prm.resource === "string" ? prm.resource : canonicalServerUrl(options.serverUrl)
  const scope =
    options.scope ??
    options.challenge?.scope ??
    (Array.isArray(prm.scopes_supported) && prm.scopes_supported.length > 0 ? prm.scopes_supported.join(" ") : undefined)
  return { serverUrl: options.serverUrl, as, resource, ...(scope !== undefined ? { scope } : {}) }
}

export interface AuthorizationCodeLoginOptions {
  clientId?: string
  /** 동적 등록 client_name. 기본 mext */
  clientName?: string
  /** loopback 포트. 기본 임의 */
  port?: number
  signal?: AbortSignal
  timeoutMs?: number
  fetch?: Fetch
  /** 인가 URL 준비됨 (브라우저 열기 · 안내 출력) */
  onAuthorizationUrl(url: string, loopback: { redirectUri: string; port: number }): void
  /**
   * 붙여넣은 redirect URL 의 query (stdin). loopback callback 과 먼저 온 쪽을 쓰고, 다른 쪽은 signal 로 중단.
   * undefined = 입력 끝 (loopback 만 대기)
   */
  readRedirect?(signal: AbortSignal): Promise<URLSearchParams | undefined>
}

/** authorization code + PKCE. redirect = loopback callback 또는 붙여넣은 URL. 둘 다 state · iss 검증 */
export async function authorizationCodeLogin(
  target: LoginTarget,
  options: AuthorizationCodeLoginOptions,
): Promise<StoredCredentials> {
  const doFetch = options.fetch ?? fetch
  const { as, resource, scope } = target
  const loopback = await startLoopback({
    ...(options.port !== undefined ? { port: options.port } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  })
  const pasteAbort = new AbortController()
  try {
    const client = await registerClient(
      as,
      {
        redirectUri: loopback.redirectUri,
        ...(options.clientId !== undefined ? { clientId: options.clientId } : {}),
        ...(options.clientName !== undefined ? { clientName: options.clientName } : {}),
        ...(scope !== undefined ? { scope } : {}),
      },
      doFetch,
    )
    const request = authorizationRequest(as, client, {
      redirectUri: loopback.redirectUri,
      resource,
      ...(scope !== undefined ? { scope } : {}),
    })
    options.onAuthorizationUrl(request.url, { redirectUri: loopback.redirectUri, port: loopback.port })
    const never = new Promise<never>(() => {})
    const pasted = options.readRedirect
      ? options.readRedirect(pasteAbort.signal).then((q) => q ?? never)
      : never
    const query = await Promise.race([loopback.callback, pasted])
    const code = authorizationCode(query, as, request.state)
    return await exchangeCode(
      { issuer: as.issuer, token_endpoint: as.token_endpoint, client, resource },
      { code, redirectUri: loopback.redirectUri, verifier: request.pkce.verifier },
      doFetch,
    )
  } finally {
    pasteAbort.abort()
    await loopback.close()
  }
}

/** 붙여넣은 redirect URL (또는 query 문자열) → query. code · error 가 없으면 undefined */
export function parseRedirectUrl(text: string): URLSearchParams | undefined {
  const trimmed = text.trim()
  if (trimmed === "") return undefined
  let query: URLSearchParams
  try {
    query = new URL(trimmed).searchParams
  } catch {
    if (!trimmed.includes("=")) return undefined
    query = new URLSearchParams(trimmed.replace(/^[^?]*\?/, ""))
  }
  return query.has("code") || query.has("error") ? query : undefined
}

/* device authorization grant (RFC 8628) */

export interface DeviceAuthorization {
  verification_uri: string
  verification_uri_complete?: string
  user_code: string
  /** 초 */
  expires_in: number
  /** polling 간격 (초). 기본 5 */
  interval: number
}

export interface DeviceLoginOptions {
  clientId?: string
  /** 동적 등록 client_name. 기본 mext */
  clientName?: string
  signal?: AbortSignal
  fetch?: Fetch
  /** polling 대기 (테스트 주입). 기본 setTimeout */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** 사용자 코드 준비됨 (안내 출력 · 브라우저 열기) */
  onDeviceCode(device: DeviceAuthorization): void
}

export async function deviceLogin(target: LoginTarget, options: DeviceLoginOptions): Promise<StoredCredentials> {
  const doFetch = options.fetch ?? fetch
  const sleep = options.sleep ?? ((ms: number, signal?: AbortSignal) => delay(ms, undefined, signal ? { signal } : {}))
  const { as, resource, scope } = target
  const endpoint = as.device_authorization_endpoint
  if (typeof endpoint !== "string") {
    throw new OAuthFlowError(
      `${as.issuer} does not support the device authorization grant (no device_authorization_endpoint in its metadata).`,
    )
  }
  const client = await registerClient(
    as,
    {
      ...(options.clientId !== undefined ? { clientId: options.clientId } : {}),
      ...(options.clientName !== undefined ? { clientName: options.clientName } : {}),
      ...(scope !== undefined ? { scope } : {}),
    },
    doFetch,
  )
  const body = new URLSearchParams({ resource })
  if (scope !== undefined) body.set("scope", scope)
  const headers = formHeaders()
  clientAuth(client, body, headers)
  const res = await doFetch(endpoint, { method: "POST", headers, body })
  const doc = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined
  if (
    !res.ok ||
    typeof doc?.device_code !== "string" ||
    typeof doc.user_code !== "string" ||
    typeof doc.verification_uri !== "string" ||
    typeof doc.expires_in !== "number"
  ) {
    throw new OAuthFlowError(`Device authorization request failed (HTTP ${res.status})${describeOAuthError(doc)}.`)
  }
  const device: DeviceAuthorization = {
    verification_uri: doc.verification_uri,
    user_code: doc.user_code,
    expires_in: doc.expires_in,
    interval: typeof doc.interval === "number" && doc.interval >= 0 ? doc.interval : 5,
  }
  if (typeof doc.verification_uri_complete === "string") device.verification_uri_complete = doc.verification_uri_complete
  const deviceCode = doc.device_code
  options.onDeviceCode(device)

  const context: TokenContext = { issuer: as.issuer, token_endpoint: as.token_endpoint, client, resource }
  const deadline = Date.now() + device.expires_in * 1000
  let interval = device.interval * 1000
  const expired = () => new OAuthFlowError("The device code expired before authorization. Run login again.")
  for (;;) {
    if (Date.now() >= deadline) throw expired()
    await sleep(interval, options.signal)
    const token = await postTokenEndpoint(context, { grant_type: DEVICE_CODE_GRANT, device_code: deviceCode }, doFetch)
    if (token.ok && typeof token.doc?.access_token === "string") {
      return credentialsFrom(context, token.doc as Record<string, unknown> & { access_token: string }, undefined)
    }
    const error = token.doc?.error
    if (error === "authorization_pending") continue
    if (error === "slow_down") {
      interval += 5000 // RFC 8628 3.5
      continue
    }
    if (error === "expired_token") throw expired()
    if (error === "access_denied") throw new OAuthFlowError("Authorization was denied.")
    throw new OAuthFlowError(`Token request failed (HTTP ${token.status})${describeOAuthError(token.doc)}.`)
  }
}

/* token revocation (RFC 7009) */

export interface RevokeResult {
  /** 인가 서버에 revocation_endpoint 가 있음 */
  supported: boolean
  /** 폐기 요청이 성공한 토큰 종류 (refresh_token → access_token 순서) */
  revoked: ("refresh_token" | "access_token")[]
  /** 실패 (메타데이터 조회 · 요청). 실패해도 저장분 삭제는 호출자가 진행 */
  errors: string[]
}

/** 저장된 OAuth 토큰 폐기. refresh token 먼저 (RFC 7009 2.1: 연결된 access token 도 무효화될 수 있음), 그다음 access token */
export async function revokeCredentials(credentials: StoredCredentials, options: { fetch?: Fetch } = {}): Promise<RevokeResult> {
  const doFetch = options.fetch ?? fetch
  const result: RevokeResult = { supported: false, revoked: [], errors: [] }
  if (credentials.issuer === undefined || credentials.client_id === undefined) return result
  let as: AuthorizationServerMetadata
  try {
    as = await discoverAuthorizationServer(credentials.issuer, doFetch)
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : String(error))
    return result
  }
  const endpoint = as.revocation_endpoint
  if (typeof endpoint !== "string") return result
  result.supported = true
  const client = storedClient(credentials, credentials.client_id)
  const tokens: [RevokeResult["revoked"][number], string | undefined][] = [
    ["refresh_token", credentials.refresh_token],
    ["access_token", credentials.access_token],
  ]
  for (const [hint, token] of tokens) {
    if (token === undefined || token === "") continue
    const body = new URLSearchParams({ token, token_type_hint: hint })
    const headers = formHeaders()
    clientAuth(client, body, headers)
    try {
      const res = await doFetch(endpoint, { method: "POST", headers, body })
      if (res.ok) {
        await res.body?.cancel().catch(() => {})
        result.revoked.push(hint)
      } else {
        const doc = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined
        result.errors.push(`${hint} revocation failed (HTTP ${res.status})${describeOAuthError(doc)}`)
      }
    } catch (error) {
      result.errors.push(`${hint} revocation failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return result
}

/** 이전 API: 탐색 + authorization code (loopback) */
export interface LoginOptions extends DiscoverLoginOptions, Omit<AuthorizationCodeLoginOptions, "fetch"> {}

export async function login(options: LoginOptions): Promise<StoredCredentials> {
  const target = await discoverLoginTarget(options)
  return authorizationCodeLogin(target, options)
}

/* 공통 */

async function getJson(url: string, doFetch: Fetch): Promise<Record<string, unknown> | undefined> {
  let res: Response
  try {
    res = await doFetch(url, { headers: { Accept: "application/json" } })
  } catch (error) {
    throw new OAuthFlowError(`Cannot reach ${url}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    return undefined
  }
  const doc = (await res.json().catch(() => undefined)) as unknown
  return typeof doc === "object" && doc !== null && !Array.isArray(doc) ? (doc as Record<string, unknown>) : undefined
}

function describeOAuthError(doc: Record<string, unknown> | undefined): string {
  if (typeof doc?.error !== "string") return ""
  return `: ${doc.error}${typeof doc.error_description === "string" ? ` (${doc.error_description})` : ""}`
}

function base64url(buf: Buffer): string {
  return buf.toString("base64url")
}
