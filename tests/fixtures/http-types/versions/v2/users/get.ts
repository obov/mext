import { z } from "zod"
import { defineVersion } from "@obov/mext"

// v2 = id · name (v3 = userId · displayName)
export default defineVersion({
  input: z.object({ id: z.string() }),
  up: ({ id }) => ({ userId: id }),
  output: z.object({ id: z.string(), name: z.string(), email: z.string() }),
  down: (o) => ({ id: o.userId, name: o.displayName, email: o.email }),
  http: { path: "/users/{id}" },
})
