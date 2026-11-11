/** 기대와 실제의 일부 비교 (specs/inspector.md §4 expect). 시나리오 · 에이전트 단계가 같이 쓴다 */

export interface Failure {
  /** 다른 곳 (ok · value.status · error.code · commands.hidden · input · save.<변수> · audit.<n> · none.<n> · agent) */
  path: string
  expected: unknown
  actual: unknown
}

/** 일부 비교: 객체 = 적은 키만 (재귀) · 배열 = 길이와 각 요소 · 그 외 = 같은 값 */
export function partial(expected: unknown, actual: unknown, path: string, failures: Failure[]): void {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return void failures.push({ path, expected, actual })
    if (actual.length !== expected.length) return void failures.push({ path: `${path}.length`, expected: expected.length, actual: actual.length })
    expected.forEach((item, i) => partial(item, actual[i], `${path}.${i}`, failures))
    return
  }
  if (isRecord(expected)) {
    if (!isRecord(actual)) return void failures.push({ path, expected, actual })
    for (const [key, value] of Object.entries(expected)) partial(value, actual[key], `${path}.${key}`, failures)
    return
  }
  if (!Object.is(expected, actual)) failures.push({ path, expected, actual })
}

/** 일부 비교가 통과하는가 */
export function matches(expected: unknown, actual: unknown): boolean {
  const failures: Failure[] = []
  partial(expected, actual, "", failures)
  return failures.length === 0
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
