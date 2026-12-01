import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import type { AuditEvent } from "../audit.ts"
import { CallError } from "../client/typed.ts"
import { AGENT_TIMEOUT_MS, checkAudit, connectAgent, instructAgent, type AgentClient, type AgentExpect, type AgentObservation } from "./agent.ts"
import { isRecord, partial, type Failure } from "./compare.ts"
import { orderedBody, outcomeOf, type Answers, type CallOutcome, type CallRecord, type ErrorBody, type InspectCallOptions, type Inspector } from "./inspector.ts"
import { findProfile, INSPECT_DIR, ProfileUnavailableError, type ProfileSet } from "./profiles.ts"
import { VIEW_FRAMES, VIEW_STATUS, type UiDriver, type UiPage } from "./ui-driver.ts"

/**
 * 시나리오 (specs/inspector.md §4): 호출 순서 + 기대 결과를 적은 JSON 파일. 사람 · CLI · 웹 UI · 에이전트가 같은 파일을 쓴다.
 * 코드 실행 없음 (값 비교만)
 */

/** <프로젝트>/inspect/scenarios */
export const SCENARIOS_DIR = "scenarios"

export interface Expect {
  /** true = 성공해야 한다 · false = 오류여야 한다 */
  ok?: boolean
  /** 성공 값의 일부 */
  value?: unknown
  /** 오류 code, 또는 오류 본문의 일부 */
  error?: string | Record<string, unknown>
  /** 이 호출의 감사 이벤트 목록 (trace ID 가 같은 것) 의 일부 비교 */
  audit?: Record<string, unknown>[]
}

export interface CallStep {
  name?: string
  as?: string
  call: string
  input?: Record<string, unknown>
  confirmed?: boolean
  answers?: Answers
  decline?: boolean
  expect?: Expect
  /** 변수 → 성공 값의 점 구분 경로 */
  save?: Record<string, string>
}

export interface CommandsStep {
  name?: string
  as?: string
  commands: { visible?: string[]; hidden?: string[] }
}

/** 에이전트에게 지시하고 서버의 감사 이벤트를 비교 (§7) */
export interface AgentStep {
  name?: string
  /** 지시문 ({{변수}} 치환) */
  agent: string
  /** 이 에이전트의 호출을 가려내는 조건 (이벤트의 일부) */
  from?: Record<string, unknown>
  expect?: AgentExpect
  timeoutMs?: number
}

/** 화면 단계 (specs/apps.md §10.9): 여는 호출 (call 단계와 같은 규칙) → 화면 렌더 → 동작 */
export interface UiStep extends Omit<CallStep, "call"> {
  /** 화면 도구 이름 (_meta.ui.resourceUri 가 있는 도구) */
  ui: string
  actions?: UiAction[]
  /** 동작마다 기다리는 상한 (기본 5000) */
  timeoutMs?: number
}

export type UiAction =
  | { click: string }
  | { fill: string; text: string }
  | { press: string; key: string }
  | { expect: UiExpect }
  | { screenshot: string; page?: boolean }

/** 화면 안 요소 (selector) 또는 화면발 호출 (calls) */
export type UiExpect = { selector: string; text?: string; count?: number } | { calls: ViewCallExpect[] }

export interface ViewCallExpect {
  /** 화면이 부른 도구 (dispatcher 경유 = 명령어 ID 도 맞는다) */
  tool: string
  ok?: boolean
  value?: unknown
  error?: string | Record<string, unknown>
}

export type ScenarioStep = CallStep | CommandsStep | AgentStep | UiStep

/** agent 단계 결과의 as */
export const AGENT_AS = "agent"

export interface Scenario {
  /** 읽은 파일 (절대 경로) */
  file?: string
  name: string
  description?: string
  as?: string
  steps: ScenarioStep[]
}

export type { Failure }

export interface StepResult {
  /** 1부터 */
  step: number
  name: string
  as: string
  pass: boolean
  durationMs: number
  /** call = 성공 값 또는 오류 본문 · commands = 보인 명령어 ID · agent = 관찰 (감사 이벤트 · 에이전트의 말) · ui = 여는 호출 결과 + 스크린샷 · 화면발 호출 */
  outcome: CallOutcome | { ok: true; commands: string[] } | AgentObservation | UiOutcome | undefined
  failures: Failure[]
  /** call · ui 단계의 (여는) 호출 기록 ID (Inspector.history) */
  record?: number
}

export type UiOutcome = CallOutcome & {
  /** 남긴 PNG (cwd 기준 경로) */
  screenshots: string[]
  /** 화면발 호출 (via view, 부모 = 여는 호출) 요약 */
  calls: { tool: string; ok: boolean; code?: string }[]
}

export interface ScenarioResult {
  name: string
  file?: string
  pass: boolean
  durationMs: number
  steps: StepResult[]
}

/** 시나리오 파일 형식 오류. issues = "<위치>: <문제>" */
export class ScenarioFileError extends Error {
  readonly file: string
  readonly issues: readonly string[]
  constructor(file: string, issues: readonly string[]) {
    super(`${file}: invalid scenario file\n${issues.map((i) => `  ${i}`).join("\n")}`)
    this.name = "ScenarioFileError"
    this.file = file
    this.issues = issues
  }
}

