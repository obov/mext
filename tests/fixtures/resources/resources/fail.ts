import { defineResource } from "@obov/mext"

export default defineResource({
  uri: "app://fail",
  description: "Always throws (handler bug)",
  read() {
    throw new Error("boom")
  },
})
