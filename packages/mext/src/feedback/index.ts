import { appendFile, mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import type { FeedbackReport, FeedbackSink, FeedbackSinkContext, FeedbackSinkResult } from "../feedback.ts"
import { renderFeedback, type FeedbackFormat, type FeedbackTemplate } from "../feedback-render.ts"

/**
 * 내장 sink (specs/feedback.md §5.4). 메일 · 전화 · 메신저 업체 의존 없음 (fetch · fs 만).
 * 업체 호출 (Resend · SES · Twilio …) 은 도입 프로젝트가 주입한 함수가 한다
 */

export type {
  FeedbackConfig,
  FeedbackContext,
  FeedbackFailure,
  FeedbackReport,
  FeedbackResult,
  FeedbackSink,
  FeedbackSinkContext,
  FeedbackSinkResult,
} from "../feedback.ts"
export type { FeedbackFormat, FeedbackRender, FeedbackTemplate, RenderedFeedback } from "../feedback-render.ts"
export { renderFeedback as render } from "../feedback-render.ts"

export interface RouteRule {
  /** 없음 = 나머지 전부. 마지막 규칙은 when 이 없어야 한다 */
  when?: (report: FeedbackReport) => boolean | Promise<boolean>
  sink: FeedbackSink
}

/**
 * 보고별 sink 선택 (§5.3). first (기본) = 처음 맞는 하나, all = 맞는 것 전부 (응답 = 마지막 sink 반환값).
 * all 에서 하나라도 예외 = 나머지는 계속 호출하고 끝에 예외 (응답 = EXECUTION_ERROR)
 */
export function route(rules: readonly RouteRule[], options: { mode?: "first" | "all" } = {}): FeedbackSink {
  if (!Array.isArray(rules) || rules.length === 0) throw new TypeError("feedback route: rules must be a non-empty array")
  for (const [i, rule] of rules.entries()) {
    if (typeof rule?.sink !== "function") throw new TypeError(`feedback route: rules[${i}].sink must be a function`)
    if (rule.when !== undefined && typeof rule.when !== "function") throw new TypeError(`feedback route: rules[${i}].when must be a function`)
  }
  if (rules.at(-1)!.when !== undefined) {
    throw new TypeError("feedback route: the last rule must have no `when` (it receives every report no other rule matched)")
  }
  const mode = options.mode ?? "first"
  if (mode !== "first" && mode !== "all") throw new TypeError('feedback route: mode must be "first" or "all"')
  return async (report, ctx) => {
    if (mode === "first") {
      for (const rule of rules) {
        if (rule.when === undefined || (await rule.when(report))) return rule.sink(report, ctx)
      }
      return undefined
    }
    let last: FeedbackSinkResult | void = undefined
    const errors: unknown[] = []
    for (const rule of rules) {
      if (rule.when !== undefined && !(await rule.when(report))) continue
      try {
        last = await rule.sink(report, ctx)
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, `feedback route: ${errors.length} sinks failed`)
    return last
  }
}

export interface Mail {
  to: string | string[]
  from?: string
  subject: string
  text: string
  html?: string
}

/** 메일 (§5.4). send = 업체 · SMTP 호출 (Resend · SES · nodemailer …). as "html" = text 도 함께 */
export function email(options: {
  to: string | string[]
  from?: string
  send: (mail: Mail, signal: AbortSignal) => unknown
  as?: "text" | "html"
  template?: FeedbackTemplate
}): FeedbackSink {
  if (typeof options?.send !== "function") throw new TypeError("feedback email: send must be a function")
  if (!validRecipients(options.to)) throw new TypeError("feedback email: to must be an address or a non-empty list of addresses")
  const as = options.as ?? "text"
  if (as !== "text" && as !== "html") throw new TypeError('feedback email: as must be "text" or "html"')
  return async (report, ctx) => {
    const render = options.template ?? renderFeedback
    const text = render(report, "text")
    const mail: Mail = {
      to: options.to,
      ...(options.from !== undefined ? { from: options.from } : {}),
      subject: text.subject,
      text: text.body,
      ...(as === "html" ? { html: render(report, "html").body } : {}),
    }
    await options.send(mail, ctx.signal)
  }
}

const MAILTO_BODY_MAX = 2000

/** 보내지 않는다. 미리 채운 mailto: 링크 (status draft). 본문 2000자 초과 = 잘림 + message 에 전체 */
export function mailto(options: { to: string; template?: FeedbackTemplate }): FeedbackSink {
  if (!validRecipients(options?.to) || typeof options.to !== "string") throw new TypeError("feedback mailto: to must be an address")
  return (report) => {
    const { subject, body } = (options.template ?? renderFeedback)(report, "text")
    const cut = truncate(body, MAILTO_BODY_MAX)
    const url = `mailto:${encodeURIComponent(options.to).replaceAll("%40", "@")}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(cut.text)}`
    return {
      status: "draft",
      url,
      ...(cut.truncated
        ? { message: `${DRAFT_MESSAGE} The link body was shortened; paste the full report below into the mail.\n\n${body}` }
        : {}),
    }
  }
}

const ISSUE_URL_MAX = 8000

/** 보내지 않는다. 미리 채운 GitHub new issue URL (status draft). 8000자 초과 = 본문 줄임 + message 에 전체 */
export function githubIssueLink(options: { repo: string; labels?: string[]; template?: FeedbackTemplate }): FeedbackSink {
  const repo = checkRepo(options?.repo, "githubIssueLink")
  const labels = checkLabels(options.labels, "githubIssueLink")
  return (report) => {
    const { subject, body } = (options.template ?? renderFeedback)(report, "markdown")
    const base = `https://github.com/${repo}/issues/new?title=${encodeURIComponent(subject)}${labels.length > 0 ? `&labels=${encodeURIComponent(labels.join(","))}` : ""}&body=`
    const url = (text: string) => base + encodeURIComponent(text)
    if (url(body).length <= ISSUE_URL_MAX) return { status: "draft", url: url(body) }
    // 인코딩 후 길이가 상한 안에 들 때까지 줄인다 (이분 탐색, 문자 단위)
    let low = 0
    let high = body.length
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (url(truncate(body, mid).text).length <= ISSUE_URL_MAX) low = mid
      else high = mid - 1
    }
    return {
      status: "draft",
      url: url(truncate(body, low).text),
      message: `${DRAFT_MESSAGE} The issue body was shortened; paste the full report below into the issue.\n\n${body}`,
    }
  }
}

/** GitHub REST 로 issue 생성 (status recorded, id = 번호). 공개 저장소면 approval 권장 (§6) */
export function githubIssue(options: {
  repo: string
  token: string
  labels?: string[]
  template?: FeedbackTemplate
  /** 기본 https://api.github.com (GitHub Enterprise = <host>/api/v3) */
  apiUrl?: string
}): FeedbackSink {
  const repo = checkRepo(options?.repo, "githubIssue")
  const labels = checkLabels(options.labels, "githubIssue")
  if (typeof options.token !== "string" || options.token === "") throw new TypeError("feedback githubIssue: token must be a non-empty string")
  const api = (options.apiUrl ?? "https://api.github.com").replace(/\/+$/, "")
  return async (report, ctx) => {
    const { subject, body } = (options.template ?? renderFeedback)(report, "markdown")
    const response = await fetch(`${api}/repos/${repo}/issues`, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${options.token}`,
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
      },
      body: JSON.stringify({ title: subject, body, ...(labels.length > 0 ? { labels } : {}) }),
      signal: ctx.signal,
    })
    if (!response.ok) throw new Error(`feedback githubIssue: GitHub responded ${response.status}`)
    const created = (await response.json()) as { number?: unknown; html_url?: unknown }
    return {
      status: "recorded",
      ...(typeof created.number === "number" ? { id: String(created.number) } : {}),
      ...(typeof created.html_url === "string" ? { url: created.html_url } : {}),
    }
  }
}

/** POST. 기본 = FeedbackReport JSON, as 지정 = { subject, body }. 2xx 외 = 예외 */
export function webhook(url: string, options: { headers?: Record<string, string>; as?: FeedbackFormat; template?: FeedbackTemplate } = {}): FeedbackSink {
  const parsed = httpUrl(url, "webhook")
  return async (report, ctx) => {
    const payload = options.as !== undefined ? (options.template ?? renderFeedback)(report, options.as) : report
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...options.headers },
      body: JSON.stringify(payload),
      signal: ctx.signal,
    })
    if (!response.ok) throw new Error(`feedback webhook: ${parsed.host} responded ${response.status}`)
  }
}

/** 한 줄 = FeedbackReport JSON. 로컬 · 개발 · 사내 */
export function jsonl(path: string): FeedbackSink {
  if (typeof path !== "string" || path === "") throw new TypeError("feedback jsonl: path must be a non-empty string")
  return async (report: FeedbackReport, _ctx: FeedbackSinkContext) => {
    await mkdir(dirname(path), { recursive: true })
    await appendFile(path, `${JSON.stringify(report)}\n`)
  }
}

/**
 * 화면 envelope (viewTransport, §9.3) 을 원래 수집 서버로 그대로 POST (예: Sentry DSN 의 envelope 엔드포인트).
 * envelope 이 아닌 보고 = TypeError (route 로 나눈다: when: (r) => r.report.kind === "envelope").
 * tags true = event · transaction 항목에 mext.* 태그 (surface · host · view · principal) 를 더한다. 해석 실패 = 원본 그대로
 */
export function relay(url: string, options: { headers?: Record<string, string>; tags?: boolean } = {}): FeedbackSink {
  const parsed = httpUrl(url, "relay")
  return async (report, ctx) => {
    if (!isEnvelope(report)) throw new TypeError("feedback relay: only view envelope reports can be relayed (route other reports to another sink)")
    const raw = report.report.encoding === "base64" ? Buffer.from(report.report.envelope, "base64") : Buffer.from(report.report.envelope, "utf8")
    const body = options.tags === true ? (tagEnvelope(raw, mextTags(report)) ?? raw) : raw
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-sentry-envelope", ...options.headers },
      body: new Uint8Array(body),
      signal: ctx.signal,
    })
    if (!response.ok) throw new Error(`feedback relay: ${parsed.host} responded ${response.status}`)
  }
}

function isEnvelope(report: FeedbackReport): report is FeedbackReport & { report: { envelope: string; encoding?: "base64" } } {
  return report.source === "view" && report.report.kind === "envelope" && typeof report.report.envelope === "string"
}

function mextTags(report: FeedbackReport): Record<string, string> {
  const c = report.context
  const tags: Record<string, string> = { "mext.surface": c.surface, "mext.server": c.server.name }
  if (c.view) {
    tags["mext.view"] = c.view.resourceUri
    tags["mext.view_hash"] = c.view.viewHash
    if (c.view.stale === true) tags["mext.stale"] = "true"
    const h = c.view.host
    if (h?.name !== undefined) tags["mext.host"] = h.version !== undefined ? `${h.name} ${h.version}` : h.name
    if (h?.platform !== undefined) tags["mext.platform"] = h.platform
  }
  if (c.principal?.id !== undefined) tags["mext.principal"] = c.principal.id
  return tags
}

/** envelope = header 줄 + (item header 줄 + payload) 반복. length 가 있으면 바이트 수, 없으면 줄 끝까지 */
function tagEnvelope(raw: Buffer, tags: Record<string, string>): Buffer | undefined {
  try {
    const parts: Buffer[] = []
    let at = raw.indexOf(10)
    if (at < 0) return undefined
    parts.push(raw.subarray(0, at + 1))
    at++
    while (at < raw.length) {
      const end = raw.indexOf(10, at)
      const headerLine = raw.subarray(at, end < 0 ? raw.length : end)
      if (headerLine.length === 0) {
        at = end + 1
        continue
      }
      const header = JSON.parse(headerLine.toString("utf8")) as { type?: unknown; length?: unknown }
      at = end < 0 ? raw.length : end + 1
      let payload: Buffer
      if (typeof header.length === "number") {
        payload = raw.subarray(at, at + header.length)
        at += header.length
        if (raw[at] === 10) at++
      } else {
        const stop = raw.indexOf(10, at)
        payload = raw.subarray(at, stop < 0 ? raw.length : stop)
        at = stop < 0 ? raw.length : stop + 1
      }
      if (header.type === "event" || header.type === "transaction") {
        const event = JSON.parse(payload.toString("utf8")) as { tags?: Record<string, unknown> }
        event.tags = { ...event.tags, ...tags }
        payload = Buffer.from(JSON.stringify(event), "utf8")
        if (typeof header.length === "number") header.length = payload.length
      }
      parts.push(Buffer.from(`${JSON.stringify(header)}\n`, "utf8"), payload, Buffer.from("\n"))
    }
    return Buffer.concat(parts)
  } catch {
    return undefined
  }
}

const DRAFT_MESSAGE = "A draft report was prepared. Ask the user to open the link, review the text, and submit it themselves."
const TRUNCATED = "\n\n[truncated]"

function truncate(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false }
  return { text: text.slice(0, Math.max(0, max - TRUNCATED.length)) + TRUNCATED, truncated: true }
}

function httpUrl(url: string, name: string): URL {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new TypeError(`feedback ${name}: url must be an absolute URL`)
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new TypeError(`feedback ${name}: url must be http(s)`)
  return parsed
}

function validRecipients(to: unknown): boolean {
  if (typeof to === "string") return to.includes("@")
  return Array.isArray(to) && to.length > 0 && to.every((t) => typeof t === "string" && t.includes("@"))
}

function checkRepo(repo: unknown, name: string): string {
  if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new TypeError(`feedback ${name}: repo must be "owner/name"`)
  return repo
}

function checkLabels(labels: unknown, name: string): string[] {
  if (labels === undefined) return []
  if (!Array.isArray(labels) || !labels.every((l) => typeof l === "string" && l !== "")) {
    throw new TypeError(`feedback ${name}: labels must be a list of strings`)
  }
  return labels
}
