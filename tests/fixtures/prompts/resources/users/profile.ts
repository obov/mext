import { defineResource } from "@obov/mext"

export default defineResource({
  uri: "users://{id}/profile",
  description: "User profile as JSON",
  scopes: ["users:read"],
  complete: { id: (value, ctx) => [`${value}1`, `${value}2`, `ctx:${Object.keys(ctx.arguments).join(",")}`] },
  read: ({ id }) => ({ id }),
})
