import { defineResource } from "@obov/mext"

const ENVS = ["prod", "staging"]

export default defineResource({
  uri: "deploys://{env}/status",
  title: "Deploy status",
  description: "Current deploy state of an environment",
  // resourceSubscriptions 대상 (state 가 있을 때). 갱신 = 명령어 · route 의 ctx.resourceUpdated(uri)
  subscribe: true,
  list: () => ENVS.map((env) => ({ uri: `deploys://${env}/status`, name: env })),
  complete: { env: (value) => ENVS.filter((env) => env.startsWith(value)) },
  read({ env }, ctx) {
    return ctx.app.deploys.get(env)
  },
})
