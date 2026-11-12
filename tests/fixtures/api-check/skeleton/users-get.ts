import { z } from "zod"
import { defineVersion } from "@obov/mext"

// users.get: the v1 shape <-> v2. Written by mext api bump v2 from versions/_snapshot/v1.json.
// Breaking changes in v2:
//   GET /users/{id} → GET /people/{id}
//   input.verbose: optional → required
//   output.name: field removed
//   error USER_NOT_FOUND status 404 → 410
// Write up · down (or delete the parts that need no conversion), then run mext api check.

export default defineVersion({
  input: z.object({
    id: z.string(),
    verbose: z.boolean().optional(),
  }),
  up: (_input) => {
    throw new Error("TODO: users.get v1 input -> v2 input")
  },
  output: z.object({
    id: z.string(),
    name: z.string(),
    email: z.email(),
  }),
  down: (_output) => {
    throw new Error("TODO: users.get v2 output -> v1 output")
  },
  http: { path: "/users/{id}", errors: { USER_NOT_FOUND: 404 } },
})
