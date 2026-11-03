import { runRemote } from "../client/runner.ts"
import { VERSION } from "../version.ts"
import type { CliIo } from "./io.ts"
import { RUN_PROG } from "./run.ts"

/**
 * mext run --url <url> (또는 MEXT_URL) — 원격 실행. 고객 CLI 와 같은 runner (client/runner.ts, bin = mext, 서버 help).
 * 토큰 = MEXT_TOKEN, 없으면 저장된 토큰 (mext login --url). 출력 · exit code 는 로컬 모드와 같다.
 */

export interface RemoteTarget {
  url: string
  /** --url 을 뺀 mext run argv */
  argv: string[]
  /** MEXT_URL 에서 왔는지 (help 의 prog 표기) */
  fromEnv: boolean
}

/** mext run argv 앞쪽 플래그의 --url <url> · --url=<url>, 없으면 MEXT_URL. 둘 다 없으면 undefined (로컬) */
export function remoteTarget(argv: readonly string[], env: Record<string, string | undefined>): RemoteTarget | undefined {
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!
    if (!tok.startsWith("-") || tok === "-" || tok === "--") break
    if (tok === "--url" || tok.startsWith("--url=")) {
      const url = tok === "--url" ? argv[i + 1] : tok.slice("--url=".length)
      const rest = [...argv.slice(0, i), ...argv.slice(i + (tok === "--url" ? 2 : 1))]
      return { url: url ?? "", argv: rest, fromEnv: false }
    }
  }
  const url = env.MEXT_URL
  if (url !== undefined && url !== "") return { url, argv: [...argv], fromEnv: true }
  return undefined
}

/** mext login 안내 문구 */
export function loginCommand(url: string): string {
  return `mext login --url ${url}`
}

export function runRemoteCommand(target: RemoteTarget, io: CliIo): Promise<number> {
  const { url } = target
  return runRemote(
    {
      bin: "mext",
      url,
      prog: target.fromEnv ? RUN_PROG : `${RUN_PROG} --url ${url}`,
      login: loginCommand(url),
      version: VERSION,
    },
    target.argv,
    io,
  )
}
