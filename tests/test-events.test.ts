import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { cp, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { loadConfig, runCli, type CliIo } from "@obov/mext"
import { DEMO_TOKENS } from "../examples/11-todo-app/demo-tokens.ts"
import { loadProfiles } from "../packages/mext/src/inspect/profiles.ts"
import { eventsStep } from "../packages/mext/src/cli/test-events.ts"
import { compareReports, type TestReport } from "../packages/mext/src/cli/test.ts"

// mext test events 단계 (specs/extensions.md §6 'events 단계'): 이 프로젝트의 서버를 프로세스 안에서 + 가상 callback 호스트.
// 주체 A · B 구독 → A 로 발행 → A 수신 (서명 검증) · B 미수신 (격리). 판정 = received (2xx) 까지

// examples/11-todo-app 의 mext.config.ts 는 import 때 process.env 를 읽는다. bun test = 모든 파일이 한 프로세스라
// 그 describe 안에서만 설정 · 복원하고, 예제는 임시 복사본 (다른 경로 = 다른 모듈 캐시) 에서 읽는다
const EXAMPLE_ENV = { TODO_EVENTS: "1", TODO_EVENT_CALLBACK_HOSTS: "connectors.api.openai.com" } as const

const root = join(import.meta.dirname, "..")
const bin = join(root, "packages/mext/src/cli/bin.ts")

let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-test-events-"))
})
after(() => rmSync(tmp, { recursive: true, force: true }))

type Item = { status: string; message: string }
type Report = { ok: boolean; steps: { name: string; status: string; items: Item[] }[] }

interface FixtureOptions {
  events?: boolean
  examples?: boolean
  /** note.tagged 를 같은 명령어가 함께 낸다 (노출 이벤트 2개) */
  second?: boolean
  /** config.state (영속 · 공유 state 대역) */
  state?: boolean
  /** note.created scopes (주체에 없음 = 구독 Forbidden) */
  eventScopes?: boolean
  /** notes.add scopes (주체에 없음 = PERMISSION_DENIED) */
  commandScopes?: boolean
  /** note.created 구독 인자 필수 */
  requiredArgs?: boolean
}

