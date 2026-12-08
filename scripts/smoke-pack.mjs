#!/usr/bin/env node
// 패키지 smoke: npm pack tarball 을 새 임시 프로젝트에 설치해 배포물만으로 동작하는지 본다.
//   bin (npx mext --help) · import ("@obov/mext" · /client · /inspect · /start) · 예제 (examples/01-minimal) mext build
// 사용: node scripts/smoke-pack.mjs [저장소 루트]. 전제 = npm ci 완료 (prepack 의 빌드에 typescript 필요)
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const root = resolve(process.argv[2] ?? join(import.meta.dirname, ".."))
const npm = process.platform === "win32" ? "npm.cmd" : "npm"
const npx = process.platform === "win32" ? "npx.cmd" : "npx"
const work = mkdtempSync(join(tmpdir(), "mext-smoke-"))

const run = (cmd, args, cwd) => {
  process.stderr.write(`$ ${cmd} ${args.join(" ")}  (${cwd})\n`)
  return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })
}

try {
  const packed = JSON.parse(run(npm, ["pack", "-w", "packages/mext", "--pack-destination", work, "--json"], root))
  const tarball = join(work, packed[0].filename)
  const rootPkg = JSON.parse(readFileSync(join(root, "packages/mext/package.json"), "utf8"))

  const project = join(work, "project")
  cpSync(join(root, "examples/01-minimal/commands"), join(project, "commands"), { recursive: true })
  writeFileSync(join(project, "package.json"), `${JSON.stringify({ name: "mext-smoke", private: true, type: "module" }, null, 2)}\n`)
  // 예제 의존성 = zod · rolldown (mext build). 버전 = 패키지의 선언 범위
  run(npm, ["install", "--no-audit", "--no-fund", tarball, `zod@${rootPkg.dependencies.zod}`, `rolldown@${rootPkg.peerDependencies.rolldown}`], project)

  const help = run(npx, ["--no-install", "mext", "--help"], project)
  if (!/mext/.test(help)) throw new Error(`mext --help: unexpected output\n${help}`)

  // react 미설치 (선택 peer) = @obov/mext/action 은 react 없이 import 된다 (specs/http.md §12)
  if (existsSync(join(project, "node_modules/react"))) throw new Error("smoke project: react should not be installed")
  const imports = ["@obov/mext", "@obov/mext/client", "@obov/mext/action", "@obov/mext/inspect", "@obov/mext/start", "@obov/mext/feedback", "@obov/mext/ui", "@obov/mext/testing"]
  const script = `for (const m of ${JSON.stringify(imports)}) { const mod = await import(m); if (Object.keys(mod).length === 0) throw new Error(m + ": no exports") }`
  run(process.execPath, ["--input-type=module", "-e", script], project)

  run(npx, ["--no-install", "mext", "build"], project)
  const manifest = JSON.parse(readFileSync(join(project, ".mext/manifest.json"), "utf8"))
  if (!Array.isArray(manifest.commands) || manifest.commands.length === 0) throw new Error("mext build: manifest has no commands")
  if (!existsSync(join(project, ".mext/server.js"))) throw new Error("mext build: .mext/server.js missing")

  process.stderr.write(`smoke ok: ${packed[0].filename} · ${imports.length} imports · mext build ${manifest.commands.length} commands\n`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
