import { defineConfig } from "@obov/mext"
import { state } from "./state.ts"

// 이벤트 (spec §11.2) 테스트 (tests/events.test.ts): config.events.sink → 공유 state
export default defineConfig({
  events: { sink: (event) => void state.events.push(event) },
})