/** 시험 프로젝트: note.created (canReceive = 소유자만, FIXTURE_LEAK=1 = 누구나) · notes.add (examples) · 토큰 a · b */
async function fixture(name: string, options: FixtureOptions = {}): Promise<string> {
  const dir = join(tmp, name)
  mkdirSync(join(dir, "commands/notes"), { recursive: true })
  mkdirSync(join(dir, "inspect"), { recursive: true })
  await symlink(join(root, "node_modules"), join(dir, "node_modules"), "dir")
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, type: "module", private: true }))
  const receive = `canReceive: (payload, subscriber) => {
    if (process.env.FIXTURE_LEAK === "throw") throw new Error("authz down")
    return process.env.FIXTURE_LEAK === "1" || payload.owner === subscriber.id
  },`
  writeFileSync(
    join(dir, "events.ts"),
    `import { z } from "zod"
import { defineEvent } from "@obov/mext"
export const noteCreated = defineEvent({
  name: "note.created",
  description: "A note was added",
  payload: z.object({ id: z.string(), owner: z.string() }),
  ${options.eventScopes ? 'scopes: ["notes:admin"],' : ""}
  ${options.requiredArgs ? "arguments: z.object({ tag: z.string() })," : ""}
  ${receive}
  external: { schema: z.object({ id: z.string() }), data: (p) => ({ id: p.id }) },
})
export const noteTagged = defineEvent({
  name: "note.tagged",
  description: "A note was tagged",
  payload: z.object({ id: z.string(), owner: z.string() }),
  ${receive}
})
`,
  )
  const events = options.second ? "[noteCreated, noteTagged]" : "[noteCreated]"
  writeFileSync(
    join(dir, "commands/notes/add.ts"),
    `import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { noteCreated, noteTagged } from "../../events.ts"
let n = 0
export default defineCommand({
  description: "Add a note",
  input: z.object({ text: z.string() }),
  ${options.examples === false ? "" : 'examples: [{ text: "hello" }],'}
  ${options.commandScopes ? 'scopes: ["notes:write"],' : ""}
  events: ${events},
  execute({ text }, ctx) {
    const id = "n-" + ++n
    ctx.emit("note.created", { id, owner: ctx.principal.id })
    ${options.second ? 'ctx.emit("note.tagged", { id, owner: ctx.principal.id })' : ""}
    return { id, text }
  },
})
`,
  )
  writeFileSync(
    join(dir, "mext.config.ts"),
    `import { ANONYMOUS, defineConfig, memoryState, unauthenticated } from "@obov/mext"
import { noteCreated, noteTagged } from "./events.ts"
const TOKENS: Record<string, string> = { "token-a": "alice", "token-b": "bob" }
export default defineConfig({
  auth({ authorization }) {
    if (authorization === undefined) return ANONYMOUS
    const id = TOKENS[authorization.replace(/^Bearer\\s+/i, "")]
    if (id === undefined) throw unauthenticated("invalid_token")
    return { id, kind: "token", scopes: [] }
  },
  ${options.state ? "state: memoryState()," : ""}
  ${options.events === false ? "" : `events: { mcp: { expose: ${events}, callbackHosts: ["10.0.0.1", "hooks.example.com"] } },`}
})
`,
  )
  writeFileSync(
    join(dir, "inspect/profiles.json"),
    JSON.stringify({ default: "a", profiles: { a: { token: { env: "A_TOKEN" } }, anon: {}, b: { token: { env: "B_TOKEN" } } } }),
  )
  return dir
}

const TOKENS = { A_TOKEN: "token-a", B_TOKEN: "token-b" }

async function step(dir: string, env: Record<string, string>, extra: Partial<Parameters<typeof eventsStep>[0]> = {}) {
  const config = await loadConfig(dir)
  return eventsStep({ cwd: dir, config, profiles: loadProfiles(dir, { env }), env, primary: "a", waitMs: 1_000, ...extra })
}

/** 서버 → 가상 호스트 요청의 webhook-signature 를 바꾼다. only = 그 종류만 (verification · event) */
function tamper(only?: "verification" | "event") {
  return (send: typeof fetch): typeof fetch =>
    async (url, init) => {
      const verification = typeof init?.body === "string" && init.body.includes('"type":"verification"')
      if (only !== undefined && (only === "verification") !== verification) return send(url, init)
      const headers = { ...(init?.headers as Record<string, string>), "webhook-signature": "v1,AAAA" }
      return send(url, { ...init, headers })
    }
}

