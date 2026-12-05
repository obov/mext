import { z } from "zod"
import { defineCommand } from "@obov/mext"

// expose: web 표면에서만 보인다
export default defineCommand({
  description: "Read a secret",
  input: z.object({}),
  readOnly: true,
  expose: { "*": false, web: true },
  execute: () => ({ ok: "secret.peek" }),
})
