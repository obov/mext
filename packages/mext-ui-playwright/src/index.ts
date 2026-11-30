import { existsSync } from "node:fs"
import { chromium, type Browser, type FrameLocator, type Locator, type Page } from "playwright-core"
import type { UiDriver, UiOpenOptions, UiPage, UiPluginContext } from "@obov/mext/inspect"

/**
 * Playwright UI 드라이버 (specs/apps.md §10.9): mext inspect run --ui packages/mext-ui-playwright/src/index.ts.
 * 본체가 준 페이지를 열고, 본체가 준 iframe 선택자 목록을 따라 화면 문서에 들어가 조작 · 읽기 · 스크린샷만 한다 (판정 없음).
 * 브라우저 = MEXT_UI_BROWSER (Chromium 계열 실행 파일) 또는 설치된 Google Chrome. Playwright 브라우저를 내려받지 않는다
 */

export interface PlaywrightDriverOptions {
  /** Chromium 계열 실행 파일. 없음 = 설치된 Google Chrome (channel chrome) */
  executablePath?: string
  /** 기본 true */
  headless?: boolean
}

export function playwrightDriver(options: PlaywrightDriverOptions = {}): UiDriver {
  let browser: Promise<Browser> | undefined
  const launch = (): Promise<Browser> => {
    if (options.executablePath !== undefined && !existsSync(options.executablePath)) {
      return Promise.reject(new Error(`MEXT_UI_BROWSER: ${options.executablePath} not found`))
    }
    browser ??= chromium
      .launch({
        headless: options.headless ?? true,
        ...(options.executablePath !== undefined ? { executablePath: options.executablePath } : { channel: "chrome" }),
      })
      .catch((error: unknown) => {
        browser = undefined
        const reason = error instanceof Error ? error.message.split("\n")[0] : String(error)
        throw new Error(`cannot start a browser (${reason}). Install Google Chrome, or set MEXT_UI_BROWSER to a Chromium executable`)
      })
    return browser
  }
  return {
    name: "playwright",
    async open(open: UiOpenOptions): Promise<UiPage> {
      const context = await (await launch()).newContext({ viewport: { width: 1280, height: 900 } })
      const page = await context.newPage()
      const abort = () => void context.close().catch(() => {})
      open.signal?.addEventListener("abort", abort, { once: true })
      try {
        await page.goto(open.url, { waitUntil: "load", timeout: open.timeoutMs })
      } catch (error) {
        await context.close().catch(() => {})
        throw error
      }
      return pageOf(page, open.frames, async () => {
        open.signal?.removeEventListener("abort", abort)
        await context.close()
      })
    },
    async close() {
      const started = browser
      browser = undefined
      if (started) await (await started.catch(() => undefined))?.close()
    },
  }
}

function pageOf(page: Page, frames: readonly string[], close: () => Promise<void>): UiPage {
  const view = (): FrameLocator => {
    let frame = page.frameLocator(frames[0]!)
    for (const selector of frames.slice(1)) frame = frame.frameLocator(selector)
    return frame
  }
  const target = (selector: string, inPage = false): Locator => (inPage ? page.locator(selector) : view().locator(selector))
  return {
    async click(selector, { timeoutMs }) {
      await target(selector).first().click({ timeout: timeoutMs })
    },
    async fill(selector, text, { timeoutMs }) {
      await target(selector).first().fill(text, { timeout: timeoutMs })
    },
    async press(selector, key, { timeoutMs }) {
      await target(selector).first().press(key, { timeout: timeoutMs })
    },
    async texts(selector, options = {}) {
      return target(selector, options.page === true).allTextContents()
    },
    async screenshot(file, options = {}) {
      if (options.page === true) await page.screenshot({ path: file, fullPage: true })
      else await page.locator(frames[0]!).first().screenshot({ path: file })
    },
    close,
  }
}

/** --ui 모듈의 default export: 환경변수 MEXT_UI_BROWSER (실행 파일) · MEXT_UI_HEADED=1 (창 보이기) */
export default function (context: UiPluginContext): UiDriver {
  const executablePath = context.env.MEXT_UI_BROWSER
  return playwrightDriver({
    ...(executablePath !== undefined && executablePath !== "" ? { executablePath } : {}),
    headless: context.env.MEXT_UI_HEADED !== "1",
  })
}
