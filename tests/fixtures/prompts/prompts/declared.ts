import { CommandError, definePrompt } from "@obov/mext"

export default definePrompt({
  description: "Always throws a CommandError",
  render() {
    throw new CommandError("NOT_READY", "not ready yet", { retry: true })
  },
})
