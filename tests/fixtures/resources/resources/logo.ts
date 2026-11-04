import { defineResource } from "@obov/mext"

export default defineResource({
  uri: "app://logo",
  description: "Logo bytes",
  mimeType: "image/png",
  read: () => new Uint8Array([137, 80, 78, 71]),
})
