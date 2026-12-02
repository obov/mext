/**
 * @obov/mext 버전 상수 (원격 클라이언트 clientInfo 등). 고객 CLI 번들이 package.json 을 읽지 않도록 상수.
 * Node 내장 모듈을 import 하지 않는다: 브라우저 번들 (@obov/mext/client) 이 이 모듈을 거친다
 */
export const VERSION = "0.11.0" // x-release-please-version
