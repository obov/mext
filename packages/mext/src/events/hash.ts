import { createHash } from "node:crypto"

// 의존 없음 (Node 내장만): events.ts 경유로 CLI 번들에 들어간다 (manifest.ts 를 끌어오면 Zod 가 번들에 들어간다)

/** 키 정렬 JSON (배열 순서 유지, undefined 속성 생략 · 배열 안 undefined = null). 구독 인자 비교 · 이벤트 hash 의 기준 표현 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`)
    .join(",")}}`
}

/** 이벤트 내용 hash = sha256(canonical([name, payload])) (spec §11.3 G11: 같은 id 의 duplicate · conflict 판정) */
export function eventHash(name: string, payload: unknown): string {
  return createHash("sha256").update(canonicalJson([name, payload])).digest("hex")
}
