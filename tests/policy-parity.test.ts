import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { Readable } from "node:stream"
import {
  APPROVAL_META_KEY,
  loadConfig,
  memoryState,
  loadRegistry,
  runCli,
  serveMcpStdio,
  startMcpHttpServer,
  type AuditEvent,
  type McpHttpServer,
  type MextConfig,
  type Registry,
  type ToolExposure,
} from "@obov/mext"
import { createApprovals } from "../packages/mext/src/approval.ts"
import { CALLERS, type CallerName } from "./fixtures/parity/callers.ts"
import { state } from "./fixtures/parity/state.ts"
import { CLIENT_CAPABILITIES_KEY, envelope, legacyRpc, readRpc, rpc, StdioClient } from "./support/boundary.ts"

// 표면 간 정책 동등성 (specs/mext.md §4 · specs/http.md §4 "같은 규칙 · 같은 코드"):
// 같은 호출자가 같은 명령어를 부르면 어느 표면이든 같은 판정 · 같은 감사 이벤트.
// 행 = 정책 경우, 열 = 표면 (mext run · mext run --url · /mcp · stdio · HTTP API). 모든 열이 fixtures/parity 설정 하나를 쓴다.
// 결과는 { outcome, code, reason, value } 로 정규화해 비교한다 (exit code · HTTP 상태 · JSON-RPC 모양 차이는 정규화가 흡수).
// 명세가 정한 차이만 EXCEPTIONS 표에 근거와 함께 둔다.

const FIXTURE = join(import.meta.dirname, "fixtures/parity")
const MARK = { [APPROVAL_META_KEY]: { confirmed: true } }
const ELICIT = { [CLIENT_CAPABILITIES_KEY]: { elicitation: {} } }

/** none = 승인 수단 없음 · yes = 줄 수 있는 승인을 모두 준다 (--yes · 확인 표시 · 입력 요청 accept) · no = 입력 요청 decline */
type Answer = "none" | "yes" | "no"

interface Outcome {
  outcome: "success" | "denied" | "error" | "unknown" | "input_required"
  code?: string
  reason?: string
  value?: unknown
}

/** 감사 이벤트 요약. command · actor · surface 는 행 · 열에서 계산 */
interface AuditBrief {
  outcome: AuditEvent["outcome"]
  code?: string
  approval?: AuditEvent["approval"]
}

interface Row {
  name: string
  caller: CallerName
  command: string
  input: Record<string, unknown>
  answer: Answer
  /** URL 승인 (mext.md §4): 한 번 호출 → 승인 페이지에서 그 주체로 승인 → 같은 호출을 다시 보낸 결과 · 감사 (두 번째 호출만 비교) */
  grant?: true
  expect: Outcome
  /** 이 호출의 감사 이벤트. null = 이벤트 없음 */
  audit: AuditBrief | null
}

const ASK = (confirmed: boolean) => ({ required: true, method: "ask", confirmed }) as const
/** URL 승인 감사. approvalId = 무작위 → 비교 전에 "<id>" 로 바꾼다 (brief) */
const URL_PENDING = { required: true, method: "url", confirmed: false, approvalId: "<id>" } as const
const URL_GRANTED = { required: true, method: "url", confirmed: true, approvalId: "<id>", approver: "u_kiosk" } as const
const CLIENT = (confirmed: boolean) => ({ required: true, method: "client", confirmed }) as const