describe("events 단계 (가상 callback 호스트)", () => {
  let dir: string
  before(async () => {
    dir = await fixture("notes")
  })

  test("pass: a · b 구독 (challenge) → a 로 notes.add 예시 → a 수신 (서명 ok) · b 미수신. callback 호스트 = allowlist 의 첫 이름 (IP 리터럴 제외)", async () => {
    const result = await step(dir, TOKENS)
    assert.deepEqual(result, {
      name: "events",
      status: "pass",
      items: [
        { status: "pass", message: "note.created: subscribe as a: challenge answered (signature ok)" },
        { status: "pass", message: "note.created: subscribe as b: challenge answered (signature ok)" },
        { status: "pass", message: 'note.created: notes.add {"text":"hello"} as a: a received it (signature ok, 2xx)' },
        { status: "pass", message: "note.created: b did not receive a's event (canReceive)" },
      ],
    })
    // --events-as = 순서대로 A · B
    const swapped = await step(dir, TOKENS, { subjects: ["b", "a"] })
    assert.equal(swapped.status, "pass")
    assert.equal(swapped.items[2]!.message, 'note.created: notes.add {"text":"hello"} as b: b received it (signature ok, 2xx)')
  })

  test("격리 깨짐 (canReceive 가 다른 주체도 허용) = fail", async () => {
    process.env.FIXTURE_LEAK = "1"
    try {
      const result = await step(dir, TOKENS)
      assert.equal(result.status, "fail")
      assert.deepEqual(result.items.at(-1), { status: "fail", message: "note.created: b received a's event (canReceive lets another subject receive it)" })
      assert.equal(result.items[2]!.status, "pass")
    } finally {
      delete process.env.FIXTURE_LEAK
    }
  })

  test("canReceive 예외 = a 미수신 fail (서버 보고를 붙인다)", async () => {
    process.env.FIXTURE_LEAK = "throw"
    try {
      const result = await step(dir, TOKENS, { waitMs: 300 })
      assert.equal(result.status, "fail")
      assert.match(result.items[2]!.message, /^note\.created: notes\.add \{"text":"hello"\} as a: a did not receive it within 0\.3s \(server: note\.created canReceive failed for sub_\w+ \(authz down\)\)$/)
    } finally {
      delete process.env.FIXTURE_LEAK
    }
  })

  test("서명 불일치 = fail: verification 요청 (구독 실패, 발행 안 함) · 이벤트 전달", async () => {
    const verification = await step(dir, TOKENS, { intercept: tamper("verification") })
    assert.equal(verification.status, "fail")
    assert.deepEqual(verification.items, [
      { status: "fail", message: "note.created: subscribe as a: verification request signature mismatch" },
      { status: "fail", message: "note.created: subscribe as b: verification request signature mismatch" },
    ])
    const event = await step(dir, TOKENS, { intercept: tamper("event") })
    assert.equal(event.status, "fail")
    assert.deepEqual(event.items.slice(2), [
      { status: "fail", message: 'note.created: notes.add {"text":"hello"} as a: callback to a: signature mismatch' },
      { status: "pass", message: "note.created: b did not receive a's event (canReceive)" },
    ])
  })

  test("이벤트 2개를 같은 명령어로: 이벤트마다 (주체, 이벤트) URL · secret, 앞 이벤트 구독이 다음 발행에 섞이지 않는다 = pass", async () => {
    const result = await step(await fixture("two-events", { second: true }), TOKENS)
    assert.equal(result.status, "pass", JSON.stringify(result.items))
    assert.deepEqual(result.items.map((i) => i.message), [
      "note.created: subscribe as a: challenge answered (signature ok)",
      "note.created: subscribe as b: challenge answered (signature ok)",
      'note.created: notes.add {"text":"hello"} as a: a received it (signature ok, 2xx)',
      "note.created: b did not receive a's event (canReceive)",
      "note.tagged: subscribe as a: challenge answered (signature ok)",
      "note.tagged: subscribe as b: challenge answered (signature ok)",
      'note.tagged: notes.add {"text":"hello"} as a: a received it (signature ok, 2xx)',
      "note.tagged: b did not receive a's event (canReceive)",
    ])
  })

  test("challenge 가 가상 호스트에 오지 않은 구독 = fail. config.state 는 실행마다 메모리 (이전 실행의 검증 캐시로 건너뛰지 않는다)", async () => {
    // 중간에서 verification 에 대신 답한다 (가상 호스트는 challenge 를 받지 못함)
    const answer = (send: typeof fetch): typeof fetch =>
      async (url, init) => {
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { type?: string; challenge?: string }) : {}
        return body.type === "verification" ? Response.json({ challenge: body.challenge }) : send(url, init)
      }
    const stateful = await fixture("stateful", { state: true })
    const skipped = await step(stateful, TOKENS, { intercept: answer })
    assert.equal(skipped.status, "fail")
    assert.deepEqual(skipped.items, [
      { status: "fail", message: "note.created: subscribe as a: subscribed without a verification request" },
      { status: "fail", message: "note.created: subscribe as b: subscribed without a verification request" },
    ])
    // 같은 config (같은 state 객체) 로 다시 = 매번 challenge
    for (let i = 0; i < 2; i++) assert.equal((await step(stateful, TOKENS)).status, "pass")
  })

  test("warn · info: 구독 거부 (Forbidden) · 발행 명령어 거부 (PERMISSION_DENIED) = warn (미검증), 구독 인자 필수 = info (skip)", async () => {
    const forbidden = await step(await fixture("event-scopes", { eventScopes: true }), TOKENS)
    assert.equal(forbidden.status, "warn")
    assert.deepEqual(forbidden.items.map((i) => i.status), ["warn", "warn"])
    assert.match(forbidden.items[0]!.message, /^note\.created: subscribe as a: -32024 Forbidden \(rejected by the server; not verified\)$/)
    const denied = await step(await fixture("command-scopes", { commandScopes: true }), TOKENS)
    assert.equal(denied.status, "warn")
    assert.deepEqual(denied.items.at(-1)!.status, "warn")
    assert.match(denied.items.at(-1)!.message, /^note\.created: notes\.add \{"text":"hello"\} as a: PERMISSION_DENIED \(rejected by the server; not verified\): /)
    const args = await step(await fixture("required-args", { requiredArgs: true }), TOKENS)
    assert.deepEqual(args, { name: "events", status: "skip", items: [{ status: "info", message: "note.created: subscription arguments are required (not checked)" }] })
  })

  test("주체 토큰 없음 = skip (미검증): A 값 없음 · B 후보 값 없음 · 토큰 없는 프로필 지정", async () => {
    const noA = await step(dir, { B_TOKEN: "token-b" })
    assert.deepEqual(noA, { name: "events", status: "skip", items: [{ status: "info", message: "profile a needs A_TOKEN: not verified" }] })
    const noB = await step(dir, { A_TOKEN: "token-a" })
    assert.deepEqual(noB.items, [{ status: "info", message: "profile b needs B_TOKEN: not verified (second subject; or --events-as <a>,<b>)" }])
    const anon = await step(dir, TOKENS, { subjects: ["a", "anon"] })
    assert.deepEqual(anon.items, [{ status: "info", message: "profile anon has no token: not verified (subscriptions need an authenticated subject)" }])
  })

  test("events.mcp 없음 = skip · 발행 명령어 (examples) 없음 = skip + info", async () => {
    const none = await step(await fixture("no-events", { events: false }), TOKENS)
    assert.deepEqual(none, { name: "events", status: "skip", items: [{ status: "info", message: "no events.mcp in mext.config.ts" }] })
    const noExample = await step(await fixture("no-examples", { examples: false }), TOKENS)
    assert.deepEqual(noExample, { name: "events", status: "skip", items: [{ status: "info", message: "note.created: no command declares it with examples (nothing to trigger)" }] })
  })
})

