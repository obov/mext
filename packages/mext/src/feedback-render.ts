import type { FeedbackReport } from "./feedback.ts"

/**
 * 보고 1건 → 받는 매체의 글 (specs/feedback.md §5.2). 내장 sink 는 모두 이것을 거치고, 도입 프로젝트 sink 는 ctx.render 로 쓴다.
 * principal.id 는 넣지 않는다 (사람이 읽는 글이 외부로 나간다)
 */
export type FeedbackFormat = "text" | "markdown" | "html" | "short"

export interface RenderedFeedback {
  subject: string
  body: string
}

export type FeedbackRender = (report: FeedbackReport, as: FeedbackFormat) => RenderedFeedback

/** 내장 sink 의 선택 옵션. 기본 render 를 대체 (개발자 자유 형식) */
export type FeedbackTemplate = FeedbackRender

const SHORT_MAX = 160
const SUBJECT_MAX = 200

/** 구조형 입력에서 본문 칸 (이름 · 값). 순서 고정 */
const STRUCTURED_SECTIONS: readonly (readonly [string, string])[] = [
  ["expected", "Expected"],
  ["actual", "Actual"],
  ["proposedFix", "Proposed fix"],
]
const STRUCTURED_KEYS = new Set(["summary", "category", "severity", "command", "expected", "actual", "proposedFix"])

export const renderFeedback: FeedbackRender = (report, as) => {
  const subject = subjectOf(report)
  if (as === "short") return { subject, body: shortLine(report, subject) }
  const sections = sectionsOf(report)
  const context = contextLines(report)
  if (as === "markdown") {
    const parts = [
      ...sections.map(([title, value]) => (title === "" ? value : `### ${title}\n\n${value}`)),
      `### Context\n\n${context.map(([k, v]) => `- **${k}**: \`${v.replaceAll("`", "'")}\``).join("\n")}`,
    ]
    return { subject, body: `${parts.join("\n\n")}\n` }
  }
  if (as === "html") {
    const parts = [
      ...sections.map(([title, value]) => (title === "" ? paragraph(value) : `<h3>${escapeHtml(title)}</h3>\n${paragraph(value)}`)),
      `<h3>Context</h3>\n<ul>\n${context.map(([k, v]) => `<li><strong>${escapeHtml(k)}</strong>: <code>${escapeHtml(v)}</code></li>`).join("\n")}\n</ul>`,
    ]
    return { subject, body: `${parts.join("\n")}\n` }
  }
  const parts = [
    ...sections.map(([title, value]) => (title === "" ? value : `${title}:\n${value}`)),
    `Context:\n${context.map(([k, v]) => `  ${k}: ${v}`).join("\n")}`,
  ]
  return { subject, body: `${parts.join("\n\n")}\n` }
}

function subjectOf(report: FeedbackReport): string {
  const r = report.report
  if (report.source === "view") return clip(`[view ${String(r.kind)}] ${report.context.view?.resourceUri ?? ""}: ${String(r.message)}`, SUBJECT_MAX)
  const kind = inputKind(report)
  const raw = kind === "structured" ? String(r.summary) : kind === "free" ? firstLine(String(r.message)) : `Feedback for ${report.context.server.name}`
  return clip(raw, SUBJECT_MAX)
}

/** "[blocker] users.get: INVALID_ARGUMENT — <summary>" (160자) */
function shortLine(report: FeedbackReport, subject: string): string {
  if (report.source === "view") return clip(subject.replaceAll(/\s+/g, " "), SHORT_MAX)
  const severity = typeof report.report.severity === "string" ? `[${report.report.severity}] ` : ""
  const command = report.context.command?.id ?? report.context.failure?.command
  const code = report.context.failure?.code
  const where = command !== undefined ? `${command}${code !== undefined ? `: ${code}` : ""} — ` : code !== undefined ? `${code} — ` : ""
  return clip(`${severity}${where}${subject}`.replaceAll(/\s+/g, " "), SHORT_MAX)
}

