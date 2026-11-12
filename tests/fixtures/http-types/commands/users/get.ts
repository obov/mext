import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Get a user",
  input: z.object({ userId: z.string() }),
  output: z.object({ userId: z.string(), displayName: z.string(), email: z.email() }),
  readOnly: true,
  http: { method: "GET", path: "/users/{userId}" },
  execute: ({ userId }) => ({ userId, displayName: "User " + userId, email: userId + "@example.com" }),
})
