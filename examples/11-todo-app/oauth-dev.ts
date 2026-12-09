import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { oauthSettings, signToken } from "./oauth-token.ts"

/**
 * 실측 전용 OAuth 2.1 인가 서버 (README L7 'OAuth 실측'). 사용자 2명 (alice · bob) 중 하나를 고르고 접속 암호를 넣으면 승인한다.
 * RFC 8414 메타데이터 · 동적 클라이언트 등록 (RFC 7591) · authorize (PKCE S256 · iss) · token (authorization_code · refresh_token).
 * 실제 서비스용이 아니다: 사용자 · 토큰 · 클라이언트 = 프로세스 메모리. 실측이 끝나면 터널과 함께 끈다.
 *
 *   TODO_OAUTH_ISSUER=https://<공개 호스트> TODO_OAUTH_SECRET=<32자 이상> TODO_OAUTH_PASSPHRASE=<접속 암호> node oauth-dev.ts
 *   TODO_OAUTH_PORT (기본 4100) · TODO_OAUTH_TOKEN_TTL (access token 초, 기본 300)
 *   관리 (loopback 전용 포트 TODO_OAUTH_ADMIN_PORT, 기본 4101, 터널에 연결하지 않는다):
 *     POST /revoke?user=bob = refresh token 폐기 + 새 발급 거부 (권한 철회) · POST /restore?user=bob · GET /state
 * 기록 (stderr) = 발급 · 갱신 · 거부 사건만. 토큰 · 암호 · code 는 남기지 않는다
 */

const USERS = ["alice", "bob"] as const
const SCOPES = ["todos:write"]

const settings = oauthSettings(process.env)
const passphrase = process.env.TODO_OAUTH_PASSPHRASE
if (settings === undefined || passphrase === undefined || passphrase.length < 12) {
  process.stderr.write("oauth-dev: TODO_OAUTH_ISSUER · TODO_OAUTH_SECRET (32자 이상) · TODO_OAUTH_PASSPHRASE (12자 이상) 가 필요하다\n")
  process.exit(1)
}
const { issuer, secret } = settings
const ttl = Number(process.env.TODO_OAUTH_TOKEN_TTL ?? 300)

const clients = new Map<string, string[]>()
const codes = new Map<string, { clientId: string; redirectUri: string; challenge: string; resource: string; scope: string; user: string; expires: number }>()
const refreshTokens = new Map<string, { clientId: string; resource: string; scope: string; user: string }>()
const revoked = new Set<string>()
let failures = 0

const log = (message: string) => process.stderr.write(`${new Date().toISOString()} oauth-dev: ${message}\n`)
const id = (prefix: string) => `${prefix}_${randomBytes(24).toString("base64url")}`
const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(body))
}
const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const sameText = (a: string, b: string) => {
  const x = createHash("sha256").update(a).digest()
  const y = createHash("sha256").update(b).digest()
  return timingSafeEqual(x, y)
}
async function readBody(req: IncomingMessage): Promise<string> {
  let body = ""
  for await (const chunk of req) {
    body += chunk
    if (body.length > 64 * 1024) throw new Error("body too large")
  }
  return body
}

function issue(clientId: string, resource: string, scope: string, user: string) {
  const refresh = id("rt")
  refreshTokens.set(refresh, { clientId, resource, scope, user })
  const iat = Math.floor(Date.now() / 1000)
  const access = signToken({ iss: issuer, sub: user, scope, ...(resource !== "" ? { aud: resource } : {}), iat, exp: iat + ttl }, secret)
  return { access_token: access, token_type: "Bearer", expires_in: ttl, refresh_token: refresh, scope }
}

function authorizeParams(p: URLSearchParams): { error: string } | Record<string, string> {
  const redirect = p.get("redirect_uri") ?? ""
  const clientId = p.get("client_id") ?? ""
  if (!clients.get(clientId)?.includes(redirect)) return { error: "unknown client or redirect_uri" }
  if (p.get("response_type") !== "code" || p.get("code_challenge_method") !== "S256" || !p.get("code_challenge")) return { error: "PKCE S256 required" }
  const scope = (p.get("scope") ?? SCOPES.join(" "))
    .split(" ")
    .filter((s) => SCOPES.includes(s))
    .join(" ")
  return {
    client_id: clientId,
    redirect_uri: redirect,
    code_challenge: p.get("code_challenge")!,
    resource: p.get("resource") ?? "",
    scope: scope || SCOPES.join(" "),
    state: p.get("state") ?? "",
  }
}

