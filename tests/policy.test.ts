import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { z } from "zod"
import {
  applyPolicies,
  buildProject,
  defineCommand,
  definePolicy,
  invoke,
  isMextError,
  loadRegistry,
  MextBuildError,
  registryManifestHash,
  runCli,
  type BuildManifest,
  type Command,
  type CommandContext,
  type Principal,
} from "@obov/mext"
import { loadBuild } from "@obov/mext/start"

// 폴더 정책 (specs/mext.md §4 폴더 정책): commands/<폴더>/_policy.ts = 그 아래 모든 명령어의 scopes · expose · needsApproval.
// 합치기 = 좁히기만. 합친 값이 그 명령어의 값 (판정 · help · manifest · OpenAPI · mext start 가 같은 값)

const repo = join(import.meta.dirname, "..")
const tmpRoots: string[] = []
after(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true })
})

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "mext-policy-"))
  tmpRoots.push(dir)
  symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "dir")
  const all: Record<string, string> = {
    "package.json": `${JSON.stringify({ name: "policy-fixture", private: true, type: "module", dependencies: { "@obov/mext": "*", zod: "*" } })}\n`,
    ...files,
  }
  for (const [file, content] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  return dir
}

function cmd(fields: string, input = "z.object({})"): string {
  return [
    'import { z } from "zod"',
    'import { defineCommand } from "@obov/mext"',
    `export default defineCommand({ description: "test", input: ${input}, ${fields} execute: (input) => ({ ok: true, input }) })`,
    "",
  ].join("\n")
}

function policy(body: string): string {
  return `import { definePolicy } from "@obov/mext"\nexport default definePolicy(${body})\n`
}