const ROWS: Row[] = [
  {
    name: "별도 도구 (standalone)",
    caller: "plain",
    command: "ops.purge",
    input: { target: "t" },
    answer: "none",
    expect: { outcome: "success", value: { ok: "ops.purge", target: "t" } },
    audit: { outcome: "success" },
  },
  {
    name: "별도 도구 scopes 부족",
    caller: "reader",
    command: "ops.purge",
    input: { target: "t" },
    answer: "none",
    expect: { outcome: "denied", code: "PERMISSION_DENIED", reason: "scope" },
    audit: { outcome: "denied", code: "PERMISSION_DENIED" },
  },
  {
    name: "expose 숨김",
    caller: "plain",
    command: "secret.peek",
    input: {},
    answer: "none",
    expect: { outcome: "unknown", code: "UNKNOWN_COMMAND" },
    audit: { outcome: "hidden" },
  },
  {
    name: "expose 허용 표면 (web)",
    caller: "web",
    command: "secret.peek",
    input: {},
    answer: "none",
    expect: { outcome: "success", value: { ok: "secret.peek" } },
    audit: { outcome: "success" },
  },
  {
    name: "scopes 부족",
    caller: "reader",
    command: "posts.create",
    input: { title: "t" },
    answer: "none",
    expect: { outcome: "denied", code: "PERMISSION_DENIED", reason: "scope" },
    audit: { outcome: "denied", code: "PERMISSION_DENIED" },
  },
  {
    name: "anonymous 쓰기",
    caller: "anon",
    command: "posts.create",
    input: { title: "t" },
    answer: "none",
    expect: { outcome: "denied", code: "PERMISSION_DENIED", reason: "anonymous" },
    audit: { outcome: "denied", code: "PERMISSION_DENIED" },
  },
  {
    name: "authorize 통과",
    caller: "plain",
    command: "posts.guard",
    input: { mode: "ok" },
    answer: "none",
    expect: { outcome: "success", value: { ok: "posts.guard", mode: "ok" } },
    audit: { outcome: "success" },
  },
  {
    name: "authorize false",
    caller: "plain",
    command: "posts.guard",
    input: { mode: "deny" },
    answer: "none",
    expect: { outcome: "denied", code: "PERMISSION_DENIED", reason: "authorize" },
    audit: { outcome: "denied", code: "PERMISSION_DENIED" },
  },
  {
    name: "authorize 예외",
    caller: "plain",
    command: "posts.guard",
    input: { mode: "throw" },
    answer: "none",
    expect: { outcome: "denied", code: "PERMISSION_DENIED", reason: "authorize" },
    audit: { outcome: "denied", code: "PERMISSION_DENIED" },
  },
  {
    name: "ask 승인",
    caller: "plain",
    command: "posts.publish",
    input: { id: "p1" },
    answer: "yes",
    expect: { outcome: "success", value: { ok: "posts.publish", id: "p1" } },
    audit: { outcome: "success", approval: ASK(true) },
  },
  {
    name: "ask 거절",
    caller: "plain",
    command: "posts.publish",
    input: { id: "p1" },
    answer: "no",
    expect: { outcome: "denied", code: "INPUT_DECLINED" },
    audit: { outcome: "denied", code: "INPUT_DECLINED", approval: ASK(false) },
  },
  {
    name: "ask 물을 수 없음",
    caller: "plain",
    command: "posts.publish",
    input: { id: "p1" },
    answer: "none",
    expect: { outcome: "error", code: "INPUT_UNAVAILABLE" },
    audit: { outcome: "error", code: "INPUT_UNAVAILABLE", approval: ASK(false) },
  },
  {
    name: "client 확인 표시 없음",
    caller: "web",
    command: "posts.publish",
    input: { id: "p1" },
    answer: "none",
    expect: { outcome: "denied", code: "APPROVAL_REQUIRED", reason: "unconfirmed" },
    audit: { outcome: "denied", code: "APPROVAL_REQUIRED", approval: CLIENT(false) },
  },
  {
    name: "client 확인 표시",
    caller: "web",
    command: "posts.publish",
    input: { id: "p1" },
    answer: "yes",
    expect: { outcome: "success", value: { ok: "posts.publish", id: "p1" } },
    audit: { outcome: "success", approval: CLIENT(true) },
  },
  {
    name: "agent 행위자 (승인 수단을 모두 줘도)",
    caller: "agent",
    command: "posts.publish",
    input: { id: "p1" },
    answer: "yes",
    expect: { outcome: "denied", code: "APPROVAL_REQUIRED", reason: "human_required" },
    audit: { outcome: "denied", code: "APPROVAL_REQUIRED", approval: ASK(false) },
  },
  {
    name: "조건식 false",
    caller: "plain",
    command: "posts.update",
    input: { id: "p1" },
    answer: "none",
    expect: { outcome: "success", value: { ok: "posts.update", id: "p1", force: false } },
    audit: { outcome: "success", approval: { required: false } },
  },
  {
    name: "조건식 true · 승인",
    caller: "plain",
    command: "posts.update",
    input: { id: "p1", force: true },
    answer: "yes",
    expect: { outcome: "success", value: { ok: "posts.update", id: "p1", force: true } },
    audit: { outcome: "success", approval: ASK(true) },
  },
  {
    name: "조건식 true · client 표시 없음",
    caller: "web",
    command: "posts.update",
    input: { id: "p1", force: true },
    answer: "none",
    expect: { outcome: "denied", code: "APPROVAL_REQUIRED", reason: "unconfirmed" },
    audit: { outcome: "denied", code: "APPROVAL_REQUIRED", approval: CLIENT(false) },
  },
  // 폴더 정책 (mext.md §4 폴더 정책): _policy.ts 로 정한 규칙도 모든 표면에서 같은 판정
  {
    name: "정책 scopes 부족",
    caller: "reader",
    command: "vault.list",
    input: {},
    answer: "none",
    expect: { outcome: "denied", code: "PERMISSION_DENIED", reason: "scope" },
    audit: { outcome: "denied", code: "PERMISSION_DENIED" },
  },
  {
    name: "정책 scopes 보유",
    caller: "plain",
    command: "vault.list",
    input: {},
    answer: "none",
    expect: { outcome: "success", value: { ok: "vault.list" } },
    audit: { outcome: "success" },
  },
  {
    name: "정책 expose 숨김 (명령어가 열어도)",
    caller: "plain",
    command: "hidden.peek",
    input: {},
    answer: "none",
    expect: { outcome: "unknown", code: "UNKNOWN_COMMAND" },
    audit: { outcome: "hidden" },
  },
  {
    name: "정책 expose 허용 표면 (web)",
    caller: "web",
    command: "hidden.peek",
    input: {},
    answer: "none",
    expect: { outcome: "success", value: { ok: "hidden.peek" } },
    audit: { outcome: "success" },
  },
  {
    name: "정책 조건식 false (명령어 false)",
    caller: "plain",
    command: "gate.open",
    input: { id: "g1" },
    answer: "none",
    expect: { outcome: "success", value: { ok: "gate.open", id: "g1", force: false } },
    audit: { outcome: "success", approval: { required: false } },
  },
  {
    name: "정책 조건식 true · 승인 (명령어 false 로 못 풂)",
    caller: "plain",
    command: "gate.open",
    input: { id: "g1", force: true },
    answer: "yes",
    expect: { outcome: "success", value: { ok: "gate.open", id: "g1", force: true } },
    audit: { outcome: "success", approval: ASK(true) },
  },
  {
    name: "정책 조건식 true · client 표시 없음",
    caller: "web",
    command: "gate.open",
    input: { id: "g1", force: true },
    answer: "none",
    expect: { outcome: "denied", code: "APPROVAL_REQUIRED", reason: "unconfirmed" },
    audit: { outcome: "denied", code: "APPROVAL_REQUIRED", approval: CLIENT(false) },
  },
  {
    name: "하위 정책 항상 승인 · agent",
    caller: "agent",
    command: "gate.strict.close",
    input: { id: "g1" },
    answer: "yes",
    expect: { outcome: "denied", code: "APPROVAL_REQUIRED", reason: "human_required" },
    audit: { outcome: "denied", code: "APPROVAL_REQUIRED", approval: ASK(false) },
  },
  // URL 승인 (mext.md §4 URL 승인, 실험적): kiosk 표면 = url 방식. 승인 = 승인 페이지 grant (입력 · 주체 묶기 · 일회성)
  {
    name: "url 승인 전",
    caller: "kiosk",
    command: "posts.publish",
    input: { id: "p1" },
    answer: "none",
    expect: { outcome: "error", code: "INPUT_UNAVAILABLE" },
    audit: { outcome: "error", code: "INPUT_UNAVAILABLE", approval: URL_PENDING },
  },
  {
    name: "url 승인 후 같은 호출",
    caller: "kiosk",
    command: "posts.publish",
    input: { id: "p1" },
    answer: "none",
    grant: true,
    expect: { outcome: "success", value: { ok: "posts.publish", id: "p1" } },
    audit: { outcome: "success", approval: URL_GRANTED },
  },
  {
    name: "url agent 행위자 (allowAgent 없음)",
    caller: "kioskbot",
    command: "posts.publish",
    input: { id: "p1" },
    answer: "yes",
    expect: { outcome: "denied", code: "APPROVAL_REQUIRED", reason: "human_required" },
    audit: { outcome: "denied", code: "APPROVAL_REQUIRED", approval: { required: true, method: "url", confirmed: false } },
  },
]

