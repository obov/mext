import { createHmac, timingSafeEqual } from "node:crypto"

/**
 * 개발용 access token = HS256 JWT (공유 비밀).
 * 실제 서비스는 인가 서버 (Auth0 · Keycloak · Cognito 등) 가 발급한 JWT 를 그 서버의 JWKS 로 검증한다.
 */

export const DEFAULT_ISSUER = "http://127.0.0.1:4000"

/** 인가 서버 issuer. mext.config.ts 의 oauth.authorizationServers · 토큰 iss */
export function authIssuer(): string {
  return process.env.AUTH_ISSUER ?? DEFAULT_ISSUER
}

function secret(): string {
  return process.env.AUTH_SECRET ?? "dev-only-secret-change-me"
}

export interface TokenClaims {
  iss: string
  sub: string
  /** 공백 구분 scopes */
  scope: string
  aud?: string
  iat: number
  exp: number
}

export interface IssueOptions {
  sub: string
  scope: string
  aud?: string
  issuer?: string
  /** 기본 3600 */
  expiresIn?: number
}

export function issueToken(options: IssueOptions): string {
  const iat = Math.floor(Date.now() / 1000)
  const claims: TokenClaims = {
    iss: options.issuer ?? authIssuer(),
    sub: options.sub,
    scope: options.scope,
    ...(options.aud !== undefined ? { aud: options.aud } : {}),
    iat,
    exp: iat + (options.expiresIn ?? 3600),
  }
  const head = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }))
  const body = b64(JSON.stringify(claims))
  return `${head}.${body}.${sign(`${head}.${body}`)}`
}

/** 서명 · 만료 · issuer 검증. 실패 = undefined */
export function verifyToken(token: string): TokenClaims | undefined {
  const [head, body, signature] = token.split(".")
  if (head === undefined || body === undefined || signature === undefined) return undefined
  const expected = Buffer.from(sign(`${head}.${body}`))
  const actual = Buffer.from(signature)
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return undefined
  let claims: TokenClaims
  try {
    if ((JSON.parse(unb64(head)) as { alg?: string }).alg !== "HS256") return undefined
    claims = JSON.parse(unb64(body)) as TokenClaims
  } catch {
    return undefined
  }
  if (typeof claims.sub !== "string" || typeof claims.scope !== "string") return undefined
  if (claims.iss !== authIssuer() || !(claims.exp > Date.now() / 1000)) return undefined
  return claims
}

function sign(data: string): string {
  return createHmac("sha256", secret()).update(data).digest("base64url")
}

const b64 = (s: string): string => Buffer.from(s).toString("base64url")
const unb64 = (s: string): string => Buffer.from(s, "base64url").toString("utf8")
