import { defineConfig, localPrincipal } from "@obov/mext"
import { state } from "./state.ts"

export default defineConfig({
  localPrincipal: () => state.principal ?? localPrincipal("tester"),
  audit: { sink: (event) => void state.events.push(event) },
})