interface Column {
  name: string
  /** 어댑터 기본 표면 (principal.surface 가 없을 때 감사 이벤트의 surface) */
  surface: string
  run(row: Row): Promise<Outcome>
}

// ---------------------------------------------------------------- 명세가 정한 차이 (열 이름 | 행 이름)

const UNAVAILABLE_2025: Exception = {
  expect: { outcome: "error", code: "INPUT_UNAVAILABLE" },
  audit: { outcome: "error", code: "INPUT_UNAVAILABLE", approval: ASK(false) },
  why: "mext.md §6: 2025-11-25 요청의 입력 요청 = INPUT_UNAVAILABLE (MRTR 은 2026-07-28 만)",
}

interface Exception {
  expect: Outcome
  audit: AuditBrief | null
  why: string
}

const MCP_2025 = ["mcp 2025 http", "mcp 2025 stdio"].flatMap((base) => (["execute", "split", "command"] as const).map((mode) => `${base} (${mode})`))

const EXCEPTIONS: Record<string, Exception> = {
  ...Object.fromEntries(
    MCP_2025.flatMap((column) =>
      ["ask 승인", "ask 거절", "조건식 true · 승인", "정책 조건식 true · 승인 (명령어 false 로 못 풂)"].map((row) => [`${column}|${row}`, UNAVAILABLE_2025]),
    ),
  ),
  "mext run|client 확인 표시": {
    expect: { outcome: "denied", code: "APPROVAL_REQUIRED", reason: "unconfirmed" },
    audit: { outcome: "denied", code: "APPROVAL_REQUIRED", approval: CLIENT(false) },
    why: "mext.md §4 승인: 로컬 실행 (mext run · 로컬 bin) 에는 확인 표시를 싣는 자리가 없다",
  },
  "mcp 2026 stdio (command)|expose 숨김": {
    expect: { outcome: "unknown", code: "UNKNOWN_COMMAND" },
    audit: null,
    why: "mext.md §11.1: tools: \"command\" + stdio = 숨김 기록 없음 (SDK 가 등록되지 않은 도구를 mext 코드 호출 없이 거부)",
  },
  "mcp 2025 stdio (command)|expose 숨김": {
    expect: { outcome: "unknown", code: "UNKNOWN_COMMAND" },
    audit: null,
    why: "mext.md §11.1: tools: \"command\" + stdio = 숨김 기록 없음",
  },
  ...Object.fromEntries(
    ["mcp 2026 stdio (command)", "mcp 2025 stdio (command)"].map((column) => [
      `${column}|정책 expose 숨김 (명령어가 열어도)`,
      {
        expect: { outcome: "unknown", code: "UNKNOWN_COMMAND" },
        audit: null,
        why: "mext.md §11.1: tools: \"command\" + stdio = 숨김 기록 없음 (폴더 정책으로 숨긴 명령어도 같다)",
      },
    ]),
  ),
  ...Object.fromEntries(
    (["execute", "split", "command"] as const).map((mode) => [
      `mext run --url (${mode})|ask 물을 수 없음`,
      {
        expect: { outcome: "error", code: "INPUT_UNAVAILABLE" },
        audit: null,
        why: "mext.md §5 · §11.1: 원격 CLI 는 서버의 InputRequiredResult 를 받고 TTY 가 없으면 로컬에서 INPUT_UNAVAILABLE. 서버에는 대기 라운드만 (감사 없음)",
      },
    ]),
  ),
  "http api v2|ask 물을 수 없음": {
    expect: { outcome: "input_required" },
    audit: null,
    why: "http.md §4.4: HTTP API 의 입력 요청 = 428 inputRequired (물을 수 없는 상태가 없다). 대기 라운드 = 감사 없음 (mext.md §11.1)",
  },
  "http api v1|ask 물을 수 없음": {
    expect: { outcome: "input_required" },
    audit: null,
    why: "http.md §4.4: 이전 버전도 같은 428 inputRequired",
  },
  // URL 승인 (mext.md §4 URL 승인)
  ...Object.fromEntries(
    MCP_2025.map((column) => [
      `${column}|url 승인 전`,
      {
        expect: { outcome: "error", code: "JSONRPC_-32042" },
        audit: { outcome: "error", code: "INPUT_UNAVAILABLE", approval: URL_PENDING },
        why: "mext.md §4 URL 승인: 2025-11-25 요청 = 표준 UrlElicitationRequiredError (-32042, 승인 URL). 판정 · 감사는 같다 (INPUT_UNAVAILABLE)",
      },
    ]),
  ),
  ...Object.fromEntries(
    (["execute", "split", "command"] as const).flatMap((mode) =>
      ["url 승인 전", "url 승인 후 같은 호출"].map((row) => [
        `mext run --url (${mode})|${row}`,
        {
          expect: { outcome: "error", code: "INPUT_UNAVAILABLE" },
          audit: null,
          why: "mext.md §4 URL 승인 · §11.1: 원격 CLI 는 url 입력 요청을 받아 TTY 가 없으면 로컬에서 INPUT_UNAVAILABLE (승인 확인은 입력 응답 재시도로만). 서버에는 대기 라운드만 (감사 없음)",
        },
      ]),
    ),
  ),
  ...Object.fromEntries(
    (["v1", "v2"] as const).flatMap((version) =>
      ["url 승인 전", "url 승인 후 같은 호출"].map((row) => [
        `http api ${version}|${row}`,
        {
          expect: { outcome: "input_required" },
          audit: null,
          why: "http.md §4.4 · mext.md §4 URL 승인: HTTP API 의 url 입력 요청 = 428 inputRequired. 승인 확인은 입력 응답 (mext-input-responses) 재시도로만. 대기 라운드 = 감사 없음",
        },
      ]),
    ),
  ),
}

