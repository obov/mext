/** MCP 엔드포인트 경로 (POST 만) */
export const MCP_PATH = "/mcp"
/** 루트 메타 경로 (specs/http.md §9). meta 설정 여부와 무관하게 mext 가 예약한다 */
export const META_PATH = "/.well-known/mext"
/** RFC 9728 보호 자원 메타데이터 well-known 경로. 접두 전체 (/mcp 삽입형 포함) 를 예약한다 */
export const PROTECTED_RESOURCE_PREFIX = "/.well-known/oauth-protected-resource"

/** RFC 8414 인가 서버 메타데이터 well-known 경로. oauth.authorizationServerMetadata 가 있을 때만 mext 가 응답한다 (예약은 설정에 따라, oauth-metadata.ts) */
export const OAUTH_AUTHORIZATION_SERVER_PREFIX = "/.well-known/oauth-authorization-server"

/**
 * routes/ 가 쓸 수 없는 경로 (§12.4 충돌). mext 가 직접 응답하므로 route 가 있어도 닿지 않는다 → 빌드 오류 ROUTE_CONFLICT.
 * 새 mext 소유 경로 (예: 인가 서버 메타데이터) = 여기에 한 줄 더한다.
 * exact = 정확히 이 경로 · prefix = 이 경로로 시작하는 모든 경로. 동적 세그먼트 ([name]) 는 exact 와 세그먼트 단위로 비교한다
 */
export interface ReservedRoutePath {
  path: string
  prefix: boolean
  label: string
  /** 해결 안내 (기본 "Rename or move the route") */
  hint?: string
}
export const RESERVED_ROUTE_PATHS: readonly ReservedRoutePath[] = [
  { path: MCP_PATH, prefix: false, label: "the MCP endpoint" },
  { path: PROTECTED_RESOURCE_PREFIX, prefix: true, label: "the protected resource metadata (oauth)" },
  { path: `${PROTECTED_RESOURCE_PREFIX}${MCP_PATH}`, prefix: false, label: "the protected resource metadata (oauth)" },
  { path: META_PATH, prefix: false, label: "the root metadata (meta)" },
]
export const DEFAULT_HOST = "127.0.0.1"
export const DEFAULT_PORT = 3100
/** 요청 본문 상한 기본값 (SDK 기본과 같음, 4 MiB). server.maxBodyBytes 로 바꾼다 */
export const MAX_BODY_BYTES = 4 * 1024 * 1024

/**
 * server/discover · tools/call 결과 _meta 의 현재 manifestHash 키 (스키마 drift 감지, §5).
 * 고객 CLI 번들도 import (의존 없는 모듈)
 */
export const MANIFEST_HASH_META_KEY = "dev.mext/manifestHash"

/** server/discover 결과 _meta 의 도구 노출 방식 (execute · split · command). 원격 CLI 범용 형태가 호출 방식을 고른다 (§12.2) */
export const TOOLS_META_KEY = "dev.mext/tools"

/**
 * tools/call 요청 params._meta 의 확인 표시 키 (§4 승인). 값 = { confirmed: true }.
 * client 방식 표면 (mext.config.ts approval.surfaces) + 서버가 정한 행위자 human 일 때만 인정한다
 */
export const APPROVAL_META_KEY = "dev.mext/approval"

/** command 노출 도구의 tools/list _meta: 명령어 메타데이터 (aliases · 안전성 · scopes · positional · examples) */
export const COMMAND_META_KEY = "dev.mext/command"
