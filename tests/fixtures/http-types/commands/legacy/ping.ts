import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Ping (v2 only)",
  input: z.object({}),
  readOnly: true,
  http: { until: "v2" },
  execute: () => "pong" as const,
})
