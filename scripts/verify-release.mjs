#!/usr/bin/env node
// push 전 로컬 사전 검사 (npm run verify:release). 커밋된 HEAD 를 임시 폴더에 새로 clone 해 CI 와 같은 순서로 검사한다:
//   npm ci → npm run build → npx gnam verify (origin/main..HEAD) → npm run check (Node 22) → npm run test:bun (Bun) → 패키지 smoke (scripts/smoke-pack.mjs)
// Node 22 = 지금 node 가 22 면 그대로, 아니면 $NVM_DIR/versions/node/v22.* (가장 높은 버전), 없으면 npx -p node@22 (내려받기)
// 커밋하지 않은 변경은 검사 대상이 아니다 (경고만)
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { delimiter, join } from "node:path"

const NODE_MAJOR = 22
const MIN_MINOR = 18
const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
const root = git(["rev-parse", "--show-toplevel"], process.cwd())
const head = git(["rev-parse", "HEAD"], root)
if (git(["status", "--porcelain"], root) !== "") process.stderr.write("verify:release: 커밋하지 않은 변경은 검사하지 않는다 (HEAD 만)\n")
/** gnam verify 범위 = origin/main 과 갈라진 뒤 (CI 의 PR 범위와 같다). origin/main 없음 = 전체 history */
const base = spawnSync("git", ["merge-base", "HEAD", "origin/main"], { cwd: root, encoding: "utf8" })
const gnamRange = base.status === 0 && base.stdout.trim() !== "" ? ` --range ${base.stdout.trim()}..HEAD` : ""

const step = (name, cmd, args, options = {}) => {
  process.stderr.write(`\n== ${name}: ${cmd} ${args.join(" ")}\n`)
  const result = spawnSync(cmd, args, { stdio: "inherit", ...options })
  if (result.status !== 0) {
    process.stderr.write(`\nverify:release: ${name} 실패 (exit ${result.status ?? result.signal})\n`)
    process.exit(1)
  }
}

/** Node 22 실행 방법: { label, env } (PATH 앞에 node 22 bin) 또는 { label, npx: true } */
function node22() {
  const [major] = process.versions.node.split(".").map(Number)
  if (major === NODE_MAJOR) return { label: `current node ${process.version}`, env: process.env }
  const nvm = join(process.env.NVM_DIR ?? join(homedir(), ".nvm"), "versions/node")
  const versions = existsSync(nvm)
    ? readdirSync(nvm)
        .map((v) => ({ v, n: v.replace(/^v/, "").split(".").map(Number) }))
        .filter(({ n }) => n[0] === NODE_MAJOR && n[1] >= MIN_MINOR)
        .sort((a, b) => b.n[1] - a.n[1] || b.n[2] - a.n[2])
    : []
  if (versions.length > 0) {
    const bin = join(nvm, versions[0].v, "bin")
    return { label: `nvm ${versions[0].v}`, env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` } }
  }
  return { label: `npx -p node@${NODE_MAJOR}`, npx: true }
}

const work = mkdtempSync(join(tmpdir(), "mext-verify-"))
const clone = join(work, "repo")
try {
  step("clone", "git", ["clone", "--quiet", "--no-checkout", root, clone])
  step("checkout", "git", ["-C", clone, "checkout", "--quiet", "--detach", head])
  const n22 = node22()
  process.stderr.write(`verify:release: HEAD ${head.slice(0, 7)} · Node 22 = ${n22.label} · ${clone}\n`)
  const inNode22 = (name, script) =>
    n22.npx
      ? step(name, "npx", ["-y", "-p", `node@${NODE_MAJOR}`, "-c", script], { cwd: clone })
      : step(name, "sh", ["-c", script], { cwd: clone, env: n22.env })
  inNode22("node 22 버전", "node --version")
  inNode22("npm ci", "npm ci --no-audit --no-fund")
  inNode22("build", "npm run build")
  inNode22("gnam verify", `npx gnam verify${gnamRange}`)
  inNode22("check (Node 22)", "npm run check")
  step("test:bun (Bun)", "npm", ["run", "test:bun"], { cwd: clone })
  inNode22("pack smoke (Node 22)", "node scripts/smoke-pack.mjs .")
  process.stderr.write(`\nverify:release: 통과 (HEAD ${head.slice(0, 7)})\n`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