/**
 * 명세에 근거가 없는 차이 (보고 대상). 이 칸은 적은 부분 (audit) 만 비교에서 뺀다. 결과 (응답) 는 그대로 비교한다.
 * 원격 CLI 는 경로를 서버 help 로 로컬에서 해석해 숨긴 명령어를 tools/call 없이 UNKNOWN_COMMAND 로 끝낸다 →
 * 서버가 호출 시도를 받지 못해 includeHidden 기록 (mext.md §11.1 "그 표면에서 호출하려 한 시도 1건") 이 없다.
 */
const GAPS: Record<string, { audit: true; note: string }> = Object.fromEntries(
  (["execute", "split", "command"] as const).flatMap((mode) =>
    ["expose 숨김", "정책 expose 숨김 (명령어가 열어도)"].map((row) => [
      `mext run --url (${mode})|${row}`,
      { audit: true, note: "원격 CLI 의 숨긴 명령어 호출 시도 = 서버 감사 기록 없음 (§11.1 기록 지점에 원격 CLI 미기재)" },
    ]),
  ),
)

// ---------------------------------------------------------------- 정규화

const OUTCOME: Record<string, Outcome["outcome"]> = {
  UNKNOWN_COMMAND: "unknown",
  PERMISSION_DENIED: "denied",
  APPROVAL_REQUIRED: "denied",
  INPUT_DECLINED: "denied",
  INPUT_UNAVAILABLE: "error",
}

