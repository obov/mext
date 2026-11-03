import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Create an order",
  input: z.object({ sku: z.string(), quantity: z.number().int().positive() }),
  destructive: true,
  requiresConfirmation: true,
  scopes: ["orders:write"],
  execute: ({ sku, quantity }) => ({ sku, quantity }),
})
