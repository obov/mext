import { spawn } from "node:child_process"

/**
 * login 의 브라우저 판정 · 열기 (spec §5 login 브라우저 판정 · headless).
 * 열지 않음 = SSH 세션 (SSH_CONNECTION · SSH_CLIENT · SSH_TTY) · Linux 에서 DISPLAY · WAYLAND_DISPLAY 없음.
 * 여는 명령 = BROWSER (있으면) → open (macOS) · start (Windows) · xdg-open.
 */

export interface BrowserDecision {
  open: boolean
  /** 열지 않는 이유 (안내 출력용) */
  reason?: "ssh" | "no-display"
}

/** URL 을 브라우저로 연다. 실패는 무시 (URL 은 항상 stderr 에 출력) */
export type BrowserOpener = (url: string) => void

export function browserDecision(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): BrowserDecision {
  if (["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"].some((k) => nonEmpty(env[k]))) return { open: false, reason: "ssh" }
  if (platform === "linux" && !nonEmpty(env.DISPLAY) && !nonEmpty(env.WAYLAND_DISPLAY)) {
    return { open: false, reason: "no-display" }
  }
  return { open: true }
}

/** 기본 opener. BROWSER = 명령 (공백 구분 인자, %s 가 있으면 URL 로 치환 · 없으면 끝에 URL) */
export function systemBrowserOpener(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): BrowserOpener {
  return (url) => {
    let command: string
    let args: string[]
    const browser = env.BROWSER?.trim()
    if (browser) {
      const parts = browser.split(/\s+/)
      command = parts[0]!
      const rest = parts.slice(1)
      args = rest.some((p) => p.includes("%s")) ? rest.map((p) => p.replace(/%s/g, url)) : [...rest, url]
    } else if (platform === "darwin") {
      command = "open"
      args = [url]
    } else if (platform === "win32") {
      command = "cmd"
      args = ["/c", "start", '""', url.replace(/&/g, "^&")]
    } else {
      command = "xdg-open"
      args = [url]
    }
    try {
      const child = spawn(command, args, { detached: true, stdio: "ignore" })
      child.on("error", () => {})
      child.unref()
    } catch {
      // 브라우저 없음
    }
  }
}

function nonEmpty(value: string | undefined): boolean {
  return value !== undefined && value !== ""
}