function fromError(error: { code: string; reason?: unknown }): Outcome {
  return {
    outcome: OUTCOME[error.code] ?? "error",
    code: error.code,
    ...(typeof error.reason === "string" && error.code !== "UNKNOWN_COMMAND" ? { reason: error.reason } : {}),
  }
}

/** 기대값과 같은 키만 비교 (reason 은 PERMISSION_DENIED · APPROVAL_REQUIRED 만 행에 적는다) */
function project(actual: Outcome, expected: Outcome): Outcome {
  const out: Outcome = { outcome: actual.outcome }
  if (actual.code !== undefined) out.code = actual.code
  if (expected.reason !== undefined || (actual.reason !== undefined && (actual.code === "PERMISSION_DENIED" || actual.code === "APPROVAL_REQUIRED")))
    out.reason = actual.reason
  if (actual.outcome === "success") out.value = actual.value
  return out
}

/** MCP tools/call 결과 (JSON-RPC 응답) */
function fromMcp(message: { result?: any; error?: any }): Outcome {
  if (message.error) {
    // tools: "command" 의 등록되지 않은 도구 = SDK 의 없는 도구 오류 (mext.md §4 표면별 노출)
    if (/not found|unknown tool/i.test(String(message.error.message))) return { outcome: "unknown", code: "UNKNOWN_COMMAND" }
    return { outcome: "error", code: `JSONRPC_${message.error.code}`, value: message.error.message }
  }
  const result = message.result
  if (result.resultType === "input_required") return { outcome: "input_required" }
  if (result.isError) {
    const error = result.structuredContent?.error
    if (error) return fromError(error)
    // 등록되지 않은 도구 (2025 stdio 등) = isError 텍스트
    const text = String(result.content?.[0]?.text ?? "")
    if (/not found|unknown tool/i.test(text)) return { outcome: "unknown", code: "UNKNOWN_COMMAND" }
    return { outcome: "error", code: "TOOL_ERROR", value: text }
  }
  return { outcome: "success", value: result.structuredContent }
}

