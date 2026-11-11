import type { AuditConfig, AuditEvent } from "../audit.ts"
import type { Command, CommandAudit } from "../command.ts"
import type { RegisteredCommand, Registry } from "../registry.ts"

/**
 * mext dev 의 감사 tap, 서버 자식 쪽 (spec §10 감사 tap). cli/dev-server.ts 만 import 한다:
 * mext start · handler.js · 로컬 bin · 고객 CLI · mext dev --stdio 에는 이 코드 경로가 없다.
 *
 * 프로젝트 audit 설정을 감싸 모든 호출의 이벤트를 emit 으로 넘긴다 (readOnly · 숨긴 명령어 호출 시도 포함).
 * 프로젝트가 관찰하는 동작은 tap 이 없을 때와 같다: 프로젝트 sink 는 자기 설정 (includeReadOnly · includeHidden) 이
 * 기록했을 이벤트만 같은 인자로 받고, onerror 는 그 이벤트에서 난 예외만 받는다
 */

export interface TappedAudit<R extends Registry> {
  registry: R
  audit: AuditConfig
}

/**
 * emit = 이벤트 사본 (JSON 값) 전달. 예외는 삼키고 반환값을 기다리지 않는다.
 * registry = 프로젝트가 기록하지 않는 호출 (설정 없음 · readOnly 인데 includeReadOnly 아님) 의 명령어만
 * audit 함수 (target · summary · input) 를 예외를 삼키는 래퍼로 바꾼 사본: 그 예외가 프로젝트 onerror 로 가지 않게
 */
export function tapAudit<R extends Registry>(registry: R, project: AuditConfig | undefined, emit: (event: AuditEvent) => void): TappedAudit<R> {
  /** 프로젝트 설정이 이 이벤트를 기록했을지 (audit.ts startAudit · auditHidden 과 같은 조건) */
  const recorded = (event: AuditEvent): boolean => {
    if (!project) return false
    if (event.outcome === "hidden") return project.includeHidden === true
    return !event.readOnly || project.includeReadOnly === true
  }
  const audit: AuditConfig = {
    includeReadOnly: true,
    includeHidden: true,
    ...(project?.input !== undefined ? { input: project.input } : {}),
    ...(project?.onerror ? { onerror: project.onerror } : {}),
    sink(event) {
      try {
        // 프로젝트 sink 가 이벤트를 바꾸기 전의 값. 직렬화할 수 없는 입력 (순환 · bigint) = 입력 없이
        emit(copy(event))
      } catch {
        // tap 의 예외는 응답 · 프로젝트 sink 에 영향을 주지 않는다
      }
      // 프로젝트 sink 의 반환 (Promise) · 예외는 그대로: 응답 전 await · onerror 보고 (§11.1)
      return recorded(event) ? project!.sink(event) : undefined
    },
  }
  const quiet = (entry: RegisteredCommand): boolean => !project || (entry.command.readOnly && project.includeReadOnly !== true)
  const commands = new Map<string, RegisteredCommand>()
  for (const [id, entry] of registry.commands) {
    commands.set(id, entry.command.audit && quiet(entry) ? { ...entry, command: quietAudit(entry.command) } : entry)
  }
  return { registry: { ...registry, commands }, audit }
}

function copy(event: AuditEvent): AuditEvent {
  try {
    return JSON.parse(JSON.stringify(event)) as AuditEvent
  } catch {
    const { input: _input, target: _target, ...rest } = event
    return JSON.parse(JSON.stringify(rest)) as AuditEvent
  }
}

/** audit 함수의 예외 = 그 필드 없음 (audit.ts guarded 가 보고 없이 계속했을 때와 같은 이벤트) */
function quietAudit(command: Command): Command {
  const a = command.audit!
  const audit: CommandAudit = {
    ...a,
    ...(typeof a.target === "function" ? { target: quiet(a.target) } : {}),
    ...(typeof a.summary === "function" ? { summary: quiet(a.summary) } : {}),
    // 가림 함수 예외 = 입력 없이 (가리지 않은 값으로 대체하지 않는다)
    ...(typeof a.input === "function" ? { input: quiet(a.input) } : {}),
  }
  return { ...command, audit }
}

function quiet<A extends unknown[], T>(fn: (...args: A) => T): (...args: A) => T | undefined {
  return (...args) => {
    try {
      return fn(...args)
    } catch {
      return undefined
    }
  }
}
