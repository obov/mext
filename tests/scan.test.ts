import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import {
  buildManifest,
  createRegistry,
  defineCommand,
  generateManifest,
  loadRegistry,
  MextBuildError,
  resolveCommand,
  walkCommands,
  type BuildIssueCode,
} from "@obov/mext"

const fixture = (name: string) => join(import.meta.dirname, "fixtures/scan", name, "commands")

async function buildIssues(run: () => unknown): Promise<BuildIssueCode[]> {
  try {
    await run()
  } catch (error) {
    assert.ok(error instanceof MextBuildError, String(error))
    return error.issues.map((i) => i.code)
  }
  assert.fail("MextBuildError 가 나지 않음")
}

test("파일 경로 → 명령어 ID (users/get.ts → users.get · users/index.ts → users)", async () => {
  const registry = await loadRegistry(fixture("basic"))
  assert.deepEqual([...registry.commands.keys()], ["orders.create", "ping", "users", "users.get", "users.list-all"])
  assert.equal(registry.commands.get("users.get")?.file, "users/get.ts")
  assert.equal(registry.commands.get("users")?.file, "users/index.ts")
})

test("private (_ · . 접두 파일 · 폴더) · *.spec.ts · *.d.ts · .ts 외 파일은 명령어 아님", async () => {
  const registry = await loadRegistry(fixture("basic"))
  const files = [...registry.commands.values()].map((c) => c.file)
  for (const ignored of ["_x.ts", ".hidden.ts", "types.d.ts", "notes.md", "_private/secret.ts", "users/_helper.ts", "users/get.spec.ts"]) {
    assert.ok(!files.includes(ignored), ignored)
  }
})

test("*.test.ts 제외", () => {
  const dir = mkdtempSync(join(tmpdir(), "mext-scan-"))
  try {
    mkdirSync(join(dir, "users"))
    writeFileSync(join(dir, "users", "get.ts"), "")
    writeFileSync(join(dir, "users", "get.test.ts"), "")
    assert.deepEqual(walkCommands(dir).files, [{ id: "users.get", file: "users/get.ts" }])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("_index.md = 네임스페이스 설명", async () => {
  const registry = await loadRegistry(fixture("basic"))
  assert.equal(registry.namespaces.get("users")?.description, "User management.")
  assert.equal(registry.namespaces.get("")?.description, "Example app commands.")
  assert.equal(registry.namespaces.get("orders")?.description, undefined)
  assert.deepEqual(registry.namespaces.get("")?.commands, ["ping", "users"])
  assert.deepEqual(registry.namespaces.get("")?.namespaces, ["orders", "users"])
  assert.deepEqual(registry.namespaces.get("users")?.commands, ["users.get", "users.list-all"])
})

test("별칭은 같은 네임스페이스에서 정식 ID 로 해석", async () => {
  const registry = await loadRegistry(fixture("basic"))
  assert.equal(resolveCommand(registry, "users.fetch")?.id, "users.get")
  assert.equal(resolveCommand(registry, "users.ls")?.id, "users.list-all")
  assert.deepEqual(registry.commands.get("users.get")?.aliases, ["users.fetch", "users.show"])
})

test("users.ts + users/ 공존 = 빌드 오류", async () => {
  assert.deepEqual(await buildIssues(() => loadRegistry(fixture("collision"))), ["PATH_COLLISION"])
})

test("중복 ID (별칭이 다른 명령어 ID 와 같음) = 빌드 오류", async () => {
  assert.deepEqual(await buildIssues(() => loadRegistry(fixture("duplicate"))), ["DUPLICATE_ID"])
})

test("중복 ID (같은 ID 두 번) = 빌드 오류", async () => {
  const command = defineCommand({ description: "x", input: z.object({}), execute: () => null })
  const issues = await buildIssues(() =>
    createRegistry({ commands: [{ id: "a.b", command }, { id: "a.b", command }] }),
  )
  assert.deepEqual(issues, ["DUPLICATE_ID"])
})

test("kebab-case 아닌 세그먼트 = 빌드 오류", async () => {
  assert.deepEqual(await buildIssues(() => loadRegistry(fixture("bad-segment"))), ["INVALID_SEGMENT"])
})

test("루트 별칭 금지 · kebab-case 아닌 별칭 · 네임스페이스와 같은 별칭 = 빌드 오류", async () => {
  assert.deepEqual(await buildIssues(() => loadRegistry(fixture("root-alias"))), ["INVALID_ALIAS"])
  const make = (aliases: string[]) =>
    defineCommand({ description: "x", input: z.object({}), aliases, execute: () => null })
  assert.deepEqual(await buildIssues(() => createRegistry({ commands: [{ id: "a.b", command: make(["Bad_Alias"]) }] })), [
    "INVALID_ALIAS",
  ])
  assert.deepEqual(
    await buildIssues(() =>
      createRegistry({ commands: [{ id: "a.b", command: make(["c"]) }, { id: "a.c.d", command: make([]) }] }),
    ),
    ["DUPLICATE_ID"],
  )
})

test("루트 help 는 예약 ID", async () => {
  const command = defineCommand({ description: "x", input: z.object({}), execute: () => null })
  assert.deepEqual(await buildIssues(() => createRegistry({ commands: [{ id: "help", command }] })), ["RESERVED_ID"])
})

test("JSON Schema 로 표현할 수 없는 input = 빌드 오류", async () => {
  const command = defineCommand({ description: "x", input: z.object({ at: z.date() }), execute: () => null })
  assert.deepEqual(await buildIssues(() => createRegistry({ commands: [{ id: "a", command }] })), [
    "SCHEMA_UNREPRESENTABLE",
  ])
})

test("빌드 시 manifest: ID · 설명 · JSON Schema 2020-12 · 메타데이터 · 네임스페이스 설명", async () => {
  const manifest = await generateManifest(fixture("basic"))
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(manifest.description, "Example app commands.")
  assert.deepEqual(manifest.namespaces, [{ id: "orders" }, { id: "users", description: "User management." }])
  assert.deepEqual(
    manifest.commands.map((c) => c.id),
    ["orders.create", "ping", "users", "users.get", "users.list-all"],
  )
  const get = manifest.commands.find((c) => c.id === "users.get")
  assert.deepEqual(get, {
    id: "users.get",
    description: "Get a user by ID",
    aliases: ["users.fetch", "users.show"],
    file: "users/get.ts",
    readOnly: true,
    destructive: false,
    requiresConfirmation: false,
    scopes: [],
    positional: ["id"],
    examples: [{ id: "usr_123" }],
    inputSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
    outputSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { id: { type: "string" }, name: { type: "string" } },
      required: ["id", "name"],
      additionalProperties: false,
    },
  })
  const create = manifest.commands.find((c) => c.id === "orders.create")
  assert.equal(create?.destructive, true)
  assert.equal(create?.requiresConfirmation, true)
  assert.deepEqual(create?.scopes, ["orders:write"])
  // io: input → default 있는 필드는 required 아님
  const list = manifest.commands.find((c) => c.id === "users.list-all")
  assert.ok(list)
  assert.equal((list.inputSchema as { required?: unknown }).required, undefined)
  // JSON 왕복 가능
  assert.deepEqual(JSON.parse(JSON.stringify(manifest)), manifest)
  assert.deepEqual(buildManifest(await loadRegistry(fixture("basic"))), manifest)
})
