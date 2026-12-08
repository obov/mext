import { createHash } from "node:crypto"

/** 키 정렬 JSON (undefined 값 키 제외). 구독 인자 비교 · 이벤트 hash 의 기준 표현 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
}

/** 이벤트 내용 hash = sha256(canonical(name, payload)) (spec §11.3 G11: 같은 id 의 duplicate · conflict 판정) */
export function eventHash(name: string, payload: unknown): string {
  return createHash("sha256").update(canonicalJson([name, payload])).digest("hex")
}
