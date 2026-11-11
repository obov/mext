import { isExposedOn, type Surface } from "./caller.ts"
import { filterRegistry, type Registry } from "./registry.ts"

/**
 * 표면별 노출 (defineCommand expose, spec §4) 의 Registry 보기.
 * 숨긴 명령어 = 그 표면에서 없는 명령어: 보기에는 명령어 · 별칭 · (남은 명령어가 없는) 네임스페이스가 없다.
 * help · tools/list · UNKNOWN_COMMAND (suggested · usage) · invoke 가 모두 보기를 쓰므로 없는 ID 와 구분되지 않는다.
 * 판정 입력 = 서버가 정한 표면 (surfaceOf(principal, transport)) 만
 */

const rules = new WeakMap<Registry, boolean>()
const views = new WeakMap<Registry, Map<string, Registry>>()

/** expose 를 쓰는 명령어가 하나라도 있는지. false = 표면과 무관하게 같은 목록 (보기 = 원본) */
export function hasExposure(registry: Registry): boolean {
  let value = rules.get(registry)
  if (value === undefined) {
    value = false
    for (const entry of registry.commands.values()) {
      if (entry.command.expose !== undefined) {
        value = true
        break
      }
    }
    rules.set(registry, value)
  }
  return value
}

/**
 * surface 에서 보이는 Registry. 숨길 명령어가 없으면 registry 그대로 (같은 객체).
 * 같은 숨김 집합 = 같은 보기 객체 (도구 목록 · manifestHash 를 보기별로 1회 계산할 수 있다)
 */
export function exposedRegistry(registry: Registry, surface: Surface): Registry {
  if (!hasExposure(registry)) return registry
  const hidden: string[] = []
  for (const entry of registry.commands.values()) {
    if (!isExposedOn(entry.command.expose, surface)) hidden.push(entry.id)
  }
  if (hidden.length === 0) return registry
  let cache = views.get(registry)
  if (!cache) views.set(registry, (cache = new Map()))
  const key = hidden.join("\n")
  let view = cache.get(key)
  if (!view) {
    const set = new Set(hidden)
    view = filterRegistry(registry, (entry) => !set.has(entry.id))
    cache.set(key, view)
  }
  return view
}
