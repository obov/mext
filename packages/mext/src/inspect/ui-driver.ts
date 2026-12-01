/**
 * 화면 단계 (specs/apps.md §10.9) 의 브라우저 드라이버 계약. 본체 = 여는 호출 · 기대 판정 · 기록, 드라이버 = 조작 · 읽기 · 스크린샷만.
 * 구현은 본체 밖 모듈 (mext inspect run --ui <모듈>, 예 packages/mext-ui-playwright). 본체는 브라우저 라이브러리를 import 하지 않는다
 */

export interface UiOpenOptions {
  /** inspect ui 페이지 (/?view=<도구>&as=<프로필>&record=<기록 id>) */
  url: string
  /** 페이지 문서에서 화면 문서까지 들어갈 iframe 선택자 (첫 항목 = 화면을 담은 iframe 요소, 스크린샷 대상) */
  frames: readonly string[]
  /** load 까지 기다리는 상한 */
  timeoutMs: number
  signal?: AbortSignal
}

/** 연 페이지 하나. 선택자 = 화면 문서 기준 (page: true = 페이지 문서). 실패 = throw (사람이 읽을 이유) */
export interface UiPage {
  /** 나타나고 누를 수 있을 때까지 기다린 뒤 클릭 */
  click(selector: string, options: { timeoutMs: number }): Promise<void>
  /** 입력란 값을 바꾼다 */
  fill(selector: string, text: string, options: { timeoutMs: number }): Promise<void>
  /** 키 입력 (Enter · Tab · Escape …) */
  press(selector: string, key: string, options: { timeoutMs: number }): Promise<void>
  /** 지금 맞는 요소들의 textContent (기다리지 않는다) */
  texts(selector: string, options?: { page?: boolean }): Promise<string[]>
  /** PNG. 화면 = frames 의 첫 iframe 요소 · page = 페이지 전체. 폴더는 부르는 쪽이 만든다 */
  screenshot(file: string, options?: { page?: boolean }): Promise<void>
  close(): Promise<void>
}

export interface UiDriver {
  /** 표시 이름 (결과 · 로그) */
  name?: string
  open(options: UiOpenOptions): Promise<UiPage>
  /** 모든 시나리오가 끝난 뒤 만든 쪽이 부른다 */
  close?(): Promise<void>
}

/** --ui 모듈의 default export 가 함수일 때 받는 값 */
export interface UiPluginContext {
  cwd: string
  env: Record<string, string | undefined>
}

export type UiPlugin = UiDriver | ((context: UiPluginContext) => UiDriver | Promise<UiDriver>)

export function isUiDriver(value: unknown): value is UiDriver {
  return typeof value === "object" && value !== null && typeof (value as Record<string, unknown>).open === "function"
}

/** inspect ui 페이지의 Apps 패널: 화면 iframe (sandbox proxy 문서) → 그 안의 화면 iframe (apps-panel.js mount) */
export const VIEW_FRAMES: readonly string[] = Object.freeze(["#apps .apps-frame iframe", "iframe"])
/** 페이지 자동 모드의 상태 글자: loading · ready · failed: <이유> (apps-panel.js) */
export const VIEW_STATUS = "#mext-view-status"