function fromCli(run: { code: number; stdout: string; stderr: string }): Outcome {
  if (run.code === 0) return { outcome: "success", value: JSON.parse(run.stdout) }
  // --json 오류 본문 = 들여쓴 JSON. 앞의 확인 프롬프트 ("Run x with {...}? [y/N] ") 는 건너뛴다
  const start = run.stderr.indexOf("{\n")
  if (start < 0) return { outcome: "error", code: `EXIT_${run.code}`, value: run.stderr }
  return fromError(JSON.parse(run.stderr.slice(start)))
}

// ---------------------------------------------------------------- 표면별 호출

let config: MextConfig
let registry: Registry
const servers = new Map<ToolExposure, McpHttpServer>()

before(async () => {
  config = await loadConfig(FIXTURE)
  registry = await loadRegistry(join(FIXTURE, "commands"))
  for (const tools of ["execute", "split", "command"] as const) {
    servers.set(
      tools,
      await startMcpHttpServer({ registry, auth: config.auth!, approval: config.approval!, state: config.state!, audit: config.audit!, api: config.api!, tools, server: { port: 0 } }),
    )
  }
})
after(async () => {
  for (const server of servers.values()) await server.close()
})

const tokenOf = (caller: CallerName): string | undefined => (caller === "anon" ? undefined : caller)

async function mextCli(argv: string[], options: { env?: Record<string, string>; tty?: string } = {}) {
  let stdout = ""
  let stderr = ""
  const code = await runCli(argv, {
    cwd: FIXTURE,
    isTTY: options.tty !== undefined,
    env: options.env ?? {},
    stdin: Readable.from(options.tty !== undefined ? [options.tty] : []),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  })
  return { code, stdout, stderr }
}

/** mext run 인자: 경로 · 입력 · 승인 */
function cliArgs(row: Row): { argv: string[]; tty?: string } {
  const argv = [...row.command.split("."), "--input-json", JSON.stringify(row.input), "--json"]
  if (row.answer === "yes") argv.push("--yes")
  return row.answer === "no" ? { argv, tty: "n\n" } : { argv }
}

const localCli: Column = {
  name: "mext run",
  surface: "cli",
  async run(row) {
    state.principal = CALLERS[row.caller]
    const { argv, tty } = cliArgs(row)
    return fromCli(await mextCli(["run", ...argv], tty === undefined ? {} : { tty }))
  },
}

function remoteCli(tools: ToolExposure): Column {
  return {
    name: `mext run --url (${tools})`,
    surface: "mcp",
    async run(row) {
      const token = tokenOf(row.caller)
      const { argv, tty } = cliArgs(row)
      const env: Record<string, string> = token === undefined ? {} : { MEXT_TOKEN: token }
      return fromCli(await mextCli(["run", "--url", servers.get(tools)!.url, ...argv], { env, ...(tty === undefined ? {} : { tty }) }))
    },
  }
}

/** 노출 방식별 tools/call params */
function toolCall(tools: ToolExposure, row: Row): { name: string; arguments: Record<string, unknown> } {
  // command 노출 · 별도 도구 (mext.md §12.2) = 명령어 ID 도구, 인자 = input
  if (tools === "command" || registry.commands.get(row.command)?.command.tool === "standalone") return { name: row.command, arguments: row.input }
  const name = tools === "split" ? (registry.commands.get(row.command)?.command.readOnly ? "query" : "mutate") : "execute"
  return { name, arguments: { command: row.command, args: row.input } }
}

/** 2026-07-28: 승인 수단 = _meta 확인 표시 + elicitation 선언, input_required 에 답해 1회 재시도 */
function meta2026(answer: Answer): Record<string, unknown> {
  return answer === "yes" ? { ...MARK, ...ELICIT } : answer === "no" ? ELICIT : {}
}

function responses(inputRequests: Record<string, unknown>, answer: Answer): Record<string, unknown> {
  return Object.fromEntries(
    Object.keys(inputRequests).map((key) => [key, answer === "yes" ? { action: "accept", content: { confirm: true } } : { action: "decline" }]),
  )
}