/** 경로 · 폴더 → 시나리오 파일 목록 (폴더 = 그 안의 *.json, 이름 순). 경로 없음 = <cwd>/inspect/scenarios */
export function scenarioFiles(cwd: string, paths: readonly string[]): string[] {
  const targets = paths.length > 0 ? paths.map((p) => resolve(cwd, p)) : [join(resolve(cwd), INSPECT_DIR, SCENARIOS_DIR)]
  const files: string[] = []
  for (const target of targets) {
    if (!existsSync(target)) throw new ScenarioFileError(target, ["file not found"])
    if (!statSync(target).isDirectory()) {
      files.push(target)
      continue
    }
    const found = readdirSync(target)
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map((name) => join(target, name))
    if (found.length === 0) throw new ScenarioFileError(target, ["no *.json scenario files in this folder"])
    files.push(...found)
  }
  return files
}

/** 파일 읽기 + 검증. profiles 를 주면 없는 프로필 이름도 오류 */
export function loadScenario(file: string, profiles?: ProfileSet): Scenario {
  let value: unknown
  try {
    value = JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    throw new ScenarioFileError(file, [`not valid JSON (${error instanceof Error ? error.message : String(error)})`])
  }
  return parseScenario(value, file, profiles)
}

const SCENARIO_KEYS = ["name", "description", "as", "steps"]
const CALL_KEYS = ["name", "as", "call", "input", "confirmed", "answers", "decline", "expect", "save"]
const UI_KEYS = ["name", "as", "ui", "input", "confirmed", "answers", "decline", "expect", "save", "actions", "timeoutMs"]
/** screenshot 이름 = 파일 이름 (경로 없음) */
const SCREENSHOT_NAME = /^[A-Za-z0-9._-]+$/
const COMMANDS_KEYS = ["name", "as", "commands"]
const AGENT_KEYS = ["name", "agent", "from", "expect", "timeoutMs"]