test("--baseline: 기준에 없는 단계가 지금 skip = 차이 아님. skip 아닌 새 단계 · 기준에 있던 단계 = 차이", () => {
  const old: TestReport = { target: "openai", ok: true, steps: [{ name: "codex", status: "skip", items: [{ status: "info", message: "--no-codex" }] }] }
  const events = (status: "skip" | "pass"): TestReport["steps"][number] => ({ name: "events", status, items: [{ status: status === "skip" ? "info" : "pass", message: "x" }] })
  assert.deepEqual(compareReports(old, { ...old, steps: [...old.steps, events("skip")] }), [])
  assert.deepEqual(compareReports(old, { ...old, steps: [...old.steps, events("pass")] }), [
    { kind: "status", step: "events", baseline: null, current: "pass" },
    { kind: "added", step: "events", item: { status: "pass", message: "x" } },
  ])
  assert.equal(compareReports({ ...old, steps: [...old.steps, events("pass")] }, { ...old, steps: [...old.steps, events("skip")] }).length, 3)
})

async function mextTest(cwd: string, argv: string[], env: Record<string, string> = {}) {
  let stdout = ""
  let stderr = ""
  const io: Partial<CliIo> = {
    cwd,
    isTTY: false,
    env,
    stdin: Readable.from([]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  }
  const code = await runCli(["test", ...argv], io)
  return { code, stdout, stderr }
}

describe("examples/11-todo-app (TODO_EVENTS=1, mext dev)", () => {
  let child: ChildProcessWithoutNullStreams
  let dir: string
  let url: string
  const saved = Object.fromEntries(Object.keys(EXAMPLE_ENV).map((k) => [k, process.env[k]]))
  before(async () => {
    Object.assign(process.env, EXAMPLE_ENV)
    dir = join(tmp, "11-todo-app")
    await cp(join(root, "examples/11-todo-app"), dir, { recursive: true, filter: (src) => !/[/\\](node_modules|\.mext|logs)$/.test(src) })
    await symlink(join(root, "node_modules"), join(dir, "node_modules"), "dir")
    child = spawn(process.execPath, [...process.execArgv.filter((a) => !a.startsWith("--test")), bin, "dev", "--port", "0"], {
      cwd: dir,
      env: { ...process.env, TODO_LOG_DIR: join(tmp, "todo-logs") },
    })
    let stderr = ""
    child.stderr.setEncoding("utf8")
    url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for mext dev\n${stderr}`)), 20_000)
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk
        const m = /listening on (\S+)/.exec(stderr)
        if (m) {
          clearTimeout(timer)
          resolve(m[1]!)
        }
      })
    })
  })
  after(() => {
    child.kill()
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  const env = { TODO_HOST_TOKEN: DEMO_TOKENS.host, TODO_OTHER_TOKEN: DEMO_TOKENS.other }

  test("events 단계 pass: host (demo-host) · other (ada), todo.created = todos.add 예시. 기존 단계 그대로", async () => {
    const r = await mextTest(dir, ["--target", "openai", "--json", "--no-codex"], env)
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const report = JSON.parse(r.stdout) as Report
    assert.deepEqual(report.steps.map((s) => [s.name, s.status]), [["artifacts", "pass"], ["server", "pass"], ["mock-host", "pass"], ["codex", "skip"], ["events", "pass"], ["manual", "manual"]])
    assert.deepEqual(report.steps.find((s) => s.name === "events")!.items.map((i) => i.message), [
      "todo.created: subscribe as host: challenge answered (signature ok)",
      "todo.created: subscribe as other: challenge answered (signature ok)",
      'todo.created: todos.add {"text":"Buy milk"} as host: host received it (signature ok, 2xx)',
      "todo.created: other did not receive host's event (canReceive)",
    ])
    const text = await mextTest(dir, ["--target", "openai", "--no-codex", "--events-as", "host,other"], env)
    assert.match(text.stdout, /\n5\. events {2}pass\n/)
    assert.match(text.stdout, /\n6\. manual checklist {2}manual\n/)
  })

  test("--url · MEXT_URL = skip (원격 callback 점검 안 함) · --events-as 사용법 오류", async () => {
    for (const [argv, extra, reason] of [
      [["--url", url], {}, /^--url: /],
      [[], { MEXT_URL: url }, /^MEXT_URL: /],
    ] as const) {
      const r = await mextTest(dir, ["--target", "openai", "--json", "--no-codex", ...argv], { ...env, ...extra })
      const events = (JSON.parse(r.stdout) as Report).steps.find((s) => s.name === "events")!
      assert.equal(events.status, "skip")
      assert.match(events.items[0]!.message, reason)
    }
    for (const value of ["host", "host,host", "host,nobody"]) {
      const r = await mextTest(dir, ["--target", "openai", "--events-as", value], env)
      assert.equal(r.code, 2, `${value}: ${r.stderr}`)
    }
  })
})
