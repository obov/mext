import type { CommandErrorInfo } from "@obov/mext"

/**
 * instrumentation.ts (프로젝트 루트, 선택). Next.js instrumentation.ts 와 같은 역할.
 * mext dev (서버 자식마다) · mext start · mext run (로컬) · --stdio 프로세스에서 register() 1회, 설정 · 명령어 import 전.
 * mext build 가 .mext/instrumentation.js 로 번들한다.
 *
 * OpenTelemetry SDK 는 register() 에서 시작한다. @opentelemetry/api 가 설치되어 있으면 mext 가 명령어 실행마다
 * span "mext.command <id>" (mext.command.id · mext.transport · mext.principal.kind) 를 만든다.
 *
 *   import { registerOTel } from "@vercel/otel"
 *   export function register() { registerOTel({ serviceName: "reports" }) }
 *
 *   import { NodeSDK } from "@opentelemetry/sdk-node"
 *   export function register() { new NodeSDK({ serviceName: "reports" }).start() }
 *
 * 이 예제는 SDK 의존성 없이 stderr 줄만 쓴다 (stdio 의 stdout 은 MCP 메시지 전용).
 */
export function register(): void {
  console.error("instrumentation: register()")
}

/** 핸들러 예외 (응답 EXECUTION_ERROR). 검증 · 권한 오류 · 취소는 오지 않는다. 오류 추적 (Sentry 등) 연결 위치 */
export function onCommandError(error: unknown, info: CommandErrorInfo): void {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`instrumentation: onCommandError ${info.command} (${info.transport}, ${info.principal.kind}): ${message}`)
}
