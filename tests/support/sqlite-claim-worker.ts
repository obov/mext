import { sqliteEventStore } from "./sqlite-event-store.ts"

// 다중 프로세스 claim 검사용 자식 프로세스: argv = db 경로 · now. 빈 결과까지 1개씩 claim, 받은 Delivery id 를 JSON 으로 출력
const [path, now] = process.argv.slice(2)
const store = sqliteEventStore(path!)
const ids: string[] = []
for (;;) {
  const leases = await store.claim(1, Number(now), 60_000)
  if (leases.length === 0) break
  ids.push(...leases.map((lease) => lease.delivery.id))
}
store.close()
process.stdout.write(JSON.stringify(ids))