/** 시나리오 내용 검증 (문제를 모두 모아 한 번에) */
export function parseScenario(value: unknown, file: string, profiles?: ProfileSet): Scenario {
  if (!isRecord(value)) throw new ScenarioFileError(file, ['must be an object ({ "name": …, "steps": [ … ] })'])
  const issues: string[] = []
  const unknownKeys = (at: string, object: Record<string, unknown>, allowed: readonly string[]): void => {
    for (const key of Object.keys(object)) if (!allowed.includes(key)) issues.push(`${at}${key}: unknown key`)
  }
  const profileName = (at: string, as: unknown): string | undefined => {
    if (as === undefined) return undefined
    if (typeof as !== "string" || as === "") {
      issues.push(`${at}: must be a profile name`)
      return undefined
    }
    if (profiles && !findProfile(profiles, as)) {
      issues.push(`${at}: unknown profile "${as}" (profiles: ${profiles.profiles.map((p) => p.name).join(", ")})`)
    }
    return as
  }
  /** 감사 이벤트의 일부 목록 */
  const eventPatterns = (at: string, list: unknown): Record<string, unknown>[] | undefined => {
    if (list === undefined) return undefined
    if (!Array.isArray(list) || !list.every(isRecord)) {
      issues.push(`${at}: must be an array of objects (parts of audit events)`)
      return undefined
    }
    return list as Record<string, unknown>[]
  }
  unknownKeys("", value, SCENARIO_KEYS)
  const scenario: Scenario = { file, name: basename(file, ".json"), steps: [] }
  if (value.name !== undefined) {
    if (typeof value.name !== "string" || value.name === "") issues.push("name: must be a non-empty string")
    else scenario.name = value.name
  }
  if (value.description !== undefined) {
    if (typeof value.description !== "string") issues.push("description: must be a string")
    else scenario.description = value.description
  }
  const as = profileName("as", value.as)
  if (as !== undefined) scenario.as = as
  if (!Array.isArray(value.steps) || value.steps.length === 0) {
    issues.push("steps: must be a non-empty array")
  } else {
    value.steps.forEach((raw: unknown, i) => {
      const at = `steps[${i + 1}]`
      if (!isRecord(raw)) return void issues.push(`${at}: must be an object`)
      const hasUi = raw.ui !== undefined
      const hasCall = raw.call !== undefined
      const hasCommands = raw.commands !== undefined
      const hasAgent = raw.agent !== undefined
      if (hasCall && hasCommands) return void issues.push(`${at}: use either "call" or "commands", not both`)
      if (hasAgent && (hasCall || hasCommands)) return void issues.push(`${at}: "agent" cannot be combined with "call" or "commands"`)
      if (hasUi && (hasCall || hasCommands || hasAgent)) return void issues.push(`${at}: "ui" cannot be combined with "call", "commands" or "agent"`)
      if (!hasCall && !hasCommands && !hasAgent && !hasUi) {
        return void issues.push(`${at}: needs "call" (a command ID), "commands", "agent" (an instruction), or "ui" (a view tool)`)
      }
      const before = issues.length
      if (hasAgent) {
        unknownKeys(`${at}.`, raw, AGENT_KEYS)
        const step: AgentStep = { agent: "" }
        if (raw.name !== undefined) {
          if (typeof raw.name !== "string") issues.push(`${at}.name: must be a string`)
          else step.name = raw.name
        }
        if (typeof raw.agent !== "string" || raw.agent.trim() === "") issues.push(`${at}.agent: must be the instruction text`)
        else step.agent = raw.agent
        if (raw.from !== undefined) {
          if (!isRecord(raw.from)) issues.push(`${at}.from: must be an object (part of an audit event)`)
          else step.from = raw.from
        }
        if (raw.timeoutMs !== undefined) {
          if (typeof raw.timeoutMs !== "number" || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs <= 0) issues.push(`${at}.timeoutMs: must be a positive number`)
          else step.timeoutMs = raw.timeoutMs
        }
        if (raw.expect !== undefined) {
          const e = raw.expect
          if (!isRecord(e)) issues.push(`${at}.expect: must be { "audit"?: [ … ], "none"?: [ … ] }`)
          else {
            unknownKeys(`${at}.expect.`, e, ["audit", "none"])
            const expect: AgentExpect = {}
            for (const key of ["audit", "none"] as const) {
              const list = eventPatterns(`${at}.expect.${key}`, e[key])
              if (list) expect[key] = list
            }
            step.expect = expect
          }
        }
        if (issues.length === before) scenario.steps.push(step)
        return
      }
      unknownKeys(`${at}.`, raw, hasUi ? UI_KEYS : hasCall ? CALL_KEYS : COMMANDS_KEYS)
      if (raw.name !== undefined && typeof raw.name !== "string") issues.push(`${at}.name: must be a string`)
      const stepAs = profileName(`${at}.as`, raw.as)
      const common = { ...(typeof raw.name === "string" ? { name: raw.name } : {}), ...(stepAs !== undefined ? { as: stepAs } : {}) }
      if (hasCommands) {
        const c = raw.commands
        const list = (key: "visible" | "hidden"): string[] | undefined => {
          const v = isRecord(c) ? c[key] : undefined
          if (v === undefined) return undefined
          if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
            issues.push(`${at}.commands.${key}: must be an array of command IDs`)
            return undefined
          }
          return v as string[]
        }
        if (!isRecord(c)) issues.push(`${at}.commands: must be { "visible"?: [ids], "hidden"?: [ids] }`)
        else {
          unknownKeys(`${at}.commands.`, c, ["visible", "hidden"])
          if (c.visible === undefined && c.hidden === undefined) issues.push(`${at}.commands: needs "visible" or "hidden"`)
        }
        const visible = list("visible")
        const hidden = list("hidden")
        if (issues.length === before) {
          scenario.steps.push({ ...common, commands: { ...(visible ? { visible } : {}), ...(hidden ? { hidden } : {}) } })
        }
        return
      }
      const step: CallStep = { ...common, call: "" }
      const target = hasUi ? raw.ui : raw.call
      if (typeof target !== "string" || target === "") issues.push(hasUi ? `${at}.ui: must be a view tool name` : `${at}.call: must be a command ID`)
      else step.call = target
      if (raw.input !== undefined) {
        if (!isRecord(raw.input)) issues.push(`${at}.input: must be an object`)
        else step.input = raw.input
      }
      for (const key of ["confirmed", "decline"] as const) {
        if (raw[key] === undefined) continue
        if (typeof raw[key] !== "boolean") issues.push(`${at}.${key}: must be true or false`)
        else if (raw[key]) step[key] = true
      }
      if (raw.answers !== undefined) {
        const a = raw.answers
        if (!isRecord(a)) issues.push(`${at}.answers: must be { "confirm"?: boolean, "form"?: object, "url"?: boolean }`)
        else {
          unknownKeys(`${at}.answers.`, a, ["confirm", "form", "url"])
          const answers: Answers = {}
          if (a.confirm !== undefined) {
            if (typeof a.confirm !== "boolean") issues.push(`${at}.answers.confirm: must be true or false`)
            else answers.confirm = a.confirm
          }
          if (a.url !== undefined) {
            if (typeof a.url !== "boolean") issues.push(`${at}.answers.url: must be true or false`)
            else answers.url = a.url
          }
          if (a.form !== undefined) {
            if (a.form !== false && !isRecord(a.form)) issues.push(`${at}.answers.form: must be an object (the values to send) or false`)
            else answers.form = a.form
          }
          step.answers = answers
        }
      }
      if (raw.expect !== undefined) {
        const e = raw.expect
        if (!isRecord(e)) issues.push(`${at}.expect: must be { "ok"?: boolean, "value"?: …, "error"?: code | { … } }`)
        else {
          unknownKeys(`${at}.expect.`, e, ["ok", "value", "error", "audit"])
          const expect: Expect = {}
          const audit = eventPatterns(`${at}.expect.audit`, e.audit)
          if (audit) expect.audit = audit
          if (e.ok !== undefined) {
            if (typeof e.ok !== "boolean") issues.push(`${at}.expect.ok: must be true or false`)
            else expect.ok = e.ok
          }
          if (e.value !== undefined) expect.value = e.value
          if (e.error !== undefined) {
            if (typeof e.error !== "string" && !isRecord(e.error)) issues.push(`${at}.expect.error: must be an error code or an object`)
            else expect.error = e.error
          }
          if (e.error !== undefined && (e.ok === true || e.value !== undefined)) {
            issues.push(`${at}.expect: "error" cannot be combined with "ok": true or "value"`)
          }
          if (e.ok === false && e.value !== undefined) issues.push(`${at}.expect: "value" cannot be combined with "ok": false`)
          step.expect = expect
        }
      }
      if (raw.save !== undefined) {
        if (!isRecord(raw.save) || !Object.values(raw.save).every((v) => typeof v === "string")) {
          issues.push(`${at}.save: must be { "<variable>": "<path in the result>" }`)
        } else step.save = raw.save as Record<string, string>
      }
      if (hasUi) {
        const { call, ...rest } = step
        const ui: UiStep = { ...rest, ui: call }
        if (raw.timeoutMs !== undefined) {
          if (typeof raw.timeoutMs !== "number" || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs <= 0) issues.push(`${at}.timeoutMs: must be a positive number`)
          else ui.timeoutMs = raw.timeoutMs
        }
        if (raw.actions !== undefined) {
          if (!Array.isArray(raw.actions)) issues.push(`${at}.actions: must be an array of actions`)
          else ui.actions = raw.actions.flatMap((action: unknown, n) => parseAction(`${at}.actions[${n + 1}]`, action, issues))
        }
        if (issues.length === before) scenario.steps.push(ui)
        return
      }
      if (issues.length === before) scenario.steps.push(step)
    })
  }
  if (issues.length > 0) throw new ScenarioFileError(file, issues)
  return scenario
}