async function mext(argv: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = ""
  let stderr = ""
  const code = await runCli(argv, {
    cwd,
    env: {},
    isTTY: false,
    stdin: Readable.from([]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  })
  return { code, stdout, stderr }
}

async function issuesOf(run: Promise<unknown>): Promise<{ code: string; file?: string; message: string }[]> {
  try {
    await run
  } catch (error) {
    assert.ok(error instanceof MextBuildError, String(error))
    return error.issues.map((i) => ({ code: i.code, message: i.message, ...(i.file !== undefined ? { file: i.file } : {}) }))
  }
  throw new Error("expected MextBuildError")
}

const ctx = {} as CommandContext

/* ---------------------------------------------------------------- definePolicy · applyPolicies */

describe("definePolicy: 형식 검사 = TypeError (빌드 = INVALID_POLICY)", () => {
  test("모르는 키 · scopes · expose · needsApproval 형식 · 객체 아님", () => {
    const bad: [unknown, RegExp][] = [
      [{ authorize: () => true }, /unknown key "authorize"/],
      [{ scopes: "admin" }, /scopes must be an array/],
      [{ scopes: [""] }, /scopes must be an array of non-empty strings/],
      [{ expose: { mcp: "no" } }, /expose\.mcp must be a boolean/],
      [{ expose: { Bad_Name: false } }, /expose key/],
      [{ needsApproval: "yes" }, /needsApproval must be a boolean or a function/],
      [null, /definition must be an object/],
    ]
    for (const [value, message] of bad) {
      assert.throws(
        () => definePolicy(value as never),
        (error: unknown) => error instanceof TypeError && error.message.startsWith("definePolicy: ") && message.test(error.message),
        String(message),
      )
    }
    assert.doesNotThrow(() => definePolicy({}))
  })
})

describe("applyPolicies: 좁히기만", () => {
  const base = (fields: Partial<Parameters<typeof defineCommand>[0]> = {}): Command =>
    defineCommand({ description: "t", input: z.object({ force: z.boolean().default(false) }), execute: () => 1, ...fields } as never)

  test("정책 없음 = 같은 객체", () => {
    const c = base()
    assert.equal(applyPolicies(c, []), c)
  })

  test("scopes = 합집합 (루트 → 하위 → 명령어, 중복 제거)", () => {
    const merged = applyPolicies(base({ scopes: ["purge", "base"] }), [definePolicy({ scopes: ["base"] }), definePolicy({ scopes: ["admin", "base"] })])
    assert.deepEqual(merged.scopes, ["base", "admin", "purge"])
  })

  test("expose = 표면마다 AND. 명령어가 다시 열 수 없다", () => {
    const merged = (policies: Parameters<typeof definePolicy>[0][], expose?: Record<string, boolean>) =>
      applyPolicies(base(expose ? { expose } : {}), policies.map(definePolicy)).expose
    assert.deepEqual(merged([{ expose: { "*": false, web: true } }], { "*": true }), { "*": false, web: true })
    assert.deepEqual(merged([{ expose: { mcp: false } }, { expose: { stdio: false } }]), { mcp: false, stdio: false })
    assert.deepEqual(merged([{ expose: { "*": false, web: true, cli: true } }, { expose: { cli: false } }]), { "*": false, web: true })
    assert.deepEqual(merged([{ expose: { mcp: false } }], { mcp: true, web: false }), { mcp: false, web: false })
    assert.equal(merged([{ scopes: ["a"] }]), undefined)
  })

  test("승인: 어느 단계든 항상 필요 = 항상. 명령어 false 로 못 풂", () => {
    const merged = applyPolicies(base({ needsApproval: false }), [definePolicy({ needsApproval: true })])
    assert.equal(merged.requiresConfirmation, true)
    assert.equal("needsApproval" in merged, false)
    // 정책 false = 효과 없음
    const none = applyPolicies(base(), [definePolicy({ needsApproval: false })])
    assert.equal(none.requiresConfirmation, false)
    assert.equal("needsApproval" in none, false)
  })

  test("조건식 = OR (루트부터, false 가 아닌 값에서 멈춤). 예외는 전파 (invoke 가 승인 필요로 처리)", async () => {
    const calls: string[] = []
    const merged = applyPolicies(
      base({
        needsApproval: (input: { force: boolean }) => {
          calls.push("command")
          return input.force
        },
      } as never),
      [
        definePolicy({
          needsApproval: (input) => {
            calls.push("policy")
            return input.mode === "strict" ? "yes" as never : false
          },
        }),
      ],
    )
    assert.equal(merged.requiresConfirmation, false)
    assert.equal(await merged.needsApproval!({ force: false }, ctx), false)
    assert.deepEqual(calls.splice(0), ["policy", "command"])
    assert.equal(await merged.needsApproval!({ force: true }, ctx), true)
    assert.equal(await merged.needsApproval!({ force: false, mode: "strict" } as never, ctx), true)
    assert.deepEqual(calls.splice(0), ["policy", "command", "policy"])
    const throwing = applyPolicies(base(), [definePolicy({ needsApproval: () => { throw new Error("boom") } })])
    await assert.rejects(async () => throwing.needsApproval!({ force: false }, ctx), /boom/)
  })

  test("그 외 필드 · 실행 함수는 원본 그대로", () => {
    const c = base({ readOnly: true, scopes: ["x"], aliases: ["y"] })
    const merged = applyPolicies(c, [definePolicy({ scopes: ["p"] })])
    assert.equal(merged.readOnly, true)
    assert.deepEqual(merged.aliases, ["y"])
    assert.equal(merged.input, c.input)
    assert.equal(merged.execute({ force: false }, ctx), 1)
    assert.ok(Object.isFrozen(merged))
  })
})

/* ---------------------------------------------------------------- 프로젝트: 스캔 · help · manifest · 빌드 · OpenAPI */

const FILES: Record<string, string> = {
  "mext.config.ts": 'export default { api: { versions: { v1: { status: "current" } } } }\n',
  "commands/_policy.ts": policy('{ scopes: ["base"] }'),
  "commands/admin/_policy.ts": policy('{ scopes: ["admin"], expose: { mcp: false }, needsApproval: (input) => input.force === true }'),
  "commands/admin/index.ts": cmd('readOnly: true, scopes: ["base"],'),
  "commands/admin/purge.ts": cmd('destructive: true, scopes: ["purge"], needsApproval: false,', "z.object({ force: z.boolean().default(false) })"),
  "commands/admin/lock/_policy.ts": policy("{ needsApproval: true }"),
  "commands/admin/lock/set.ts": cmd(""),
  "commands/open/get.ts": cmd("readOnly: true,"),
  // private 폴더 안 = 방문하지 않는다 (정책 아님)
  "commands/_lib/_policy.ts": "export default 42\n",
}

describe("폴더 정책: 프로젝트", () => {
  let dir: string
  let manifest: BuildManifest
  before(async () => {
    dir = project(FILES)
    manifest = (await buildProject({ cwd: dir })).manifest
  })

  test("loadRegistry: 위치 기준 합친 값 · 적용된 정책 파일 (index.ts 포함, private 폴더 제외)", async () => {
    const registry = await loadRegistry(join(dir, "commands"))
    const row = (id: string) => {
      const e = registry.commands.get(id)!
      return { scopes: e.command.scopes, expose: e.command.expose, always: e.command.requiresConfirmation, conditional: e.command.needsApproval !== undefined, policies: e.policies }
    }
    assert.deepEqual(row("admin"), { scopes: ["base", "admin"], expose: { mcp: false }, always: false, conditional: true, policies: ["_policy.ts", "admin/_policy.ts"] })
    assert.deepEqual(row("admin.purge"), {
      scopes: ["base", "admin", "purge"],
      expose: { mcp: false },
      always: false,
      conditional: true,
      policies: ["_policy.ts", "admin/_policy.ts"],
    })
    assert.deepEqual(row("admin.lock.set"), {
      scopes: ["base", "admin"],
      expose: { mcp: false },
      always: true,
      conditional: false,
      policies: ["_policy.ts", "admin/_policy.ts", "admin/lock/_policy.ts"],
    })
    assert.deepEqual(row("open.get"), { scopes: ["base"], expose: undefined, always: false, conditional: false, policies: ["_policy.ts"] })
  })

  test("help = 합친 scopes · 승인 표시", async () => {
    const purge = await mext(["run", "help", "admin", "purge"], dir)
    assert.equal(purge.code, 0, purge.stderr)
    assert.ok(purge.stdout.includes("scopes: base, admin, purge"), purge.stdout)
    assert.ok(purge.stdout.includes("may require confirmation"), purge.stdout)
    const set = await mext(["run", "help", "admin", "lock", "set"], dir)
    assert.ok(set.stdout.includes("requires confirmation"), set.stdout)
  })

  test("manifest: 합친 scopes · 승인 · expose, policies = 정책 모듈 경로. manifestHash = 런타임 스캔과 같음", async () => {
    const written = JSON.parse(readFileSync(join(dir, ".mext/manifest.json"), "utf8")) as BuildManifest
    const byId = new Map(written.commands.map((c) => [c.id, c]))
    assert.deepEqual(byId.get("admin.purge")!.scopes, ["base", "admin", "purge"])
    assert.equal(byId.get("admin.purge")!.needsApproval, "conditional")
    assert.equal(byId.get("admin.lock.set")!.requiresConfirmation, true)
    assert.deepEqual(byId.get("admin.lock.set")!.expose, { mcp: false })
    assert.deepEqual(byId.get("admin.lock.set")!.policies, ["commands/_policy.js", "commands/admin/_policy.js", "commands/admin/lock/_policy.js"])
    assert.deepEqual(byId.get("open.get")!.policies, ["commands/_policy.js"])
    assert.equal(written.manifestHash, registryManifestHash(await loadRegistry(join(dir, "commands"))))
    assert.equal(written.manifestHash, manifest.manifestHash)
    for (const m of ["commands/_policy.js", "commands/admin/_policy.js", "commands/admin/lock/_policy.js"]) {
      assert.ok(readFileSync(join(dir, ".mext", m), "utf8").length > 0, m)
    }
  })

  test("manifestHash: 효과 없는 정책 = 같은 값, 값을 바꾸는 정책 = 다른 값", async () => {
    const plain = project({ "commands/a.ts": cmd(""), "commands/b/c.ts": cmd("") })
    const empty = project({ "commands/a.ts": cmd(""), "commands/b/c.ts": cmd(""), "commands/b/_policy.ts": policy("{}") })
    const scoped = project({ "commands/a.ts": cmd(""), "commands/b/c.ts": cmd(""), "commands/b/_policy.ts": policy('{ scopes: ["b"] }') })
    const [p, e, s] = await Promise.all([plain, empty, scoped].map(async (d) => registryManifestHash(await loadRegistry(join(d, "commands")))))
    assert.equal(e, p)
    assert.notEqual(s, p)
  })

  test("mext build 명령어 표 = Policy 열", async () => {
    const out = await mext(["build"], dir)
    assert.equal(out.code, 0, out.stderr)
    const header = out.stdout.split("\n").find((l) => l.includes("Command") && l.includes("Scopes"))!
    assert.ok(header.includes("Policy"), out.stdout)
    const line = out.stdout.split("\n").find((l) => l.trim().startsWith("admin.lock.set"))!
    assert.ok(line.includes("_policy.ts, admin/_policy.ts, admin/lock/_policy.ts"), line)
    // 정책 없는 프로젝트 = 열 없음
    const plain = await mext(["build"], project({ "commands/a.ts": cmd("") }))
    assert.ok(!plain.stdout.includes("Policy"), plain.stdout)
  })

  test("mext start (lazy Registry) = mext dev 와 같은 판정: scopes 거부 · 조건식 승인 · 항상 승인", async () => {
    const built = (await loadBuild(join(dir, ".mext"))).registry
    const source = await loadRegistry(join(dir, "commands"))
    const all: Principal = { id: "u", kind: "token", scopes: ["*"] }
    const limited: Principal = { id: "u", kind: "token", scopes: ["base", "admin"] }
    for (const registry of [source, built]) {
      const asked: string[] = []
      const ask = async (request: { command: string }) => {
        asked.push(request.command)
        return true
      }
      const denied = await invoke(registry, "admin.purge", {}, { principal: limited }).catch((e: unknown) => e)
      assert.ok(isMextError(denied) && denied.code === "PERMISSION_DENIED", String(denied))
      assert.deepEqual((denied.toJSON() as { required_scopes: string[] }).required_scopes, ["base", "admin", "purge"])
      assert.equal((await invoke(registry, "admin.purge", {}, { principal: all, ask })).value !== undefined, true)
      assert.deepEqual(asked.splice(0), [])
      await invoke(registry, "admin.purge", { force: true }, { principal: all, ask })
      assert.deepEqual(asked.splice(0), ["admin.purge"])
      await invoke(registry, "admin.lock.set", {}, { principal: all, ask })
      assert.deepEqual(asked.splice(0), ["admin.lock.set"])
      // 물을 수 없음 = INPUT_UNAVAILABLE (승인 필요)
      const unavailable = await invoke(registry, "admin.lock.set", {}, { principal: all }).catch((e: unknown) => e)
      assert.ok(isMextError(unavailable) && unavailable.code === "INPUT_UNAVAILABLE", String(unavailable))
    }
  })

  test("OpenAPI x-mext-scopes · x-mext-approval = 합친 값", async () => {
    const out = await mext(["openapi"], dir)
    assert.equal(out.code, 0, out.stderr)
    const doc = JSON.parse(out.stdout) as { paths: Record<string, Record<string, Record<string, unknown>>> }
    const ops = new Map(Object.values(doc.paths).flatMap((p) => Object.values(p)).map((op) => [op["x-mext-command"] as string, op]))
    assert.deepEqual(ops.get("admin.purge")!["x-mext-scopes"], ["base", "admin", "purge"])
    assert.equal(ops.get("admin.purge")!["x-mext-approval"], "conditional")
    assert.equal(ops.get("admin.lock.set")!["x-mext-approval"], "required")
    assert.deepEqual(ops.get("open.get")!["x-mext-scopes"], ["base"])
  })

  test("루트 정책 = 내장 명령어 (feedback) 에도 적용", async () => {
    const registry = await loadRegistry(join(dir, "commands"), { feedback: { sink: () => {} } })
    const builtin = [...registry.commands.values()].filter((e) => e.file === undefined)
    assert.ok(builtin.length > 0)
    for (const e of builtin) {
      assert.ok(e.command.scopes.includes("base"), e.id)
      assert.deepEqual(e.policies, ["_policy.ts"])
    }
  })
})

describe("폴더 정책: 오류", () => {
  test("default export 가 definePolicy 아님 · 모르는 키 · 형식 오류 = INVALID_POLICY, import 실패 = LOAD_FAILED", async () => {
    const dir = project({
      "commands/a.ts": cmd(""),
      "commands/_policy.ts": "export default { scopes: ['x'] }\n",
      "commands/b/_policy.ts": policy("{ middleware: [] } as never"),
      "commands/b/c.ts": cmd(""),
      "commands/d/_policy.ts": policy('{ scopes: "x" } as never'),
      "commands/d/e.ts": cmd(""),
      "commands/f/_policy.ts": "export default {{{ syntax\n",
      "commands/f/g.ts": cmd(""),
    })
    const scanned = await issuesOf(loadRegistry(join(dir, "commands")))
    const codes = scanned.map((i) => `${i.code} ${i.file}`).sort()
    assert.deepEqual(codes, ["INVALID_POLICY _policy.ts", "INVALID_POLICY b/_policy.ts", "INVALID_POLICY d/_policy.ts", "LOAD_FAILED f/_policy.ts"])
    assert.ok(scanned.find((i) => i.file === "b/_policy.ts")!.message.includes('unknown key "middleware"'))
    const built = await issuesOf(buildProject({ cwd: dir }))
    assert.deepEqual(built.filter((i) => i.file?.endsWith("_policy.ts")).map((i) => `${i.code} ${i.file}`).sort(), codes)
  })
})
