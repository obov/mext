import { defineResource } from "@obov/mext"

export default defineResource({
  uri: "notes://{rest}b",
  mimeType: "text/plain",
  description: "Notes ending with b",
  read: ({ rest }) => `second:${rest}`,
})
