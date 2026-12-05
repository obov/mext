import { z } from "zod"
import { defineCommand } from "@obov/mext"

// authorize: mode = ok (통과) · deny (false) · throw (예외)
export default defineCommand({
  description: "Guarded write",
  input: z.object({ mode: z.enum(["ok", "deny", "throw"]) }),
  authorize: ({ mode }) => {
    if (mode === "throw") throw new Error("guard exploded")
    return mode === "ok"
  },
  execute: ({ mode }) => ({ ok: "posts.guard", mode }),
})
