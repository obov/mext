import { createHash, randomUUID } from "node:crypto"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { EventStore, Lease, StoredDelivery, StoredEvent, StoredSubscription } from "@obov/mext"

/** Delivery id = (eventId, subscriptionId) 에서 결정 (계약 G3: 같은 쌍의 fan-out 재시도 = 같은 Delivery) */
function deliveryId(eventId: string, subscriptionId: string): string {
  return `dlv_${createHash("sha256").update(`${eventId}\n${subscriptionId}`).digest("hex").slice(0, 32)}`
}

/**
 * SQLite 참조 EventStore (공식 패키지 아님, 참조 구현. specs/mext.md §11.3 'Conformance' · tests/event-store.test.ts 가 eventStoreConformance 로 검사).
 * 계약 (G1 ~ G12) 이 실제 영속 구현에서 성립함을 보이는 용도. 같은 파일을 여는 인스턴스 = 같은 저장소 (재시작 · 다중 프로세스).
 * node:sqlite (Node 22.18+ · Bun) 하나로 두 실행기를 돈다. 상태를 바꾸는 메서드 = BEGIN IMMEDIATE 트랜잭션 (쓰기 잠금 선점)
 */
export function sqliteEventStore(path: string): EventStore & { close(): void } {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 10000;
    CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL, principal TEXT NOT NULL,
      delivery TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS subscriptions_name ON subscriptions (name, created_at);
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, payload TEXT, hash TEXT NOT NULL, at INTEGER NOT NULL, meta TEXT,
      stored_at INTEGER NOT NULL, fanned_out INTEGER NOT NULL DEFAULT 0, purged_at INTEGER);
    CREATE TABLE IF NOT EXISTS deliveries (
      id TEXT PRIMARY KEY, event_id TEXT NOT NULL, subscription_id TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL,
      next_at INTEGER NOT NULL, lease_until INTEGER, token TEXT, reason TEXT, last_error TEXT, updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS deliveries_ready ON deliveries (state, next_at);
    CREATE INDEX IF NOT EXISTS deliveries_sub ON deliveries (subscription_id, state);
    CREATE UNIQUE INDEX IF NOT EXISTS deliveries_token ON deliveries (token) WHERE token IS NOT NULL;
  `)

  const tx = <T>(fn: () => T): T => {
    db.exec("BEGIN IMMEDIATE")
    try {
      const out = fn()
      db.exec("COMMIT")
      return out
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  }
  const q = (sql: string) => db.prepare(sql)

  const toSub = (r: Record<string, any>): StoredSubscription => ({
    id: r.id,
    owner: r.owner,
    name: r.name,
    args: JSON.parse(r.args),
    principal: JSON.parse(r.principal),
    delivery: JSON.parse(r.delivery),
    createdAt: Number(r.created_at),
    expiresAt: Number(r.expires_at),
  })
  const toEvent = (r: Record<string, any>): StoredEvent => ({
    id: r.id,
    name: r.name,
    payload: JSON.parse(r.payload),
    hash: r.hash,
    at: Number(r.at),
    ...(r.meta !== null ? { meta: JSON.parse(r.meta) } : {}),
  })
  const toDelivery = (r: Record<string, any>): StoredDelivery => ({
    id: r.id,
    eventId: r.event_id,
    subscriptionId: r.subscription_id,
    state: r.state,
    attempts: Number(r.attempts),
    nextAt: Number(r.next_at),
    ...(r.lease_until !== null ? { leaseUntil: Number(r.lease_until) } : {}),
    ...(r.reason !== null ? { reason: r.reason } : {}),
    ...(r.last_error !== null ? { lastError: r.last_error } : {}),
    updatedAt: Number(r.updated_at),
  })

  return {
    durable: true,
    close: () => db.close(),
    async upsertSubscription(sub, now) {
      return tx(() => {
        const existing = q("SELECT created_at, expires_at FROM subscriptions WHERE id = ?").get(sub.id) as Record<string, any> | undefined
        const refreshed = existing !== undefined && Number(existing.expires_at) > now
        const createdAt = refreshed ? Number(existing.created_at) : now
        q(`INSERT INTO subscriptions (id, owner, name, args, principal, delivery, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET owner = excluded.owner, name = excluded.name, args = excluded.args, principal = excluded.principal,
             delivery = excluded.delivery, created_at = excluded.created_at, expires_at = excluded.expires_at`).run(
          sub.id,
          sub.owner,
          sub.name,
          JSON.stringify(sub.args),
          JSON.stringify(sub.principal ?? null),
          JSON.stringify(sub.delivery),
          createdAt,
          sub.expiresAt,
        )
        return { status: refreshed ? ("refreshed" as const) : ("created" as const), createdAt }
      })
    },
    async getSubscription(id) {
      const r = q("SELECT * FROM subscriptions WHERE id = ?").get(id) as Record<string, any> | undefined
      return r === undefined ? undefined : toSub(r)
    },
    async removeSubscription(id) {
      return Number(q("DELETE FROM subscriptions WHERE id = ?").run(id).changes) > 0
    },
    async countSubscriptions(owner, now) {
      return Number((q("SELECT COUNT(*) AS n FROM subscriptions WHERE owner = ? AND expires_at > ?").get(owner, now) as Record<string, any>).n)
    },
    async findSubscriptions(name, at) {
      return (q("SELECT * FROM subscriptions WHERE name = ? AND created_at <= ? AND expires_at > ?").all(name, at, at) as Record<string, any>[]).map(toSub)
    },
    async appendEvent(event, now) {
      return tx(() => {
        const existing = q("SELECT hash FROM events WHERE id = ?").get(event.id) as Record<string, any> | undefined
        if (existing !== undefined) return existing.hash === event.hash ? ("duplicate" as const) : ("conflict" as const)
        q("INSERT INTO events (id, name, payload, hash, at, meta, stored_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
          event.id,
          event.name,
          JSON.stringify(event.payload ?? null),
          event.hash,
          event.at,
          event.meta === undefined ? null : JSON.stringify(event.meta),
          now,
        )
        return "appended" as const
      })
    },
    async getEvent(id) {
      const r = q("SELECT * FROM events WHERE id = ? AND purged_at IS NULL").get(id) as Record<string, any> | undefined
      return r === undefined ? undefined : toEvent(r)
    },
    async fanout(eventId, subscriptionIds, now) {
      tx(() => {
        if (q("SELECT 1 FROM events WHERE id = ? AND purged_at IS NULL").get(eventId) === undefined) return
        const insert = q(
          "INSERT INTO deliveries (id, event_id, subscription_id, state, attempts, next_at, updated_at) VALUES (?, ?, ?, 'pending', 0, ?, ?) ON CONFLICT (id) DO NOTHING",
        )
        for (const subscriptionId of subscriptionIds) insert.run(deliveryId(eventId, subscriptionId), eventId, subscriptionId, now, now)
        q("UPDATE events SET fanned_out = 1 WHERE id = ?").run(eventId)
      })
    },
    async pendingFanouts(limit) {
      return (q("SELECT * FROM events WHERE fanned_out = 0 AND purged_at IS NULL ORDER BY at, id LIMIT ?").all(limit) as Record<string, any>[]).map(toEvent)
    },
    async claim(limit, now, leaseMs) {
      if (limit <= 0) return []
      return tx(() => {
        const rows = q(
          `SELECT id FROM deliveries WHERE (state = 'pending' AND next_at <= ?) OR (state = 'processing' AND lease_until <= ?)
           ORDER BY next_at, id LIMIT ?`,
        ).all(now, now, limit) as Record<string, any>[]
        const leases: Lease[] = []
        const update = q("UPDATE deliveries SET state = 'processing', attempts = attempts + 1, lease_until = ?, token = ?, updated_at = ? WHERE id = ?")
        for (const row of rows) {
          const token = randomUUID()
          update.run(now + leaseMs, token, now, row.id)
          leases.push({ delivery: toDelivery(q("SELECT * FROM deliveries WHERE id = ?").get(row.id) as Record<string, any>), token })
        }
        return leases
      })
    },
    async settle(token, outcome, now) {
      return tx(() => {
        const r = q("SELECT id FROM deliveries WHERE token = ? AND state = 'processing' AND lease_until > ?").get(token, now) as Record<string, any> | undefined
        if (r === undefined) return false
        const base = "state = ?, updated_at = ?, token = NULL, lease_until = NULL"
        switch (outcome.state) {
          case "delivered":
            q(`UPDATE deliveries SET ${base}, last_error = NULL WHERE id = ?`).run(outcome.state, now, r.id)
            break
          case "pending":
            q(`UPDATE deliveries SET ${base}, next_at = ?, last_error = COALESCE(?, last_error) WHERE id = ?`).run(outcome.state, now, outcome.nextAt, outcome.error ?? null, r.id)
            break
          case "failed":
            q(`UPDATE deliveries SET ${base}, reason = ?, last_error = COALESCE(?, last_error) WHERE id = ?`).run(outcome.state, now, outcome.reason, outcome.error ?? null, r.id)
            break
          case "cancelled":
            q(`UPDATE deliveries SET ${base}, reason = ? WHERE id = ?`).run(outcome.state, now, outcome.reason, r.id)
            break
        }
        return true
      })
    },
    async cancelPending(subscriptionId, reason, now) {
      tx(() => {
        q(
          `UPDATE deliveries SET state = 'cancelled', reason = ?, updated_at = ?, token = NULL, lease_until = NULL
           WHERE subscription_id = ? AND (state = 'pending' OR (state = 'processing' AND lease_until <= ?))`,
        ).run(reason, now, subscriptionId, now)
      })
    },
    async purge(now, policy) {
      tx(() => {
        q("DELETE FROM subscriptions WHERE expires_at <= ?").run(now)
        q("DELETE FROM deliveries WHERE state IN ('delivered', 'failed', 'cancelled') AND updated_at + ? <= ?").run(policy.retentionMs, now)
        q(
          `UPDATE events SET payload = NULL, meta = NULL, purged_at = ?
           WHERE purged_at IS NULL AND fanned_out = 1 AND stored_at + ? <= ?
             AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.event_id = events.id AND d.state IN ('pending', 'processing'))`,
        ).run(now, policy.retentionMs, now)
        q("DELETE FROM events WHERE purged_at IS NOT NULL AND purged_at + ? <= ?").run(policy.dedupWindowMs, now)
      })
    },
  }
}

/**
 * 첫 사용 때 여는 store. mext.config.ts 는 mext build · help · inspect 도 읽으므로, 이벤트를 쓰지 않는 실행이
 * DB 파일을 만들지 않게 한다 (메서드를 처음 부를 때 sqliteEventStore(path) 를 연다)
 */
export function lazySqliteEventStore(path: string): EventStore {
  let store: EventStore | undefined
  const open = (): EventStore => (store ??= sqliteEventStore(path))
  // 계약 메서드마다 위임하는 평범한 객체 (Proxy 가 아니다: await · Promise.resolve 가 then 을 찾아도 undefined, DB 를 열지 않는다).
  // Record 라서 EventStore 에 메서드가 늘면 여기서 컴파일 오류
  const delegate: Record<keyof Omit<EventStore, "durable">, true> = {
    upsertSubscription: true,
    getSubscription: true,
    removeSubscription: true,
    countSubscriptions: true,
    findSubscriptions: true,
    appendEvent: true,
    getEvent: true,
    fanout: true,
    pendingFanouts: true,
    claim: true,
    settle: true,
    cancelPending: true,
    purge: true,
  }
  const lazy: Record<string, unknown> = { durable: true }
  for (const name of Object.keys(delegate)) lazy[name] = (...args: unknown[]) => (open() as any)[name](...args)
  return lazy as unknown as EventStore
}
