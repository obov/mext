import { z } from "zod"
import { defineCommand } from "@obov/mext"

// 별칭 list = orders/list.ts 와 DUPLICATE_ID
export default defineCommand({
  description: "Get an order",
  input: z.object({ id: z.string() }),
  readOnly: true,
  aliases: ["list"],
  execute: ({ id }) => ({ id }),
})
