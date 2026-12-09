import { createHmac, timingSafeEqual } from "node:crypto"

/**
 * 실측 전용 OAuth access token (README L7 'OAuth 실측'). HS256 JWT, 공유 비밀 = TODO_OAUTH_SECRET.
 * 발급 = oauth-dev.ts (개발용 인가 서버), 검증 = mext.config.ts auth. 실제 서비스는 인가 서버의 JWKS 로 검증한다.
 */

export interface OAuthClaims {
  iss: string
  sub: string
  /** 공백 구분 scopes */
  scope: string
  aud?: string
  iat: number
  exp: number
}

/** TODO_OAUTH_ISSUER · TODO_OAUTH_SECRET 둘 다 있을 때만 켜진다 */
export function oauthSettings(env: Record<string, string | undefined>): { issuer: string; secret: string } | undefined {
  const issuer = env.TODO_OAUTH_ISSUER
  const secret = env.TODO_OAUTH_SECRET
  if (issuer === undefined || secret === undefined) return undefined
  if (secret.length < 32) throw new TypeError("TODO_OAUTH_SECRET must be at least 32 characters")
  return { issuer: issuer.replace(/\/$/, ""), secret }
}

export function signToken(claims: OAuthClaims, secret: string): string {
  const head = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }))
  const body = b64(JSON.stringify(claims))
  return `${head}.${body}.${sign(`${head}.${body}`, secret)}`
}

/** 서명 · 만료 · issuer 검증. 실패 = undefined */
export function verifyToken(token: string, settings: { issuer: string; secret: string }): OAuthClaims | undefined {
  const [head, body, signature] = token.split(".")
  if (head === undefined || body === undefined || signature === undefined) return undefined
  const expected = Buffer.from(sign(`${head}.${body}`, settings.secret))
  const actual = Buffer.from(signature)
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return undefined
  let claims: OAuthClaims
  try {
    if ((JSON.parse(unb64(head)) as { alg?: string }).alg !== "HS256") return undefined
    claims = JSON.parse(unb64(body)) as OAuthClaims
  } catch {
    return undefined
  }
  if (typeof claims.sub !== "string" || typeof claims.scope !== "string") return undefined
  if (claims.iss !== settings.issuer || !(claims.exp > Date.now() / 1000)) return undefined
  return claims
}

const sign = (data: string, secret: string): string => createHmac("sha256", secret).update(data).digest("base64url")
const b64 = (s: string): string => Buffer.from(s).toString("base64url")
const unb64 = (s: string): string => Buffer.from(s, "base64url").toString("utf8")
