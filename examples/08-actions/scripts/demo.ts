// 데모 실행: mext dev (서버) + mext inspect ui (웹 UI, Happy 봇 plugin 연결) 를 함께 띄운다.
//   npm run demo                      (이 폴더)
//   npm run demo -w examples/08-actions   (저장소 루트)
// Ctrl-C = 둘 다 종료하고 .mext/dev/lock 을 정리한다. 이 스크립트가 강제 종료 (SIGKILL) 되면 자식이 남는다: 출력된 pid 를 직접 종료한다.
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { DEFAULT_DEV_PORT, DEFAULT_UI_PORT, demoEnv, DEV_PORT_ENV, HAPPY_PLUGIN, mextArgv, PROJECT, UI_PORT_ENV } from "./env.ts"

const env = demoEnv()
const devPort = env[DEV_PORT_ENV] ?? String(DEFAULT_DEV_PORT)
const uiPort = env[UI_PORT_ENV] ?? String(DEFAULT_UI_PORT)
const LOCK = join(PROJECT, ".mext", "dev", "lock")
/** 자식이 SIGINT 뒤 이만큼 안에 끝나지 않으면 SIGKILL */
const KILL_AFTER_MS = 5_000

const say = (line: string): void => void process.stderr.write(`demo: ${line}\n`)

interface Child {
  name: string
  proc: ChildProcess
  exited: Promise<number>
}
const children: Child[] = []

/** 자식의 stderr 를 그대로 내보내면서 한 줄을 기다린다 */
function start(name: string, args: string[], ready: RegExp): Promise<string> {
  // detached = 자식을 이 터미널의 프로세스 그룹에서 뗀다: 터미널의 Ctrl-C 는 이 스크립트만 받고, 아래 stop 이 자식에게 SIGINT 를 한 번 보낸다
  // (mext 는 SIGINT 를 두 번 받으면 정리 없이 바로 끝난다). 신호는 직접 띄운 자식의 pid 에만 보낸다 (프로세스 그룹 신호를 쓰지 않는다)
  const proc = spawn(process.execPath, mextArgv(args), { cwd: PROJECT, env, stdio: ["ignore", "inherit", "pipe"], detached: true })
  const exited = new Promise<number>((resolve) => {
    proc.on("error", (error) => {
      say(`${name}: ${error.message}`)
      resolve(1)
    })
    proc.on("close", (code) => resolve(code ?? 1))
  })
  const child: Child = { name, proc, exited }
  children.push(child)
  say(`started ${name} (pid ${proc.pid})`)
  // 어느 한쪽이 끝나면 (포트 사용 중 · 오류 · 직접 종료) 나머지도 정리한다
  void exited.then((code) => stop(code === 0 || code === 130 ? 0 : code, stopping ? undefined : `${name} exited (${code}). Ports: ${DEV_PORT_ENV} (${devPort}), ${UI_PORT_ENV} (${uiPort})`))
  return new Promise((resolve) => {
    let seen = ""
    proc.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
      process.stderr.write(chunk)
      seen += chunk
      const found = ready.exec(seen)
      if (found) resolve(found[1] ?? found[0])
    })
  })
}

let stopping = false
async function stop(code: number, why?: string): Promise<void> {
  if (stopping) return
  stopping = true
  if (why !== undefined) say(why)
  const running = children.filter((child) => child.proc.exitCode === null && child.proc.signalCode === null)
  for (const child of running) child.proc.kill("SIGINT")
  const timer = setTimeout(() => {
    for (const child of running) child.proc.kill("SIGKILL")
  }, KILL_AFTER_MS)
  await Promise.all(children.map((child) => child.exited))
  clearTimeout(timer)
  removeStaleLock()
  process.exit(code)
}

/** mext dev 는 끝날 때 잠금을 지운다. 강제 종료돼 남은 잠금 (죽은 pid) 만 지운다 */
function removeStaleLock(): void {
  try {
    const { pid } = JSON.parse(readFileSync(LOCK, "utf8")) as { pid?: number }
    if (typeof pid !== "number") return
    try {
      process.kill(pid, 0)
    } catch {
      rmSync(LOCK, { force: true })
    }
  } catch {
    // 잠금 없음
  }
}

// Ctrl-C · kill · 터미널 닫힘 = 같은 정리
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => void stop(0))

const mcpUrl = await start("mext dev", ["dev", "--port", devPort], /listening on (\S+)/)

const happy = [env.MEXT_HAPPY_SOCKET!, env.MEXT_HAPPY_TOKEN_FILE!].filter((path) => !existsSync(path))
if (happy.length > 0) {
  say(`Happy daemon not found (${happy.join(", ")}). The UI works; the agent scenario will fail until MEXT_HAPPY_SOCKET / MEXT_HAPPY_TOKEN_FILE point at a running daemon.`)
}

// --url 없이 = 이 프로젝트의 mext dev (.mext/dev/lock) 를 대상으로 잡고 감사 이벤트도 받는다
const uiUrl = await start("mext inspect ui", ["inspect", "ui", "--port", uiPort, "--agent", HAPPY_PLUGIN], /mext inspect: (http:\/\/\S+)/)

say(`open ${uiUrl}`)
say(`  server  ${mcpUrl}  (demo tokens: demo-tokens.ts)`)
say(`  agent   Happy bot ${env.MEXT_HAPPY_AGENT_ID} (scenario "3. 봇에게 시키기")`)
say("Press Ctrl-C to stop both.")