const ACTION_KEYS = ["click", "fill", "press", "expect", "screenshot"] as const

/** 동작 하나 = 키 하나 (+ 그 동작의 인자) */
function parseAction(at: string, raw: unknown, issues: string[]): UiAction[] {
  if (!isRecord(raw)) {
    issues.push(`${at}: must be an object ({ "click": … } · { "fill": …, "text": … } · …)`)
    return []
  }
  const kinds = ACTION_KEYS.filter((key) => raw[key] !== undefined)
  if (kinds.length !== 1) {
    issues.push(`${at}: needs exactly one of ${ACTION_KEYS.map((k) => `"${k}"`).join(", ")}`)
    return []
  }
  const kind = kinds[0]!
  const allowed: Record<(typeof ACTION_KEYS)[number], readonly string[]> = { click: [], fill: ["text"], press: ["key"], expect: [], screenshot: ["page"] }
  for (const key of Object.keys(raw)) if (key !== kind && !allowed[kind].includes(key)) issues.push(`${at}.${key}: unknown key for "${kind}"`)
  const before = issues.length
  const text = (key: string): string => {
    const v = raw[key]
    if (typeof v !== "string" || v === "") issues.push(`${at}.${key}: must be a non-empty string`)
    return typeof v === "string" ? v : ""
  }
  let action: UiAction | undefined
  if (kind === "click") action = { click: text("click") }
  else if (kind === "fill") {
    const selector = text("fill")
    if (typeof raw.text !== "string") issues.push(`${at}.text: must be a string (the value to type)`)
    action = { fill: selector, text: typeof raw.text === "string" ? raw.text : "" }
  } else if (kind === "press") action = { press: text("press"), key: text("key") }
  else if (kind === "screenshot") {
    const name = text("screenshot")
    if (name !== "" && !SCREENSHOT_NAME.test(name)) issues.push(`${at}.screenshot: must be a file name of letters, digits, ".", "_" or "-" (no folders)`)
    if (raw.page !== undefined && typeof raw.page !== "boolean") issues.push(`${at}.page: must be true or false`)
    action = raw.page === true ? { screenshot: name, page: true } : { screenshot: name }
  } else action = parseUiExpect(`${at}.expect`, raw.expect, issues)
  return issues.length === before && action ? [action] : []
}

function parseUiExpect(at: string, e: unknown, issues: string[]): UiAction | undefined {
  if (!isRecord(e)) {
    issues.push(`${at}: must be { "selector": …, "text"?: …, "count"?: n } or { "calls": [ … ] }`)
    return undefined
  }
  if (e.calls !== undefined) {
    for (const key of Object.keys(e)) if (key !== "calls") issues.push(`${at}.${key}: cannot be combined with "calls"`)
    if (!Array.isArray(e.calls) || e.calls.length === 0) {
      issues.push(`${at}.calls: must be a non-empty array of { "tool": …, "ok"?, "value"?, "error"? }`)
      return undefined
    }
    const calls: ViewCallExpect[] = []
    e.calls.forEach((c: unknown, i) => {
      const where = `${at}.calls[${i + 1}]`
      if (!isRecord(c)) return void issues.push(`${where}: must be an object`)
      for (const key of Object.keys(c)) if (!["tool", "ok", "value", "error"].includes(key)) issues.push(`${where}.${key}: unknown key`)
      if (typeof c.tool !== "string" || c.tool === "") return void issues.push(`${where}.tool: must be a tool name`)
      const call: ViewCallExpect = { tool: c.tool }
      if (c.ok !== undefined) {
        if (typeof c.ok !== "boolean") issues.push(`${where}.ok: must be true or false`)
        else call.ok = c.ok
      }
      if (c.value !== undefined) call.value = c.value
      if (c.error !== undefined) {
        if (typeof c.error !== "string" && !isRecord(c.error)) issues.push(`${where}.error: must be an error code or an object`)
        else call.error = c.error
      }
      calls.push(call)
    })
    return { expect: { calls } }
  }
  for (const key of Object.keys(e)) if (!["selector", "text", "count"].includes(key)) issues.push(`${at}.${key}: unknown key`)
  if (typeof e.selector !== "string" || e.selector === "") {
    issues.push(`${at}.selector: must be a selector (or use "calls")`)
    return undefined
  }
  const expect: UiExpect = { selector: e.selector }
  if (e.text !== undefined) {
    if (typeof e.text !== "string") issues.push(`${at}.text: must be a string`)
    else expect.text = e.text
  }
  if (e.count !== undefined) {
    if (typeof e.count !== "number" || !Number.isInteger(e.count) || e.count < 0) issues.push(`${at}.count: must be a whole number (0 or more)`)
    else expect.count = e.count
  }
  return { expect }
}

