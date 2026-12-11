import { VERSION } from "./version-constant.ts"

export { VERSION } from "./version-constant.ts"

/**
 * 설치된 @obov/mext 버전 (빌드 manifest 의 mextVersion · 시작 시 비교). = package.json version
 * (release-please 가 version-constant.ts 를 함께 올린다). 파일을 읽지 않는다: import.meta.url · fs 없는 런타임 (Workers)
 */
export function mextVersion(): string {
  return VERSION
}