function loginPage(params: Record<string, string>, message = ""): string {
  const hidden = Object.entries(params)
    .map(([k, v]) => `<input type="hidden" name="${escape(k)}" value="${escape(v)}">`)
    .join("")
  const options = USERS.map((u) => `<label><input type="radio" name="user" value="${u}" required> ${u}</label>`).join("<br>")
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>mext T9 login</title>
<body style="font-family:system-ui;max-width:420px;margin:48px auto;padding:0 16px">
<h1 style="font-size:20px">mext T9 실측 로그인</h1><p>실측 전용 인가 서버. 사용자를 고르고 접속 암호를 넣는다.</p>
${message ? `<p style="color:#c00">${escape(message)}</p>` : ""}
<form method="post" action="/authorize">${hidden}${options}<br><br>
<input type="password" name="passphrase" placeholder="접속 암호" required autocomplete="off" style="width:100%;padding:8px"><br><br>
<button type="submit" style="padding:8px 16px">승인</button></form></body>`
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", issuer)
    const body = req.method === "POST" ? await readBody(req) : ""

    if (url.pathname === "/.well-known/oauth-authorization-server" || url.pathname === "/.well-known/openid-configuration") {
      return send(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        scopes_supported: SCOPES,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        authorization_response_iss_parameter_supported: true,
      })
    }
    if (url.pathname === "/register" && req.method === "POST") {
      const meta = JSON.parse(body) as { redirect_uris?: unknown; client_name?: unknown }
      const uris = Array.isArray(meta.redirect_uris) ? meta.redirect_uris.filter((u): u is string => typeof u === "string" && u.startsWith("https://")) : []
      if (uris.length === 0) return send(res, 400, { error: "invalid_redirect_uri" })
      const clientId = id("client")
      clients.set(clientId, uris)
      log(`registered client (${typeof meta.client_name === "string" ? meta.client_name.slice(0, 60) : "unnamed"})`)
      return send(res, 201, { ...meta, redirect_uris: uris, client_id: clientId, token_endpoint_auth_method: "none" })
    }
    if (url.pathname === "/authorize" && req.method === "GET") {
      const params = authorizeParams(url.searchParams)
      if ("error" in params) return send(res, 400, { error: "invalid_request", error_description: params.error })
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(loginPage(params))
      return
    }
    if (url.pathname === "/authorize" && req.method === "POST") {
      const form = new URLSearchParams(body)
      const params = authorizeParams(new URLSearchParams({ ...Object.fromEntries(form), response_type: "code", code_challenge_method: "S256" }))
      if ("error" in params) return send(res, 400, { error: "invalid_request", error_description: params.error })
      if (failures >= 20) return send(res, 429, { error: "too_many_attempts" })
      const user = form.get("user") ?? ""
      if (!sameText(form.get("passphrase") ?? "", passphrase!)) {
        failures += 1
        log(`login rejected (wrong passphrase, ${failures}/20)`)
        res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" }).end(loginPage(params, "접속 암호가 틀렸다"))
        return
      }
      if (!(USERS as readonly string[]).includes(user)) return send(res, 400, { error: "invalid_request", error_description: "unknown user" })
      if (revoked.has(user)) {
        log(`login rejected (${user} revoked)`)
        res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" }).end(loginPage(params, `${user} 는 권한이 철회됐다`))
        return
      }
      const code = id("code")
      codes.set(code, { clientId: params.client_id!, redirectUri: params.redirect_uri!, challenge: params.code_challenge!, resource: params.resource!, scope: params.scope!, user, expires: Date.now() + 60_000 })
      log(`login ${user}`)
      const target = new URL(params.redirect_uri!)
      target.searchParams.set("code", code)
      target.searchParams.set("state", params.state!)
      target.searchParams.set("iss", issuer)
      res.writeHead(302, { Location: target.href }).end()
      return
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const form = Object.fromEntries(new URLSearchParams(body))
      if (form.grant_type === "authorization_code") {
        const c = codes.get(form.code ?? "")
        codes.delete(form.code ?? "")
        const challenge = createHash("sha256").update(form.code_verifier ?? "").digest("base64url")
        if (!c || c.expires < Date.now() || c.clientId !== form.client_id || c.redirectUri !== form.redirect_uri || c.challenge !== challenge) {
          log("token rejected (invalid code)")
          return send(res, 400, { error: "invalid_grant" })
        }
        log(`token issued for ${c.user} (authorization_code, ttl ${ttl}s)`)
        return send(res, 200, issue(c.clientId, c.resource, c.scope, c.user))
      }
      if (form.grant_type === "refresh_token") {
        const r = refreshTokens.get(form.refresh_token ?? "")
        if (!r || r.clientId !== form.client_id || revoked.has(r.user)) {
          log(`refresh rejected (${r === undefined ? "unknown token" : revoked.has(r.user) ? `${r.user} revoked` : "client mismatch"})`)
          return send(res, 400, { error: "invalid_grant" })
        }
        refreshTokens.delete(form.refresh_token!)
        log(`token refreshed for ${r.user}`)
        return send(res, 200, issue(r.clientId, r.resource, r.scope, r.user))
      }
      return send(res, 400, { error: "unsupported_grant_type" })
    }
    send(res, 404, { error: "not_found" })
  } catch (error) {
    log(`error ${error instanceof Error ? error.message : "unknown"}`)
    if (!res.headersSent) send(res, 400, { error: "invalid_request" })
  }
})

const admin = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1")
  const user = url.searchParams.get("user") ?? ""
  if (req.method === "POST" && url.pathname === "/revoke" && (USERS as readonly string[]).includes(user)) {
    revoked.add(user)
    let dropped = 0
    for (const [token, r] of refreshTokens) {
      if (r.user !== user) continue
      refreshTokens.delete(token)
      dropped += 1
    }
    log(`revoked ${user} (refresh tokens dropped: ${dropped})`)
    return send(res, 200, { revoked: [...revoked], dropped })
  }
  if (req.method === "POST" && url.pathname === "/restore" && (USERS as readonly string[]).includes(user)) {
    revoked.delete(user)
    log(`restored ${user}`)
    return send(res, 200, { revoked: [...revoked] })
  }
  if (req.method === "GET" && url.pathname === "/state") {
    const perUser = Object.fromEntries(USERS.map((u) => [u, [...refreshTokens.values()].filter((r) => r.user === u).length]))
    return send(res, 200, { clients: clients.size, refreshTokens: perUser, revoked: [...revoked], ttl })
  }
  send(res, 404, { error: "not_found" })
})

const port = Number(process.env.TODO_OAUTH_PORT ?? 4100)
const adminPort = Number(process.env.TODO_OAUTH_ADMIN_PORT ?? 4101)
server.listen(port, "127.0.0.1", () => log(`listening on http://127.0.0.1:${port} (issuer ${issuer}, access token ${ttl}s)`))
admin.listen(adminPort, "127.0.0.1", () => log(`admin on http://127.0.0.1:${adminPort} (loopback only)`))