function mcpHttp2026(tools: ToolExposure): Column {
  return {
    name: `mcp 2026 http (${tools})`,
    surface: "mcp",
    async run(row) {
      const url = servers.get(tools)!.url
      const token = tokenOf(row.caller)
      const params = toolCall(tools, row)
      const options = { ...(token === undefined ? {} : { token }), meta: meta2026(row.answer) }
      let message = await readRpc(await rpc(url, "tools/call", params, options))
      if (message.result?.resultType === "input_required" && row.answer !== "none") {
        const retry = { ...params, inputResponses: responses(message.result.inputRequests, row.answer), ...(message.result.requestState ? { requestState: message.result.requestState } : {}) }
        message = await readRpc(await rpc(url, "tools/call", retry, options))
      }
      return fromMcp(message)
    },
  }
}

function mcpHttp2025(tools: ToolExposure): Column {
  return {
    name: `mcp 2025 http (${tools})`,
    surface: "mcp",
    async run(row) {
      const token = tokenOf(row.caller)
      const params = { ...toolCall(tools, row), ...(row.answer === "yes" ? { _meta: MARK } : {}) }
      return fromMcp(await readRpc(await legacyRpc(servers.get(tools)!.url, "tools/call", params, token === undefined ? {} : { token })))
    },
  }
}

async function withStdio<T>(tools: ToolExposure, caller: CallerName, run: (client: StdioClient) => Promise<T>): Promise<T> {
  const client = new StdioClient()
  const server = serveMcpStdio({ registry, principal: CALLERS[caller], approval: config.approval!, state: config.state!, audit: config.audit!, tools, stdin: client.stdin, stdout: client.stdout })
  try {
    return await run(client)
  } finally {
    client.stdin.end()
    await server.closed.catch(() => {})
  }
}

let stdioId = 0
async function stdioSend(client: StdioClient, params: Record<string, unknown>): Promise<{ result?: any; error?: any }> {
  const id = ++stdioId
  client.send({ id, method: "tools/call", params })
  return client.next((m) => m.id === id && ("result" in m || "error" in m))
}

function mcpStdio2026(tools: ToolExposure): Column {
  return {
    name: `mcp 2026 stdio (${tools})`,
    surface: "stdio",
    run: (row) =>
      withStdio(tools, row.caller, async (client) => {
        const params = toolCall(tools, row)
        const _meta = envelope(meta2026(row.answer))
        let message = await stdioSend(client, { ...params, _meta })
        if (message.result?.resultType === "input_required" && row.answer !== "none") {
          const retry = { ...params, _meta, inputResponses: responses(message.result.inputRequests, row.answer), ...(message.result.requestState ? { requestState: message.result.requestState } : {}) }
          message = await stdioSend(client, retry)
        }
        return fromMcp(message)
      }),
  }
}

function mcpStdio2025(tools: ToolExposure): Column {
  return {
    name: `mcp 2025 stdio (${tools})`,
    surface: "stdio",
    run: (row) =>
      withStdio(tools, row.caller, async (client) => {
        await client.legacy("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "parity", version: "1" } })
        client.send({ method: "notifications/initialized" })
        return fromMcp(await stdioSend(client, { ...toolCall(tools, row), ...(row.answer === "yes" ? { _meta: MARK } : {}) }))
      }),
  }
}

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url")

function httpApi(version: "v1" | "v2"): Column {
  return {
    name: `http api ${version}`,
    surface: "http",
    async run(row) {
      const base = new URL(servers.get("execute")!.url).origin
      const token = tokenOf(row.caller)
      const headers: Record<string, string> = { "content-type": "application/json", "mext-request": "1" }
      if (token !== undefined) headers.authorization = `Bearer ${token}`
      if (row.answer === "yes") headers["mext-approval"] = "confirmed"
      const send = async (extra: Record<string, string> = {}) => {
        const response = await fetch(`${base}/${version}/actions/${row.command}`, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(row.input) })
        const text = await response.text()
        return { status: response.status, body: text === "" ? undefined : JSON.parse(text) }
      }
      let r = await send()
      if (r.status === 428 && r.body?.inputRequired && row.answer !== "none") {
        r = await send({ "mext-input-responses": b64(responses(r.body.inputRequired.requests, row.answer)) })
      }
      if (r.status === 200) return { outcome: "success", value: r.body }
      if (r.status === 428 && r.body?.inputRequired) return { outcome: "input_required" }
      return fromError(r.body.error)
    },
  }
}

const MODES: ToolExposure[] = ["execute", "split", "command"]
const COLUMNS: Column[] = [
  localCli,
  ...MODES.map(remoteCli),
  ...MODES.map(mcpHttp2026),
  ...MODES.map(mcpHttp2025),
  ...MODES.map(mcpStdio2026),
  ...MODES.map(mcpStdio2025),
  httpApi("v2"),
  httpApi("v1"),
]

