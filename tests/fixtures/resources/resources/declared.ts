import { CommandError, defineResource } from "@obov/mext"

export default defineResource({
  uri: "app://declared",
  description: "Always throws a CommandError",
  read() {
    throw new CommandError("NOT_READY", "not ready yet", { retry: true })
  },
})
