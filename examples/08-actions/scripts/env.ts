import { homedir } from "node:os"
import { join } from "node:path"
import { DEMO_ENV } from "../demo-tokens.ts"

/** 이 예제 폴더 */
export const PROJECT = join(import.meta.dirname, "..")
/** 저장소의 mext CLI 원본 (--conditions=src 로 실행). 도입 프로젝트 = node_modules/.bin/mext */
export const MEXT_BIN = join(PROJECT, "../../packages/mext/src/cli/bin.ts")
/** Happy 봇 plugin (private workspace 패키지, specs/inspector.md §7.1) */
export const HAPPY_PLUGIN = join(PROJECT, "../../packages/mext-agent-happy/src/index.ts")

/** 이 저장소의 검증에 쓰는 테스트 봇. 다른 봇 = MEXT_HAPPY_AGENT_ID */
const DEFAULT_HAPPY_AGENT_ID = "ocf6lu0of3w8jha71v5cuyi4"

export const DEV_PORT_ENV = "ACTIONS_DEV_PORT"
export const UI_PORT_ENV = "ACTIONS_UI_PORT"
/** 봇 폴더의 mcp.toml 이 가리키는 포트. 바꾸면 봇 쪽 등록도 바꿔야 한다 */
export const DEFAULT_DEV_PORT = 3210
export const DEFAULT_UI_PORT = 4747

/**
 * 데모 환경변수: 프로필의 토큰 (demo-tokens.ts 의 공개 값) + Happy plugin 연결 정보 (기본값).
 * 이미 설정된 값은 그대로 둔다 (덮어쓰지 않는다)
 */
export function demoEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const happyDir = join(homedir(), ".happy", "agent")
  const defaults: Record<string, string> = {
    ...DEMO_ENV,
    MEXT_HAPPY_AGENT_ID: DEFAULT_HAPPY_AGENT_ID,
    // Happy 데몬 (standalone) 의 Unix socket · 토큰 파일. 경로만 넘긴다 (토큰 값은 plugin 이 요청할 때 파일에서 읽는다)
    MEXT_HAPPY_SOCKET: join(happyDir, "server.sock"),
    MEXT_HAPPY_TOKEN_FILE: join(happyDir, "token"),
  }
  const env: NodeJS.ProcessEnv = { ...base }
  for (const [name, value] of Object.entries(defaults)) {
    if (env[name] === undefined || env[name] === "") env[name] = value
  }
  return env
}

/** mext CLI 를 실행할 인자 (node · bun 공통) */
export function mextArgv(args: readonly string[]): string[] {
  return ["--conditions=src", MEXT_BIN, ...args]
}