/** 화면 단계 실행 수단 (specs/apps.md §10.9) */
export interface UiRunOptions {
  driver: UiDriver
  /** 같은 Inspector 로 띄운 inspect ui 페이지 (startUiServer url). 없음 = APPS_UNAVAILABLE (appsUnavailable = 이유) */
  pageUrl?: string
  appsUnavailable?: string
  /** 스크린샷 폴더 (cwd 기준 또는 절대 경로) */
  screenshots: string
  /** 결과의 스크린샷 경로 기준 (기본 process.cwd()) */
  cwd?: string
}

export interface RunScenarioOptions {
  /** 첫 실패에서 멈춤 */
  bail?: boolean
  signal?: AbortSignal
  onStep?: (result: StepResult) => void
  /** 단계를 시작할 때 (오래 걸리는 agent 단계의 진행 표시) */
  onStepStart?: (info: { step: number; name: string; as: string }) => void
  /** agent 단계가 지시할 에이전트 (§7). 없음 = agent 단계 실패 (AGENT_UNAVAILABLE). close 는 만든 쪽이 한다 */
  agent?: AgentClient
  /** agent 단계: idle 뒤 감사 이벤트를 기다리는 시간 (기본 500ms) */
  agentSettleMs?: number
  /** ui 단계의 드라이버 · 페이지 (§10.9). 없음 = ui 단계 실패 (UI_UNAVAILABLE). driver close 는 만든 쪽이 한다 */
  ui?: UiRunOptions
}

/** 단계 순서대로 실행. 실패한 단계가 있어도 끝까지 (bail 제외) */
export async function runScenario(inspector: Inspector, scenario: Scenario, options: RunScenarioOptions = {}): Promise<ScenarioResult> {
  const started = Date.now()
  const vars = new Map<string, unknown>()
  const steps: StepResult[] = []
  for (const [i, step] of scenario.steps.entries()) {
    if (options.signal?.aborted) break
    const as = "agent" in step ? AGENT_AS : inspector.profile(step.as ?? scenario.as).name
    const name = step.name ?? defaultName(step, as)
    options.onStepStart?.({ step: i + 1, name, as })
    const result =
      "agent" in step
        ? await runAgent(inspector, step, vars, options)
        : "ui" in step
          ? await runUi(inspector, step, as, vars, options, { scenario, step: i + 1 })
          : "call" in step
            ? await runCall(inspector, step, as, vars, options.signal)
            : await runCommands(inspector, step, as)
    const full: StepResult = { step: i + 1, name, as, ...result, pass: result.failures.length === 0 }
    steps.push(full)
    options.onStep?.(full)
    if (!full.pass && options.bail === true) break
  }
  const result: ScenarioResult = {
    name: scenario.name,
    pass: steps.length === scenario.steps.length && steps.every((s) => s.pass),
    durationMs: Date.now() - started,
    steps,
  }
  if (scenario.file !== undefined) result.file = scenario.file
  return result
}

type StepRun = Pick<StepResult, "durationMs" | "outcome" | "failures" | "record">

async function runCall(
  inspector: Inspector,
  step: CallStep,
  as: string,
  vars: Map<string, unknown>,
  signal: AbortSignal | undefined,
  extra: Pick<InspectCallOptions, "exact"> = {},
): Promise<StepRun> {
  const failures: Failure[] = []
  const missing: string[] = []
  const input = substitute(step.input ?? {}, vars, missing) as Record<string, unknown>
  if (missing.length > 0) {
    for (const name of missing) failures.push({ path: "input", expected: `{{${name}}}`, actual: undefined })
    return { durationMs: 0, outcome: undefined, failures }
  }
  const record = await inspector.call(step.call, input, {
    profile: as,
    ...(step.confirmed ? { confirmed: true } : {}),
    ...(step.answers ? { answers: step.answers } : {}),
    ...(step.decline ? { decline: true } : {}),
    ...(signal ? { signal } : {}),
    ...extra,
  })
  const outcome = outcomeOf(record)
  compare(step.expect, outcome, failures)
  if (step.expect?.audit) {
    if (!inspector.auditConnected) failures.push({ path: "audit", expected: "an audit source", actual: AUDIT_UNAVAILABLE })
    else partial(step.expect.audit, await auditOf(inspector, record, step.expect.audit.length, signal), "audit", failures)
  }
  for (const [name, path] of Object.entries(step.save ?? {})) {
    const value = outcome.ok ? valueAt(outcome.value, path) : undefined
    if (value === undefined) failures.push({ path: `save.${name}`, expected: path, actual: undefined })
    else vars.set(name, value)
  }
  return { durationMs: record.durationMs, outcome, failures, record: record.id }
}

