import { z } from "zod"
import { defineCommand } from "@obov/mext"

// scopes 는 vault/_policy.ts 에서 온다
export default defineCommand({
  description: "List vault items",
  input: z.object({}),
  readOnly: true,
  execute: () => ({ ok: "vault.list" }),
})
