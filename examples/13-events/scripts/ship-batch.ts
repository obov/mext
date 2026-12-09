import { readFileSync } from "node:fs"
import { createPublisher } from "@obov/mext"
import { lazySqliteEventStore } from "../sqlite-event-store.ts"
import { orderShipped, ordersDbPath } from "../events.ts"

/**
 * 요청 밖 발행 (specs/mext.md §11.3 '요청 밖 발행'): 명령 호출 없이 배치 (cron · 큐 소비자 · 웹훅 수신) 가 이벤트를 낸다.
 * 서버와 같은 SQLite 파일에 저장하면 서버 worker 가 구독마다 전달한다 (이 프로세스는 전달하지 않는다).
 *
 *   npm run ship                       # 예시 출고 3건
 *   npm run ship -- shipments.json     # [{ "orderId", "customer", "carrier", "trackingNo" }, …]
 *
 * id = 멱등 키 (ship:<주문>:<송장>): 같은 배치를 다시 돌려도 이벤트는 1건. payload 는 스키마 검사를 통과해야 저장된다
 */
const SAMPLE = [
  { orderId: "o-100", customer: "ada", carrier: "dhl", trackingNo: "DHL-100" },
  { orderId: "o-101", customer: "bob", carrier: "ups", trackingNo: "UPS-101" },
  { orderId: "o-102", customer: "ada", carrier: "ups", trackingNo: "UPS-102" },
]

const file = process.argv[2]
const shipments = file === undefined ? SAMPLE : (JSON.parse(readFileSync(file, "utf8")) as typeof SAMPLE)
const publish = createPublisher(lazySqliteEventStore(ordersDbPath(process.env)))

const results = []
for (const shipment of shipments) {
  const result = await publish(orderShipped, shipment, { source: "batch:ship", id: `ship:${shipment.orderId}:${shipment.trackingNo}` })
  results.push({ orderId: shipment.orderId, ...result })
}
process.stdout.write(`${JSON.stringify(results)}\n`)
