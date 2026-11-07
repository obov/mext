/** 최적 문자열 정렬 (제한된 Damerau-Levenshtein) 거리 */
export function editDistance(a: string, b: string): number {
  const rows = a.length + 1
  const cols = b.length + 1
  const d: number[][] = Array.from({ length: rows }, (_, i) => {
    const row = Array.from({ length: cols }, () => 0)
    row[0] = i
    return row
  })
  for (let j = 0; j < cols; j++) d[0]![j] = j
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2]![j - 2]! + 1)
      d[i]![j] = v
    }
  }
  return d[a.length]![b.length]!
}

/**
 * 후보 중 query 와 가까운 것 (가까운 순 · 같은 거리는 이름 순).
 * 후보는 [비교할 이름, 돌려줄 값]. 같은 값은 한 번만.
 */
export function closest(query: string, candidates: Iterable<readonly [string, string]>, limit = 3): string[] {
  const q = query.toLowerCase()
  const threshold = Math.max(2, Math.floor(q.length / 3))
  const best = new Map<string, number>()
  for (const [name, value] of candidates) {
    const n = name.toLowerCase()
    const distance = editDistance(q, n)
    if (distance > threshold) continue
    const prev = best.get(value)
    if (prev === undefined || distance < prev) best.set(value, distance)
  }
  return [...best]
    .sort((x, y) => x[1] - y[1] || (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))
    .slice(0, limit)
    .map(([value]) => value)
}
