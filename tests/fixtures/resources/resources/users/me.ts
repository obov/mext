import { defineResource } from "@obov/mext"

export default defineResource({
  uri: "users://me/profile",
  description: "Current user profile (fixed URI wins over templates)",
  read: (_vars, ctx) => ({ me: ctx.principal.id }),
})