const AUDIT_UNAVAILABLE = "AUDIT_UNAVAILABLE: audit events are not available for this target (run against the mext dev server of this project, or pass an audit source to createInspector)"
const AGENT_UNAVAILABLE = "AGENT_UNAVAILABLE: no agent client (use mext inspect run --agent <module>, or runScenario(…, { agent }))"
const UI_UNAVAILABLE = "UI_UNAVAILABLE: no UI driver (run the scenario with mext inspect run --ui <module>, or runScenario(…, { ui }))"
/** 동작마다 기다리는 상한 · 화면 열기 (ready) 의 최소 상한 */
const UI_TIMEOUT_MS = 5_000
const UI_OPEN_TIMEOUT_MS = 15_000
const UI_POLL_MS = 100
/** 호출의 감사 이벤트가 응답보다 늦게 올 때 기다리는 시간 */
const CALL_AUDIT_WAIT_MS = 2_000

/** 이 호출의 감사 이벤트 (trace ID 가 같은 것). 기대한 수만큼 올 때까지 잠깐 기다린다 */
async function auditOf(inspector: Inspector, record: CallRecord, count: number, signal: AbortSignal | undefined): Promise<AuditEvent[]> {
  const read = (): AuditEvent[] => inspector.auditEvents().filter((event) => event.traceId === record.traceId)
  const deadline = Date.now() + CALL_AUDIT_WAIT_MS
  while (read().length < count && Date.now() < deadline && signal?.aborted !== true) await new Promise((resolve) => setTimeout(resolve, 20))
  return read()
}

