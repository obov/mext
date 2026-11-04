import { definePrompt } from "@obov/mext"

export default definePrompt({
  description: "Greeting conversation",
  render: (_args, ctx) => [
    { role: "user", content: { type: "text", text: `hello from ${ctx.principal.id}` } },
    { role: "assistant", content: { type: "text", text: "hi" } },
  ],
})
