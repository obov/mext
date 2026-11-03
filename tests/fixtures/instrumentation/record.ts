/** instrumentation.ts · 명령어가 남기는 기록 (테스트가 읽는다) */
export const record = {
  registers: 0,
  /** 명령어 실행 시점의 registers */
  seenRegisters: [] as number[],
  errors: [] as { message: string; info: unknown }[],
}
