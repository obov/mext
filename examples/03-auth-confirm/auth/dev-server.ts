import { createHash, randomBytes } from "node:crypto"
import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { fileURLToPath } from "node:url"
import { issueToken } from "./token.ts"

/**
 * 개발용 OAuth 2.1 인가 서버. 로그인 화면 없이 바로 승인한다 — 로컬 개발 · 테스트 전용.
 * RFC 8414 메타데이터 · 동적 클라이언트 등록 (RFC 7591) · authorize (PKCE S256 · iss) · token (authorization_code · refresh_token).
 * 실제 서비스는 mext.config.ts 의 oauth.authorizationServers 를 자신의 인가 서버로 바꾼다.
 */

export const SCOPES = ["notes:read", "notes:write"]

export interface DevAuthServer {
  issuer: string
  close(): Promise<void>
}

export interface DevAuthServerOptions {
  /** 기본 4000. 0 = 임의 포트 */
  port?: number
  /** 로그인한 사용자 (토큰 sub). 기본 "demo-user" */
  user?: string
}

export async function startDevAuthServer(options: DevAuthServerOptions = {}): Promise<DevAuthServer> {
  const user = options.user ?? "demo-user"
  const clients = new Map<string, string[]>()
  const codes = new Map<string, { clientId: string; redirectUri: string; challenge: string; resource: string; scope: string }>()
  const refreshTokens = new Map<string, { clientId: string; resource: string; scope: string }>()
  let issuer = ""

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(body))
  }
  const id = (prefix: string) => `${prefix}_${randomBytes(16).toString("base64url")}`
  const issue = (clientId: string, resource: string, scope: string) => {
    const refresh = id("rt")
    refreshTokens.set(refresh, { clientId, resource, scope })
    const access = issueToken({ sub: user, scope, aud: resource, issuer, expiresIn: 3600 })
    return { access_token: access, token_type: "Bearer", expires_in: 3600, refresh_token: refresh, scope }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", issuer)
    let body = ""
    for await (const chunk of req) body += chunk
    const form = Object.fromEntries(new URLSearchParams(body))

    if (url.pathname === "/.well-known/oauth-authorization-server") {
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
      const meta = JSON.parse(body) as { redirect_uris?: string[] }
      const clientId = id("client")
      clients.set(clientId, meta.redirect_uris ?? [])
      return send(res, 201, { ...meta, client_id: clientId, token_endpoint_auth_method: "none" })
    }
    if (url.pathname === "/authorize") {
      const p = url.searchParams
      const redirect = p.get("redirect_uri") ?? ""
      if (!clients.get(p.get("client_id") ?? "")?.includes(redirect) || p.get("code_challenge_method") !== "S256") {
        return send(res, 400, { error: "invalid_request" })
      }
      // 로그인 · 동의 화면 대신 바로 승인. 요청 scope 중 지원하는 것만 부여
      const scope = (p.get("scope") ?? SCOPES.join(" "))
        .split(" ")
        .filter((s) => SCOPES.includes(s))
        .join(" ")
      const code = id("code")
      codes.set(code, {
        clientId: p.get("client_id")!,
        redirectUri: redirect,
        challenge: p.get("code_challenge") ?? "",
        resource: p.get("resource") ?? "",
        scope,
      })
      const target = new URL(redirect)
      target.searchParams.set("code", code)
      target.searchParams.set("state", p.get("state") ?? "")
      target.searchParams.set("iss", issuer)
      res.writeHead(302, { Location: target.href }).end()
      return
    }
    if (url.pathname === "/token" && req.method === "POST") {
      if (form.grant_type === "authorization_code") {
        const c = codes.get(form.code ?? "")
        codes.delete(form.code ?? "")
        const challenge = createHash("sha256").update(form.code_verifier ?? "").digest("base64url")
        if (!c || c.clientId !== form.client_id || c.redirectUri !== form.redirect_uri || c.challenge !== challenge) {
          return send(res, 400, { error: "invalid_grant" })
        }
        if (c.resource !== (form.resource ?? "")) return send(res, 400, { error: "invalid_target" })
        return send(res, 200, issue(c.clientId, c.resource, c.scope))
      }
      if (form.grant_type === "refresh_token") {
        const r = refreshTokens.get(form.refresh_token ?? "")
        if (!r || r.clientId !== form.client_id) return send(res, 400, { error: "invalid_grant" })
        refreshTokens.delete(form.refresh_token!)
        return send(res, 200, issue(r.clientId, r.resource, r.scope))
      }
      return send(res, 400, { error: "unsupported_grant_type" })
    }
    send(res, 404, { error: "not_found" })
  })

  await new Promise<void>((resolve) => server.listen(options.port ?? 4000, "127.0.0.1", resolve))
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    issuer,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

// npm run auth-server  (node auth/dev-server.ts)
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = await startDevAuthServer({ port: Number(process.env.AUTH_PORT ?? 4000) })
  if (process.env.AUTH_ISSUER !== undefined && process.env.AUTH_ISSUER !== server.issuer) {
    process.stderr.write(`warning: AUTH_ISSUER=${process.env.AUTH_ISSUER} but this server is ${server.issuer}\n`)
  }
  process.stderr.write(`Dev authorization server (auto-approves logins) at ${server.issuer}\n`)
}
