/** 여러 명령어가 공유 → chunks/ */
export function label(kind: string, value: string): string {
  return `${kind}:${value}`
}
