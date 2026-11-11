import { readFileSync } from "node:fs"

export { VERSION } from "./version-constant.ts"

let cached: string | undefined

/** 설치된 @obov/mext 의 package.json version (빌드 manifest 의 mextVersion · 시작 시 비교) */
export function mextVersion(): string {
  if (cached === undefined) {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string }
    cached = pkg.version ?? "0.0.0"
  }
  return cached
}
