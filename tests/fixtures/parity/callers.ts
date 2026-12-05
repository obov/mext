import { ANONYMOUS, type Principal } from "@obov/mext"

// 표면 간 정책 동등성 (tests/policy-parity.test.ts): 모든 표면이 같은 호출자 표를 쓴다.
// HTTP = Bearer <이름>, 로컬 (mext run · stdio) = 같은 Principal 을 직접 쓴다
export const CALLERS = {
  plain: { id: "u_plain", kind: "token", scopes: ["*"] },
  reader: { id: "u_reader", kind: "token", scopes: [] },
  anon: ANONYMOUS,
  web: { id: "u_web", kind: "token", scopes: ["*"], surface: "web", actor: { kind: "human", id: "u_web" } },
  agent: { id: "u_agent", kind: "token", scopes: ["*"], actor: { kind: "agent", id: "bot" } },
  // URL 승인 표면 (mext.md §4 URL 승인): approval.surfaces.kiosk = "url"
  kiosk: { id: "u_kiosk", kind: "token", scopes: ["*"], surface: "kiosk", actor: { kind: "human", id: "u_kiosk" } },
  kioskbot: { id: "u_kioskbot", kind: "token", scopes: ["*"], surface: "kiosk", actor: { kind: "agent", id: "bot" } },
} satisfies Record<string, Principal>

export type CallerName = keyof typeof CALLERS