async function runAgent(inspector: Inspector, step: AgentStep, vars: Map<string, unknown>, options: RunScenarioOptions): Promise<StepRun> {
  const started = Date.now()
  const failures: Failure[] = []
  const missing: string[] = []
  const text = substitute(step.agent, vars, missing) as string
  for (const name of missing) failures.push({ path: "agent", expected: `{{${name}}}`, actual: undefined })
  const agent = options.agent
  if (!agent) failures.push({ path: "agent", expected: "an agent client", actual: AGENT_UNAVAILABLE })
  if (!inspector.auditConnected) failures.push({ path: "audit", expected: "an audit source", actual: AUDIT_UNAVAILABLE })
  if (failures.length > 0 || !agent) return { durationMs: 0, outcome: undefined, failures }
  try {
    await connectAgent(agent, options.signal)
  } catch (error) {
    failures.push({ path: "agent", expected: "connected", actual: error instanceof Error ? error.message : String(error) })
    return { durationMs: Date.now() - started, outcome: undefined, failures }
  }
  const observation = await instructAgent(inspector, agent, {
    text,
    timeoutMs: step.timeoutMs ?? AGENT_TIMEOUT_MS,
    ...(step.from ? { from: step.from } : {}),
    ...(options.agentSettleMs !== undefined ? { settleMs: options.agentSettleMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  })
  if (!observation.ok) failures.push({ path: "agent", expected: "idle", actual: observation.problem })
  checkAudit(step.expect, observation.events, failures)
  return { durationMs: Date.now() - started, outcome: observation, failures }
}

async function runCommands(inspector: Inspector, step: CommandsStep, as: string): Promise<StepRun> {
  const started = Date.now()
  const failures: Failure[] = []
  let ids: string[]
  try {
    ids = (await inspector.commands(as)).commands.map((c) => c.id)
  } catch (error) {
    const body = listErrorBody(error)
    failures.push({ path: "commands", expected: "a command list", actual: body })
    return { durationMs: Date.now() - started, outcome: { ok: false, error: body }, failures }
  }
  const notVisible = (step.commands.visible ?? []).filter((id) => !ids.includes(id))
  const notHidden = (step.commands.hidden ?? []).filter((id) => ids.includes(id))
  if (notVisible.length > 0) failures.push({ path: "commands.visible", expected: notVisible, actual: "hidden" })
  if (notHidden.length > 0) failures.push({ path: "commands.hidden", expected: notHidden, actual: "visible" })
  return { durationMs: Date.now() - started, outcome: { ok: true, commands: ids }, failures }
}

/** 목록 조회 실패 → 오류 본문 */
export function listErrorBody(error: unknown): ErrorBody {
  if (error instanceof CallError) return orderedBody(error)
  if (error instanceof ProfileUnavailableError) {
    return { code: error.code, message: error.message, profile: error.profile, missing: [...error.missing] }
  }
  return { code: "CLIENT_ERROR", message: error instanceof Error ? error.message : String(error) }
}

/**
 * 화면 단계 (specs/apps.md §10.9): 여는 호출 (call 단계 경로, 도구 직접 · MCP Apps 선언) → 페이지 /?view=&as=&record= 를 드라이버로 열기 →
 * ready 대기 → 동작 순서대로 (실패 = 나머지 건너뜀) → 실패면 페이지 스크린샷. 판정 = 여기 (드라이버는 조작 · 읽기만)
 */
async function runUi(
  inspector: Inspector,
  step: UiStep,
  as: string,
  vars: Map<string, unknown>,
  options: RunScenarioOptions,
  at: { scenario: Scenario; step: number },
): Promise<StepRun> {
  const started = Date.now()
  const { ui: tool, actions = [], timeoutMs = UI_TIMEOUT_MS, ...callPart } = step
  const opened = await runCall(inspector, { ...callPart, call: tool }, as, vars, options.signal, { exact: true })
  if (opened.record === undefined) return opened
  const failures = [...opened.failures]
  const screenshots: string[] = []
  const record = opened.record
  const viewCalls = (): CallRecord[] => inspector.history().filter((r) => r.via?.kind === "view" && r.via.parent === record)
  const done = (): StepRun => ({
    durationMs: Date.now() - started,
    outcome: {
      ...(opened.outcome as CallOutcome),
      screenshots,
      calls: viewCalls().map((r) => ({ tool: r.via?.tool ?? r.command, ok: r.ok, ...(r.error ? { code: r.error.code } : {}) })),
    },
    failures,
    record,
  })
  const ui = options.ui
  if (!ui) {
    failures.push({ path: "ui", expected: "a UI driver", actual: UI_UNAVAILABLE })
    return done()
  }
  if (ui.pageUrl === undefined) {
    failures.push({ path: "ui", expected: "the Apps panel", actual: `APPS_UNAVAILABLE: ${ui.appsUnavailable ?? "the inspect ui page is not running"}` })
    return done()
  }
  const cwd = ui.cwd ?? process.cwd()
  const folder = resolve(cwd, ui.screenshots, at.scenario.file ? basename(at.scenario.file, ".json") : fileName(at.scenario.name))
  const shoot = async (page: UiPage, name: string, full: boolean): Promise<void> => {
    const file = join(folder, `${name}.png`)
    mkdirSync(folder, { recursive: true })
    await page.screenshot(file, full ? { page: true } : {})
    const shown = relative(cwd, file)
    if (!screenshots.includes(shown)) screenshots.push(shown)
  }
  const url = new URL(ui.pageUrl)
  url.search = new URLSearchParams({ view: tool, as, record: String(record), ...(step.confirmed ? { confirmed: "1" } : {}) }).toString()
  url.hash = ""
  let page: UiPage
  try {
    page = await ui.driver.open({ url: url.href, frames: VIEW_FRAMES, timeoutMs: Math.max(timeoutMs, UI_OPEN_TIMEOUT_MS), ...(options.signal ? { signal: options.signal } : {}) })
  } catch (error) {
    failures.push({ path: "ui", expected: "the inspect ui page opened", actual: messageOf(error) })
    return done()
  }
  try {
    const status = await poll(() => page.texts(VIEW_STATUS, { page: true }), (texts) => texts[0] === "ready" || (texts[0] ?? "").startsWith("failed"), Math.max(timeoutMs, UI_OPEN_TIMEOUT_MS), options.signal)
    const text = status.value?.[0]
    if (text !== "ready") {
      failures.push({ path: "ui", expected: "ready", actual: text ?? status.error ?? "no view status (the Apps panel did not load)" })
      return done()
    }
    let seen = 0
    for (const [n, action] of actions.entries()) {
      const path = `actions[${n + 1}]`
      const missing: string[] = []
      const resolved = substitute(action, vars, missing) as UiAction
      if (missing.length > 0) {
        for (const name of missing) failures.push({ path, expected: `{{${name}}}`, actual: undefined })
        break
      }
      const before = failures.length
      try {
        if ("click" in resolved) await page.click(resolved.click, { timeoutMs })
        else if ("fill" in resolved) await page.fill(resolved.fill, resolved.text, { timeoutMs })
        else if ("press" in resolved) await page.press(resolved.press, resolved.key, { timeoutMs })
        else if ("screenshot" in resolved) await shoot(page, resolved.screenshot, resolved.page === true)
        else if ("calls" in resolved.expect) {
          const expected = resolved.expect.calls
          const got = await poll(async () => viewCalls().slice(seen), (calls) => calls.length >= expected.length, timeoutMs, options.signal)
          const calls = got.value ?? []
          if (calls.length < expected.length) {
            failures.push({ path: `${path}.calls`, expected: expected.map((c) => c.tool), actual: calls.map((c) => c.via?.tool ?? c.command) })
          } else {
            expected.forEach((want, i) => {
              const call = calls[i]!
              const where = `${path}.calls[${i + 1}]`
              if (want.tool !== call.via?.tool && want.tool !== call.command) failures.push({ path: `${where}.tool`, expected: want.tool, actual: call.via?.tool ?? call.command })
              const found: Failure[] = []
              const { tool: _tool, ...expect } = want
              compare(expect, outcomeOf(call), found)
              for (const f of found) failures.push({ ...f, path: `${where}.${f.path}` })
            })
            seen += expected.length
          }
        } else {
          const want = resolved.expect
          const matches = (texts: string[]): boolean =>
            want.count !== undefined
              ? texts.length === want.count && (want.text === undefined || texts.some((t) => t.includes(want.text!)))
              : want.text !== undefined
                ? texts.some((t) => t.includes(want.text!))
                : texts.length > 0
          const got = await poll(() => page.texts(want.selector), matches, timeoutMs, options.signal)
          if (!got.value || !matches(got.value)) {
            failures.push({ path: `${path}.expect`, expected: want, actual: got.value ? { count: got.value.length, texts: got.value.slice(0, 5) } : got.error })
          }
        }
      } catch (error) {
        failures.push({ path, expected: resolved, actual: messageOf(error) })
      }
      if (failures.length > before) break
    }
    return done()
  } finally {
    if (failures.length > 0) await shoot(page, `step-${at.step}-failure`, true).catch(() => {})
    await page.close().catch(() => {})
  }
}

/** 맞을 때까지 다시 읽는다. 읽기 실패 = 다시 (마지막 이유를 error 로) */
async function poll<T>(read: () => Promise<T>, ok: (value: T) => boolean, timeoutMs: number, signal: AbortSignal | undefined): Promise<{ value?: T; error?: string }> {
  const deadline = Date.now() + timeoutMs
  let last: { value?: T; error?: string } = {}
  for (;;) {
    try {
      last = { value: await read() }
      if (ok(last.value as T)) return last
    } catch (error) {
      last = { error: messageOf(error) }
    }
    if (Date.now() >= deadline || signal?.aborted === true) return last
    await new Promise((done) => setTimeout(done, UI_POLL_MS))
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** 시나리오 이름 → 폴더 이름 (파일 없이 만든 시나리오) */
const fileName = (name: string): string => name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "scenario"

function defaultName(step: ScenarioStep, as: string): string {
  if ("agent" in step) return `agent: ${step.agent.length > 60 ? `${step.agent.slice(0, 57)}…` : step.agent}`
  if ("ui" in step) return `${step.ui} view as ${as}`
  return "call" in step ? `${step.call} as ${as}` : `commands as ${as}`
}

/** 기대 결과 비교 (expect 없음 = 통과) */
export function compare(expect: Expect | undefined, outcome: CallOutcome, failures: Failure[]): void {
  if (!expect) return
  const wantsError = expect.error !== undefined || expect.ok === false
  const wantsOk = expect.ok === true || expect.value !== undefined
  if (wantsOk && !outcome.ok) {
    failures.push({ path: "ok", expected: true, actual: false })
    return
  }
  if (wantsError && outcome.ok) {
    failures.push({ path: "ok", expected: false, actual: true })
    return
  }
  if (outcome.ok) {
    if (expect.value !== undefined) partial(expect.value, outcome.value, "value", failures)
    return
  }
  if (typeof expect.error === "string") {
    if (outcome.error.code !== expect.error) failures.push({ path: "error.code", expected: expect.error, actual: outcome.error.code })
  } else if (expect.error !== undefined) partial(expect.error, outcome.error, "error", failures)
}

const WHOLE = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/
const PART = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g

/** {{변수}}: 문자열 전체 = 값 그대로 (타입 유지) · 일부 = 문자열로. 없는 변수 = missing 에 이름 */
function substitute(value: unknown, vars: ReadonlyMap<string, unknown>, missing: string[]): unknown {
  if (typeof value === "string") {
    const whole = WHOLE.exec(value)
    const lookup = (name: string): unknown => {
      if (!vars.has(name) && !missing.includes(name)) missing.push(name)
      return vars.get(name)
    }
    if (whole) return lookup(whole[1]!)
    return value.replace(PART, (_, name: string) => {
      const v = lookup(name)
      return typeof v === "string" ? v : JSON.stringify(v ?? null)
    })
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, vars, missing))
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, vars, missing)]))
  return value
}

