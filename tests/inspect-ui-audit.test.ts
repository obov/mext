import { after, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import type { AuditEvent } from "@obov/mext"
import { auditChannel, createInspector, parseProfiles, startUiServer, type AuditChannel, type UiServer } from "@obov/mext/inspect"

// 웹 UI 감사 탭의 seq 커서 (specs/inspector.md §5 · §6 seq · 갱신): ui-server 가 감사 이벤트마다 seq 를 붙이고,
// 페이지는 (재)연결마다 스트림을 먼저 연 뒤 GET /api/audit 를 다시 받아 seq 로 합친다. 합치기 = ui.html 의 @fold 구간을 그대로 실행한다

const tmps: string[] = []
after(() => {
  for (const dir of tmps) rmSync(dir, { recursive: true, force: true })
})

const event = (command: string, at = "2026-01-01T00:00:00.000Z"): AuditEvent => ({
  command,
  readOnly: true,
  at,
  durationMs: 0,
  surface: "mcp",
  transport: "http",
  principal: { id: "anonymous", kind: "anonymous" },
  outcome: "success",
})

interface Ctx {
  ui: UiServer
  channel: AuditChannel
  /** GET /api/audit → 본문 · 마지막 seq 헤더 */
  audit(): Promise<{ events: AuditEvent[]; seq: string | null; status: number }>
  /** /api/events 스트림을 연다. lines = 받은 감사 줄 */
  open(): Promise<{ lines: { type: string; event: AuditEvent; seq: number }[]; until(n: number): Promise<void>; close(): void }>
}

async function withUi(run: (ctx: Ctx) => Promise<void>, before: AuditEvent[] = []): Promise<void> {
  const channel = auditChannel()
  // 대상 서버에는 연결하지 않는다 (감사 API 만 본다)
  const inspector = createInspector({ url: "http://127.0.0.1:9/mcp", profiles: parseProfiles({ profiles: { anonymous: {} } }, "inline"), env: {}, audit: channel })
  for (const e of before) channel.push(e)
  const cwd = mkdtempSync(join(tmpdir(), "mext-inspect-ui-audit-"))
  tmps.push(cwd)
  const ui = await startUiServer({ inspector, target: { url: "http://127.0.0.1:9/mcp", source: "flag" }, cwd, port: 0 })
  const headers = { "X-Mext-Inspect": ui.token }
  try {
    await run({
      ui,
      channel,
      async audit() {
        const response = await fetch(new URL("/api/audit", ui.url), { headers })
        return { events: (await response.json()) as AuditEvent[], seq: response.headers.get("x-mext-audit-seq"), status: response.status }
      },
      async open() {
        const controller = new AbortController()
        const response = await fetch(new URL("/api/events", ui.url), { headers, signal: controller.signal })
        const reader = response.body!.getReader()
        const decoder = new TextDecoder()
        const lines: { type: string; event: AuditEvent; seq: number }[] = []
        let text = ""
        return {
          lines,
          async until(n) {
            const end = Date.now() + 5_000
            while (lines.length < n) {
              if (Date.now() > end) throw new Error("timed out waiting for audit lines")
              const { value, done } = await reader.read()
              if (done) throw new Error("stream ended")
              text += decoder.decode(value, { stream: true })
              let i
              while ((i = text.indexOf("\n")) >= 0) {
                const line = text.slice(0, i)
                text = text.slice(i + 1)
                if (line) {
                  const parsed = JSON.parse(line)
                  if (parsed.type === "audit") lines.push(parsed)
                }
              }
            }
          },
          close: () => controller.abort(),
        }
      },
    })
  } finally {
    await ui.close()
    inspector.close()
  }
}

type Entry = { seq: number; value: unknown }
/** ui.html 의 @fold 구간 (seq 합치기) */
function fold() {
  const html = readFileSync(join(import.meta.dirname, "../packages/mext/src/inspect/ui.html"), "utf8")
  const start = html.indexOf("/* @fold:start")
  const end = html.indexOf("/* @fold:end */")
  assert.ok(start > 0 && end > start)
  const inner = runInNewContext(`${html.slice(start, end)}\n;({ withSeq, mergeSeq, seqSync, EVENTS_LIMIT })`) as Record<string, (...args: unknown[]) => unknown> & { EVENTS_LIMIT: number }
  const plain = (value: unknown): any => JSON.parse(JSON.stringify(value))
  return {
    withSeq: (list: unknown[], last: number) => plain(inner.withSeq!(list, last)) as Entry[],
    mergeSeq: (base: Entry[], extra: Entry[]) => plain(inner.mergeSeq!(base, extra)) as Entry[],
    seqSync: (limit?: number) => {
      const sync = inner.seqSync!(limit) as { log: Entry[]; connect(): Connection }
      return { get log() { return plain(sync.log) as Entry[] }, connect: () => sync.connect() }
    },
    limit: inner.EVENTS_LIMIT,
  }
}
interface Connection {
  push(entry: Entry): boolean
  loaded(snapshot: Entry[]): boolean
  failed(): boolean
}

describe("웹 UI 감사 탭: seq (서버)", () => {
  test("시작 전 보관분에 차례로 seq, /api/events 감사 줄 = { type, event, seq } (증가), GET /api/audit 본문 = AuditEvent[] + X-Mext-Audit-Seq = 마지막 seq", async () => {
    await withUi(
      async (ctx) => {
        const first = await ctx.audit()
        assert.equal(first.status, 200)
        assert.deepEqual(first.events, [event("a"), event("b")])
        assert.equal(first.seq, "2")
        const stream = await ctx.open()
        ctx.channel.push(event("c"))
        ctx.channel.push(event("c"))
        await stream.until(2)
        stream.close()
        assert.deepEqual(stream.lines, [
          { type: "audit", event: event("c"), seq: 3 },
          { type: "audit", event: event("c"), seq: 4 },
        ])
        const second = await ctx.audit()
        assert.deepEqual(second.events, [event("a"), event("b"), event("c"), event("c")])
        assert.equal(second.seq, "4")
      },
      [event("a"), event("b")],
    )
  })

  test("감사 이벤트 없음 = [] · X-Mext-Audit-Seq 0. 여러 스트림 = 같은 seq", async () => {
    await withUi(async (ctx) => {
      assert.deepEqual(await ctx.audit(), { events: [], seq: "0", status: 200 })
      const one = await ctx.open()
      const two = await ctx.open()
      ctx.channel.push(event("x"))
      await one.until(1)
      await two.until(1)
      one.close()
      two.close()
      assert.deepEqual([one.lines[0]!.seq, two.lines[0]!.seq], [1, 1])
    })
  })

  test("스트림을 닫고 push → 재조회 /api/audit 에 빠진 이벤트가 있고 seq 로 메운다", async () => {
    await withUi(async (ctx) => {
      const stream = await ctx.open()
      ctx.channel.push(event("a"))
      await stream.until(1)
      stream.close()
      ctx.channel.push(event("gap"))
      ctx.channel.push(event("gap"))
      const again = await ctx.open()
      ctx.channel.push(event("after"))
      await again.until(1)
      const snapshot = await ctx.audit()
      again.close()
      const api = fold()
      // 페이지와 같은 순서: 스트림 (seq 4) → 보관분 (1..4)
      const log = api.mergeSeq(api.withSeq(snapshot.events, Number(snapshot.seq)), again.lines.map((l) => ({ seq: l.seq, value: l.event })))
      assert.deepEqual(
        log.map((x) => [x.seq, (x.value as AuditEvent).command]),
        [
          [1, "a"],
          [2, "gap"],
          [3, "gap"],
          [4, "after"],
        ],
      )
    })
  })

  test("보관 상한 500: 오래된 것부터 버리고 헤더 seq 와 본문이 맞는다. 토큰 없음 · 다름 = 403", async () => {
    await withUi(async (ctx) => {
      for (let i = 0; i < 503; i++) ctx.channel.push(event(`c${i}`))
      const { events, seq } = await ctx.audit()
      assert.deepEqual([events.length, events[0]!.command, events.at(-1)!.command, seq], [500, "c3", "c502", "503"])
      const entries = fold().withSeq(events, Number(seq))
      assert.deepEqual([entries[0]!.seq, (entries[0]!.value as AuditEvent).command], [4, "c3"])
      for (const headers of [{}, { "X-Mext-Inspect": "wrong" }] as Record<string, string>[]) {
        for (const path of ["/api/audit", "/api/events"]) assert.equal((await fetch(new URL(path, ctx.ui.url), { headers })).status, 403, path)
      }
    })
  })
})

describe("웹 UI 감사 탭: seq 합치기 (@fold)", () => {
  const e = (seq: number, value: unknown = { command: `c${seq}` }): Entry => ({ seq, value })

  test("withSeq: 마지막 seq 에서 역산 (N − L + 1 … N)", () => {
    assert.deepEqual(fold().withSeq(["x", "y", "z"], 10), [e(8, "x"), e(9, "y"), e(10, "z")])
    assert.deepEqual(fold().withSeq([], 0), [])
  })

  test("초기 연결: 보관분과 모아 둔 줄이 겹침 = 한 번씩, 보관분 뒤의 줄만 붙는다", () => {
    const api = fold()
    const merged = api.mergeSeq([e(1), e(2), e(3)], [e(2), e(3), e(4), e(5)])
    assert.deepEqual(merged.map((x) => x.seq), [1, 2, 3, 4, 5])
  })

  test("초기 연결 유실 회귀: /api/audit 응답 ~ 스트림 연결 사이에 생긴 이벤트 = 모아 둔 줄에서 나온다", () => {
    const api = fold()
    // 보관분 = 1..2, 그 뒤 3 이 생기고 스트림이 3 · 4 를 받았다
    assert.deepEqual(api.mergeSeq([e(1), e(2)], [e(3), e(4)]).map((x) => x.seq), [1, 2, 3, 4])
    // 보관분이 비었고 (seq 0) 모아 둔 줄만 있다
    assert.deepEqual(api.mergeSeq([], [e(1)]).map((x) => x.seq), [1])
  })

  test("단절 후 재연결: 재조회 보관분이 빈 구간을 메우고 이후 줄은 seq > 마지막 일 때만", () => {
    const api = fold()
    // 끊기기 전 화면 = 1..2. 끊긴 동안 3..5, 재연결 뒤 스트림 = 5 · 6. 보관분 = 1..5 로 다시 만든다
    let log = api.mergeSeq([e(1), e(2), e(3), e(4), e(5)], [e(5), e(6)])
    assert.deepEqual(log.map((x) => x.seq), [1, 2, 3, 4, 5, 6])
    log = api.mergeSeq(log, [e(6)])
    log = api.mergeSeq(log, [e(7)])
    assert.deepEqual(log.map((x) => x.seq), [1, 2, 3, 4, 5, 6, 7])
  })

  test("중복 = seq 로만: 같은 seq 1회, 내용이 완전히 같은 다른 seq 2건 = 2건 모두", () => {
    const api = fold()
    const same = { command: "same", at: "2026-01-01T00:00:00.000Z" }
    const log = api.mergeSeq([e(1, same)], [e(1, same), e(2, same)])
    assert.deepEqual(log, [e(1, same), e(2, same)])
  })

  test("상한 500: 넘으면 오래된 것부터 버린다", () => {
    const api = fold()
    const base = Array.from({ length: 498 }, (_, i) => e(i + 1))
    const log = api.mergeSeq(base, [e(499), e(500), e(501), e(502)])
    assert.deepEqual([api.limit, log.length, log[0]!.seq, log.at(-1)!.seq], [500, 500, 3, 502])
  })
})

describe("웹 UI 감사 탭: 연결 경계 (@fold seqSync)", () => {
  const e = (seq: number): Entry => ({ seq, value: { command: `c${seq}` } })
  const seqs = (log: Entry[]) => log.map((x) => x.seq)

  test("로딩 중 줄은 모으고, 보관분 도착 = 그 자리에서 합침 + 곧바로 붙이는 상태 (합친 직후 같은 틱의 줄이 남는다, R1 회귀)", () => {
    const sync = fold().seqSync()
    const c = sync.connect()
    assert.equal(c.push(e(3)), false)
    assert.equal(c.push(e(4)), false)
    assert.deepEqual(sync.log, [])
    assert.equal(c.loaded([e(1), e(2), e(3)]), true)
    assert.deepEqual(seqs(sync.log), [1, 2, 3, 4])
    // 같은 동기 차례 (마이크로태스크 사이 없음) 에 온 줄
    assert.equal(c.push(e(5)), true)
    assert.equal(c.push(e(5)), false)
    assert.deepEqual(seqs(sync.log), [1, 2, 3, 4, 5])
  })

  test("앞 연결의 늦은 보관분 · 줄 = 무시 (새 목록을 덮지 않는다), 두 번째 loaded 도 무시", () => {
    const sync = fold().seqSync()
    const old = sync.connect()
    const now = sync.connect()
    assert.equal(now.loaded([e(1), e(2), e(3)]), true)
    assert.equal(old.loaded([e(1)]), false)
    assert.equal(old.push(e(9)), false)
    assert.equal(now.loaded([e(1)]), false)
    assert.deepEqual(seqs(sync.log), [1, 2, 3])
    assert.equal(old.failed(), false)
  })

  test("보관분 실패 = 재연결 신호 (목록 그대로), 재연결 뒤 보관분이 빈 구간을 메운다", () => {
    const sync = fold().seqSync()
    const first = sync.connect()
    first.loaded([e(1)])
    const second = sync.connect()
    second.push(e(4))
    assert.equal(second.failed(), true)
    assert.deepEqual(seqs(sync.log), [1])
    const third = sync.connect()
    third.push(e(5))
    third.loaded([e(1), e(2), e(3), e(4), e(5)])
    assert.deepEqual(seqs(sync.log), [1, 2, 3, 4, 5])
  })

  test("상한 = seqSync(limit) (기본 500)", () => {
    const sync = fold().seqSync(3)
    const c = sync.connect()
    c.loaded([e(1), e(2), e(3)])
    c.push(e(4))
    assert.deepEqual(seqs(sync.log), [2, 3, 4])
  })
})