/** [제목, 값]. 제목 "" = 제목 없는 첫 문단 */
function sectionsOf(report: FeedbackReport): [string, string][] {
  const r = report.report
  if (report.source === "view") {
    const out: [string, string][] = [["", `${String(r.message)}\n(${String(r.kind)}, ${String(r.count)}×)`]]
    const frames = Array.isArray(r.frames) ? (r.frames as { file: string; line: number; column: number; function?: string }[]) : []
    if (frames.length > 0) out.push(["Source", frames.map((f) => `${f.function !== undefined ? `${f.function} ` : ""}${f.file}:${f.line}:${f.column}`).join("\n")])
    if (typeof r.stack === "string") out.push(["Stack", r.stack])
    return out
  }
  const kind = inputKind(report)
  if (kind === "free") return [["", String(r.message)]]
  if (kind === "structured") {
    const out: [string, string][] = [["", `${String(r.summary)}\n(${String(r.category)}, ${String(r.severity)})`]]
    for (const [key, title] of STRUCTURED_SECTIONS) {
      if (typeof r[key] === "string" && r[key] !== "") out.push([title, r[key]])
    }
    const extra = Object.entries(r).filter(([k, v]) => !STRUCTURED_KEYS.has(k) && v !== undefined)
    if (extra.length > 0) out.push(["Fields", extra.map(([k, v]) => `${k}: ${valueText(v)}`).join("\n")])
    return out
  }
  const fields = Object.entries(r).filter(([, v]) => v !== undefined)
  return [["Report", fields.length > 0 ? fields.map(([k, v]) => `${k}: ${valueText(v)}`).join("\n") : "(empty)"]]
}

function contextLines(report: FeedbackReport): [string, string][] {
  const c = report.context
  const lines: [string, string][] = [
    ["server", `${c.server.name}${c.server.version !== undefined ? `@${c.server.version}` : ""} (${c.server.manifestHash.slice(0, 12)})`],
    ["surface", `${c.surface} (${c.transport})`],
  ]
  if (c.command) lines.push(["command", `${c.command.id}${c.command.known ? "" : c.command.hidden === true ? " (hidden)" : " (unknown)"}`])
  else if (typeof report.report.command === "string") lines.push(["command", `${report.report.command} (unknown)`])
  if (c.failure) lines.push(["failure", `${c.failure.command} ${c.failure.code} at ${c.failure.at}`])
  if (c.client) lines.push(["client", `${c.client.name}${c.client.version !== undefined ? ` ${c.client.version}` : ""}`])
  if (c.view) {
    lines.push(["view", `${c.view.resourceUri} (${c.view.viewHash}${c.view.stale === true ? ", stale" : ""})`])
    const h = c.view.host
    if (h) {
      const parts = [h.name !== undefined ? `${h.name}${h.version !== undefined ? ` ${h.version}` : ""}` : undefined, h.platform, h.displayMode, h.theme, h.locale].filter((p) => p !== undefined)
      if (parts.length > 0) lines.push(["host", parts.join(", ")])
    }
  }
  if (c.traceId !== undefined) lines.push(["trace", c.traceId])
  lines.push(["report", `${report.id} (${report.fingerprint})`])
  return lines
}

function inputKind(report: FeedbackReport): "structured" | "free" | "custom" {
  const r = report.report
  if (typeof r.summary === "string" && typeof r.category === "string" && typeof r.severity === "string") return "structured"
  if (typeof r.message === "string" && Object.keys(r).every((k) => k === "message" || k === "command")) return "free"
  return "custom"
}

function valueText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value)
}

function firstLine(text: string): string {
  return text.trim().split("\n", 1)[0] ?? ""
}

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

function paragraph(text: string): string {
  return `<p>${escapeHtml(text).replaceAll("\n", "<br>")}</p>`
}

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")
}
