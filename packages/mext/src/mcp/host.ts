/**
 * loopback 판정 · Host 허용 목록 (§6 보안). mcp/http.ts (Origin · Host 검사) · config.ts (allowedHosts 형식 검사) 가 공유.
 * Node 내장 모듈 · SDK import 없음
 */

export const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"])

/** allowedOrigins · allowedHosts 의 loopback 항목 */
export const LOOPBACK_ENTRY = "loopback"

/** Host 값 → 소문자 hostname (끝 "." 제거) · port (없으면 ""). 형식 오류 = undefined */
function parseHost(value: string): { hostname: string; port: string } | undefined {
  if (value === "" || /[\s/?#@\\]/.test(value)) return undefined
  let url: URL
  try {
    url = new URL(`http://${value}`)
  } catch {
    return undefined
  }
  // URL 이 기본 포트 (80) 를 지우므로 원문의 포트를 쓴다
  const port = /:(\d+)$/.exec(value)?.[1] ?? ""
  return { hostname: url.hostname.replace(/\.$/, ""), port }
}

/** server.allowedOrigins: 목록 또는 요청마다 부르는 판정 함수 (true 만 통과) */
export type AllowedOrigins = string[] | ((origin: string) => boolean | Promise<boolean>)

/** server.allowedHosts: 목록 또는 요청마다 부르는 판정 함수 (Host 원문, true 만 통과) */
export type AllowedHosts = string[] | ((host: string) => boolean | Promise<boolean>)

/** 함수 형태 판정. await 결과가 true 일 때만 통과, 예외 · reject = false + report (fail closed) */
export async function allowedByFunction(
  fn: (value: string) => boolean | Promise<boolean>,
  value: string,
  report: (error: unknown) => void,
): Promise<boolean> {
  try {
    return (await fn(value)) === true
  } catch (error) {
    report(error)
    return false
  }
}

/** allowedHosts 항목 형식 문제. 없으면 undefined (config 검사) */
export function allowedHostProblem(entry: unknown): string | undefined {
  if (entry === "*" || entry === LOOPBACK_ENTRY) return undefined
  if (typeof entry !== "string" || parseHost(entry) === undefined) return `invalid host ${JSON.stringify(entry)}`
  return undefined
}

/**
 * Host 허용 여부 (server.allowedHosts). "*" = 전체, "loopback" = loopback 호스트 (포트 무관),
 * 포트 없는 항목 = 그 호스트의 모든 포트, 포트 있는 항목 = 그 포트만. 대소문자 · 끝 "." 무시. 형식 오류 = false
 */
export function hostAllowed(host: string, allowed: readonly string[]): boolean {
  if (allowed.includes("*")) return true
  const actual = parseHost(host)
  if (actual === undefined) return false
  if (LOOPBACK_HOSTNAMES.has(actual.hostname) && allowed.includes(LOOPBACK_ENTRY)) return true
  return allowed.some((entry) => {
    const expected = entry === LOOPBACK_ENTRY ? undefined : parseHost(entry)
    return expected !== undefined && expected.hostname === actual.hostname && (expected.port === "" || expected.port === actual.port)
  })
}