/** 점 구분 경로 (items.0.id) */
function valueAt(value: unknown, path: string): unknown {
  let current = value
  for (const key of path === "" ? [] : path.split(".")) {
    if (Array.isArray(current)) current = current[Number(key)]
    else if (isRecord(current)) current = current[key]
    else return undefined
  }
  return current
}

/** 호출 기록 → 시나리오 단계 (관찰한 결과를 기대 결과로). 오류 = code · reason 만 */
export function stepFromRecord(record: CallRecord, options: { answers?: Answers; decline?: boolean } = {}): CallStep {
  const step: CallStep = { as: record.profile, call: record.command }
  if (Object.keys(record.input).length > 0) step.input = record.input
  if (record.confirmed) step.confirmed = true
  const answers = options.answers ?? (options.decline ? undefined : answersOf(record))
  if (answers) step.answers = answers
  if (options.decline) step.decline = true
  if (record.ok) step.expect = record.value === undefined ? { ok: true } : { ok: true, value: record.value }
  else {
    const error = record.error
    step.expect = { error: typeof error?.reason === "string" ? { code: error.code, reason: error.reason } : (error?.code ?? "UNKNOWN") }
  }
  return step
}

/** 기록의 입력 요청에 보낸 답 → 시나리오 answers (종류별 마지막 답). 답한 요청이 없으면 undefined */
function answersOf(record: CallRecord): Answers | undefined {
  const answers: Answers = {}
  for (const { kind, answer } of record.inputs) {
    if (answer === undefined) continue
    const accepted = answer === true || (typeof answer === "object" && answer.action === "accept")
    if (kind === "form") answers.form = accepted ? ((typeof answer === "object" && "content" in answer ? answer.content : undefined) ?? {}) : false
    else answers[kind] = accepted
  }
  return Object.keys(answers).length > 0 ? answers : undefined
}

/** 시나리오 파일 끝에 단계를 덧붙인다 (파일이 없으면 만든다). 반환 = 단계 수 */
export function appendStep(file: string, step: ScenarioStep): number {
  let content: Record<string, unknown>
  if (existsSync(file)) {
    loadScenario(file) // 형식 확인
    content = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
    content.steps = [...(content.steps as unknown[]), step]
  } else {
    mkdirSync(dirname(file), { recursive: true })
    content = { name: basename(file, ".json"), steps: [step] }
  }
  writeFileSync(file, `${JSON.stringify(content, null, 2)}\n`)
  return (content.steps as unknown[]).length
}
