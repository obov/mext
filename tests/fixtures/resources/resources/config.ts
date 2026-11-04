import { defineResource } from "@obov/mext"

export default defineResource({
  uri: "app://config",
  description: "App config as JSON",
  read: (_vars, ctx) => ({ greeting: (ctx.app as { greeting?: string }).greeting, principal: ctx.principal.id }),
})
