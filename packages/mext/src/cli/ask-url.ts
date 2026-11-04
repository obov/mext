import { MextError } from "../errors.ts"
import { browserDecision, systemBrowserOpener } from "../remote/browser.ts"
import type { CliIo, LineReader } from "./io.ts"
import { CliInterrupted } from "./output.ts"

/**
 * ctx.ask kind url 의 CLI 처리 (spec §12.4). 로컬 실행 · 원격 (서버의 elicitation/create mode url) 공용.
 * TTY = message · 전체 URL (stderr) → [Y/n] → 브라우저 열기 (login 과 같은 판정) → Enter 대기 → true. n = false.
 * TTY 없음 · --json = INPUT_UNAVAILABLE (details.url). --yes 는 적용하지 않는다.
 * 고객 CLI 번들에 들어간다 (Zod · 서버 코드 import 금지).
 */
export interface UrlAsk {
  command: string
  message: string
  url: string
}

export async function askUrl(
  io: CliIo,
  lines: LineReader,
  request: UrlAsk,
  options: { json: boolean; signal: AbortSignal },
): Promise<boolean> {
  const { command, message, url } = request
  if (!io.isTTY || options.json) {
    const reason = options.json ? "--json output cannot prompt" : "stdin is not a terminal"
    throw new MextError(
      "INPUT_UNAVAILABLE",
      `${command} asked "${message}" at ${url}, but ${reason}. Open the URL, then run the command again.`,
      { command, url },
    )
  }
  const question = async (prompt: string): Promise<string> => {
    const answer = await lines.question(prompt, options.signal)
    if (options.signal.aborted) throw new CliInterrupted()
    return (answer ?? "").trim()
  }
  io.stderr.write(`${message}\n  ${url}\n`)
  if (/^n(o)?$/i.test(await question("Open this URL? [Y/n] "))) return false
  const decision = browserDecision(io.env)
  if (decision.open) systemBrowserOpener(io.env)(url)
  else io.stderr.write("Open the URL above in a browser.\n")
  await question("Press Enter when done. ")
  return true
}