// ---------------------------------------------------------------- 감사

interface AuditSeen extends AuditBrief {
  command: string
  actor?: string
  surface: string
}

function brief(event: AuditEvent): AuditSeen {
  return {
    command: event.command,
    outcome: event.outcome,
    ...(event.error?.code !== undefined ? { code: event.error.code } : {}),
    ...(event.approval !== undefined ? { approval: event.approval.approvalId === undefined ? event.approval : { ...event.approval, approvalId: "<id>" } } : {}),
    ...(event.actor?.kind !== undefined ? { actor: event.actor.kind } : {}),
    surface: event.surface,
  }
}

function expectedAudit(row: Row, column: Column, audit: AuditBrief | null): AuditSeen[] {
  if (audit === null) return []
  const caller = CALLERS[row.caller] as { surface?: string; actor?: { kind: string } }
  return [
    {
      command: row.command,
      ...audit,
      ...(caller.actor ? { actor: caller.actor.kind } : {}),
      surface: caller.surface ?? column.surface,
    },
  ]
}

/** MCP 어댑터의 숨김 기록 = 응답 뒤로 미룬다 (mext.md §11.1). 기대 건수가 찰 때까지 잠깐 기다린다 */
async function settle(count: number): Promise<void> {
  for (let i = 0; i < 50 && state.events.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 5))
  await new Promise((resolve) => setImmediate(resolve))
}

// ---------------------------------------------------------------- 매트릭스

describe("표면 간 정책 동등성 (fixtures/parity)", () => {
  for (const column of COLUMNS) {
    test(column.name, async () => {
      const mismatches: unknown[] = []
      for (const row of ROWS) {
        const exception = EXCEPTIONS[`${column.name}|${row.name}`]
        const expect = exception?.expect ?? row.expect
        const audit = expectedAudit(row, column, exception ? exception.audit : row.audit)
        state.events.length = 0
        state.store = memoryState()
        state.pages.length = 0
        if (row.grant) {
          // 첫 호출 = 승인 요청. 승인 페이지 = 그 주체로 grant. 두 번째 호출만 비교
          await column.run(row)
          await settle(1)
          const approvals = createApprovals(config.approval, config.state)!
          for (const id of new Set(state.pages)) await approvals.grant(id, { principalId: CALLERS[row.caller].id })
          state.events.length = 0
        }
        const actual = await column.run(row)
        await settle(audit.length)
        const seen = state.events.map(brief)
        const got = project(actual, expect)
        const auditOk = GAPS[`${column.name}|${row.name}`]?.audit === true || isDeepEqual(seen, audit)
        if (!isDeepEqual(got, expect) || !auditOk) {
          mismatches.push({ row: row.name, expect, got: actual, audit, seen })
        } else if (exception) {
          // 예외가 실제로 필요한지: 행의 기본 기대값으로도 맞으면 예외 표가 낡은 것
          const base = expectedAudit(row, column, row.audit)
          if (isDeepEqual(project(actual, row.expect), row.expect) && isDeepEqual(seen, base)) mismatches.push({ row: row.name, stale: exception.why })
        }
      }
      assert.deepEqual(mismatches, [], `${column.name}: ${mismatches.length} cell(s) differ`)
    })
  }

  test("예외 · 미기재 표: 모든 키가 있는 열 · 행을 가리키고, 예외는 명세 근거가 있다", () => {
    const columns = new Set(COLUMNS.map((c) => c.name))
    const rows = new Set(ROWS.map((r) => r.name))
    for (const key of Object.keys(GAPS)) {
      const [column, row] = key.split("|") as [string, string]
      assert.ok(columns.has(column) && rows.has(row), `unknown cell: ${key}`)
      assert.equal(EXCEPTIONS[key], undefined, `both tables: ${key}`)
    }
    for (const [key, exception] of Object.entries(EXCEPTIONS)) {
      const [column, row] = key.split("|") as [string, string]
      assert.ok(columns.has(column), `unknown column: ${key}`)
      assert.ok(rows.has(row), `unknown row: ${key}`)
      assert.match(exception.why, /§/, key)
    }
  })
})

function isDeepEqual(a: unknown, b: unknown): boolean {
  try {
    assert.deepEqual(a, b)
    return true
  } catch {
    return false
  }
}
