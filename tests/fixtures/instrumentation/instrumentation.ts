import { setTimeout as sleep } from "node:timers/promises"
import { record } from "./record.ts"

// 비동기 register: 완료 전 명령어가 실행되지 않는지 확인
export async function register(): Promise<void> {
  await sleep(10)
  record.registers++
}

export function onCommandError(error: unknown, info: unknown): void {
  record.errors.push({ message: error instanceof Error ? error.message : String(error), info })
}
