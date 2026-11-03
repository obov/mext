import { readFileSync } from "node:fs"

/** @obov/mext 버전 상수 (원격 클라이언트 clientInfo 등). 고객 CLI 번들이 package.json 을 읽지 않도록 상수 */
export const VERSION = "0.0.0"

let cached: string | undefined

/** 설치된 @obov/mext 의 package.json version (빌드 manifest 의 mextVersion · 시작 시 비교) */
export function mextVersion(): string {
  if (cached === undefined) {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string }
    cached = pkg.version ?? "0.0.0"
  }
  return cached
}
