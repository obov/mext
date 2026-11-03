/** MCP 엔드포인트 경로 (POST 만) */
export const MCP_PATH = "/mcp"
export const DEFAULT_HOST = "127.0.0.1"
export const DEFAULT_PORT = 3100

/**
 * server/discover · tools/call 결과 _meta 의 현재 manifestHash 키 (스키마 drift 감지, §5).
 * 고객 CLI 번들도 import (의존 없는 모듈)
 */
export const MANIFEST_HASH_META_KEY = "dev.mext/manifestHash"
