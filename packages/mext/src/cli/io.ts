import { createInterface, type Interface } from "node:readline"
import type { Readable } from "node:stream"

export interface CliWriter {
  write(chunk: string): unknown
}

/** CLI 실행 환경. 테스트는 일부만 주입 (나머지 = process) */
export interface CliIo {
  stdin: Readable
  stdout: CliWriter
  stderr: CliWriter
  /** 대화형 터미널 여부 (stdin · stderr). false 면 ctx.ask = 즉시 오류 (--yes 의 confirm 제외) */
  isTTY: boolean
  env: Record<string, string | undefined>
  cwd: string
  /** abort = SIGINT. ctx.signal 로 전달, exit 130 */
  signal?: AbortSignal
}

export function resolveIo(io: Partial<CliIo> = {}): CliIo {
  return {
    stdin: io.stdin ?? process.stdin,
    stdout: io.stdout ?? process.stdout,
    stderr: io.stderr ?? process.stderr,
    isTTY: io.isTTY ?? (process.stdin.isTTY === true && process.stderr.isTTY === true),
    env: io.env ?? process.env,
    cwd: io.cwd ?? process.cwd(),
    signal: io.signal,
  }
}

/** stdin 전체 (stdin - 입력) */
export async function readAll(stdin: Readable): Promise<string> {
  let text = ""
  for await (const chunk of stdin) text += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8")
  return text
}

/** 대화형 프롬프트용 줄 읽기. 한 실행에서 readline 하나를 공유 (버퍼 유실 방지) */
export interface LineReader {
  /** 프롬프트를 stderr 에 쓰고 한 줄 읽기. EOF = undefined. signal abort = undefined */
  question(prompt: string, signal?: AbortSignal): Promise<string | undefined>
  close(): void
}

export function createLineReader(io: CliIo): LineReader {
  let rl: Interface | undefined
  const lines: string[] = []
  const waiting: ((line: string | undefined) => void)[] = []
  let closed = false

  const open = (): void => {
    if (rl || closed) return
    rl = createInterface({ input: io.stdin, terminal: false })
    rl.on("line", (line) => {
      const next = waiting.shift()
      if (next) next(line)
      else lines.push(line)
    })
    rl.on("close", () => {
      closed = true
      for (const w of waiting.splice(0)) w(undefined)
    })
  }

  return {
    question(prompt, signal) {
      io.stderr.write(prompt)
      if (lines.length > 0) return Promise.resolve(lines.shift())
      open()
      if (closed) return Promise.resolve(undefined)
      return new Promise((resolve) => {
        const done = (line: string | undefined): void => {
          signal?.removeEventListener("abort", onAbort)
          resolve(line)
        }
        const onAbort = (): void => {
          const i = waiting.indexOf(done)
          if (i >= 0) waiting.splice(i, 1)
          done(undefined)
        }
        if (signal?.aborted) return done(undefined)
        signal?.addEventListener("abort", onAbort, { once: true })
        waiting.push(done)
      })
    },
    close() {
      closed = true
      rl?.close()
      rl = undefined
    },
  }
}
