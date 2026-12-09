import { ANONYMOUS, defineConfig, localPrincipal, memoryState, unauthenticated, type Principal } from "@obov/mext"
import { DEMO_TOKENS } from "./demo-tokens.ts"
import { orderEvents, ordersDbPath } from "./events.ts"
import { lazySqliteEventStore } from "./sqlite-event-store.ts"

const PRINCIPALS: Record<string, Principal> = {
  // 고객: 명령 호출 (orders.pay) 과 이벤트 구독. 자기 주문의 이벤트만 받는다 (events.ts canReceive)
  [DEMO_TOKENS.ada]: { id: "ada", kind: "token", scopes: ["orders:write", "orders:events"] },
  [DEMO_TOKENS.bob]: { id: "bob", kind: "token", scopes: ["orders:write", "orders:events"] },
  // 운영: 다른 고객의 주문도 처리 · 모든 주문의 이벤트를 받는다 (orders:admin)
  [DEMO_TOKENS.ops]: { id: "ops", kind: "token", scopes: ["orders:write", "orders:events", "orders:admin"] },
  // scopes 없음: events/subscribe = Forbidden (구독권)
  [DEMO_TOKENS.viewer]: { id: "viewer", kind: "token", scopes: [] },
}

export default defineConfig({
  // 구독 · 갱신 검증 캐시 (settings 와 같은 저장소). 메모리 = 서버 재시작에 사라진다 (구독은 공유 store 에 남는다). 여러 인스턴스 = 공유 state
  state: memoryState(),

  mcp: { name: "orders" },

  // ChatGPT · Codex plugin 묶음 (mext build --target openai). mext test --target openai 도 이 메타데이터를 읽는다
  plugin: {
    name: "orders",
    version: "0.1.0",
    description: "Order events: subscribe to payments and shipments",
    author: { name: "mext examples" },
    license: "MIT",
    mcp: { url: process.env.ORDERS_MCP_URL ?? "http://127.0.0.1:3330/mcp" },
  },

  server: { allowedHosts: ["loopback"], allowedOrigins: ["loopback"] },

  auth({ authorization }) {
    if (authorization === undefined) return ANONYMOUS
    const principal = PRINCIPALS[authorization.replace(/^Bearer\s+/i, "")]
    if (principal === undefined) throw unauthenticated("invalid_token")
    return principal
  },

  // mext run (CLI 프로세스) = 이 PC 의 운영자. 다른 고객의 주문도 처리한다
  localPrincipal: () => ({ ...localPrincipal("ops"), scopes: ["orders:write", "orders:admin"] }),

  events: {
    // 공유 durable store: 서버 · CLI (mext run) · 배치 (npm run ship) 가 같은 SQLite 파일을 연다 (ORDERS_EVENTS_DB).
    // 어느 프로세스가 저장해도 서버의 전달 worker 가 가져가 전달한다. 처음 쓸 때 연다 (build · help 는 파일을 만들지 않는다)
    store: lazySqliteEventStore(ordersDbPath(process.env)),
    mcp: orderEvents(process.env),
  },
})
