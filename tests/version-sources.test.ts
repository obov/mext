import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildProject, VERSION } from "@obov/mext"
import { createFetchHandler } from "@obov/mext/start"

// 버전 출처 (specs/mext.md §10 버전): 산출물별 값 > 최상위 version > package.json version. 불일치 경고 없음

const root = join(import.meta.dirname, "..")
const FIXTURE = join(import.meta.dirname, "fixtures/local-bin")
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} }
const SERVER_INFO = "io.modelcontextprotocol/serverInfo"

let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-version-"))
})
after(() => rmSync(tmp, { recursive: true, force: true }))

let n = 0
/** local-bin 예제 복사 + 설정 (version 관련 키만 바꾼다) + plugin (skills 1개) */
function project(options: { pkgVersion?: string; version?: string; cli?: string; mcp?: string; plugin?: string }): string {
  const dir = join(tmp, `p${++n}`)
  cpSync(FIXTURE, dir, { recursive: true })
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir")
  const pkg = { name: "lb", ...(options.pkgVersion !== undefined ? { version: options.pkgVersion } : {}), private: true, type: "module", bin: { lb: ".mext/bin.js" }, files: [".mext"], dependencies: { "@obov/mext": "*", zod: "*" } }
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(pkg)}\n`)
  const q = (v: string | undefined) => (v === undefined ? "" : `version: ${JSON.stringify(v)}, `)
  writeFileSync(
    join(dir, "mext.config.ts"),
    `import { defineConfig } from "@obov/mext"
export default defineConfig({
  ${q(options.version)}
  cli: { ${q(options.cli)}bin: "lb", local: true },
  mcp: { ${q(options.mcp)}name: "lb" },
  plugin: { ${q(options.plugin)}name: "lb-skills" },
})
`,
  )
  mkdirSync(join(dir, "skills/hello"), { recursive: true })
  writeFileSync(join(dir, "skills/hello/SKILL.md"), "---\nname: hello\ndescription: Say hello to the user when they greet.\n---\n\nSay hello.\n")
  return dir
}

async function versions(dir: string): Promise<{ cli: string; mcp: string; plugin: string | undefined; output: { server: { name: string; version: string } } }> {
  const result = await buildProject({ cwd: dir, target: "claude" })
  return { cli: result.localBin!.version, mcp: result.server.version, plugin: result.targets?.[0]?.version, output: { server: result.server } }
}

/** .mext/bin.js mcp serve 에 줄들을 보내고 응답 (id → result) */
function stdio(dir: string, lines: object[], expect: number): Promise<Map<number, any>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(dir, ".mext/bin.js"), "mcp", "serve"], { cwd: dir })
    const out = new Map<number, any>()
    let buffer = ""
    let stderr = ""
    const timer = setTimeout(() => reject(new Error(`timeout\n${stderr}`)), 10_000)
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c))
    child.stdout.setEncoding("utf8").on("data", (c: string) => {
      buffer += c
      let i: number
      while ((i = buffer.indexOf("\n")) >= 0) {
        const m = JSON.parse(buffer.slice(0, i)) as { id?: number; result?: unknown }
        buffer = buffer.slice(i + 1)
        if (m.id !== undefined) out.set(m.id, m.result)
      }
      if (out.size === expect) child.stdin.end()
    })
    child.on("close", () => {
      clearTimeout(timer)
      resolve(out)
    })
    for (const line of lines) child.stdin.write(`${JSON.stringify(line)}\n`)
  })
}

async function serverInfoEverywhere(dir: string): Promise<string[]> {
  const legacy = await stdio(dir, [{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } }], 1)
  const modern = await stdio(dir, [{ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: META } }], 1)
  const handler = createFetchHandler(join(dir, ".mext"))
  const response = await handler.fetch(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "server/discover" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: META } }),
    }),
  )
  const http = ((await response.json()) as { result: { _meta: Record<string, { version: string }> } }).result
  return [legacy.get(1).serverInfo.version, modern.get(1)._meta[SERVER_INFO].version, http._meta[SERVER_INFO]!.version]
}

describe("버전 출처 (spec §10)", () => {
  test("아무것도 없음 = CLI 0.0.0 · serverInfo = mext 버전 · plugin version 없음 (이전과 같다)", async () => {
    assert.deepEqual(await versions(project({})), { cli: "0.0.0", mcp: VERSION, plugin: undefined, output: { server: { name: "lb", version: VERSION } } })
  })

  test("package.json version 만 = 세 산출물 같은 값. serverInfo = stdio 2025 · 2026-07-28 · HTTP 모두 같은 값", async () => {
    const dir = project({ pkgVersion: "0.4.0" })
    const v = await versions(dir)
    assert.deepEqual([v.cli, v.mcp, v.plugin], ["0.4.0", "0.4.0", "0.4.0"])
    assert.deepEqual(await serverInfoEverywhere(dir), ["0.4.0", "0.4.0", "0.4.0"])
  })

  test("최상위 version > package.json", async () => {
    const v = await versions(project({ pkgVersion: "0.4.0", version: "1.0.0" }))
    assert.deepEqual([v.cli, v.mcp, v.plugin], ["1.0.0", "1.0.0", "1.0.0"])
  })

  test("산출물별 값 > 최상위 version (서로 달라도 경고 없음)", async () => {
    const dir = project({ pkgVersion: "0.4.0", version: "1.0.0", cli: "2.0.0", mcp: "3.0.0" })
    const result = await buildProject({ cwd: dir, target: "claude" })
    assert.deepEqual([result.localBin!.version, result.server.version, result.targets?.[0]?.version], ["2.0.0", "3.0.0", "1.0.0"])
    assert.deepEqual(result.warnings.map((w) => w.code), [])
    assert.deepEqual(await serverInfoEverywhere(dir), ["3.0.0", "3.0.0", "3.0.0"])
    const p = await versions(project({ version: "1.0.0", plugin: "0.9.0" }))
    assert.deepEqual([p.cli, p.mcp, p.plugin], ["1.0.0", "1.0.0", "0.9.0"])
  })

  test("설정 검사: version · mcp.version 빈 문자열 = 오류", async () => {
    await assert.rejects(versions(project({ version: "" })), /version must be a non-empty string/)
    await assert.rejects(versions(project({ mcp: " " })), /mcp.version must be a non-empty string/)
  })
})
