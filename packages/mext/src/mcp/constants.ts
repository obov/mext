/** MCP 엔드포인트 경로 (POST 만) */
export const MCP_PATH = "/mcp"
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
