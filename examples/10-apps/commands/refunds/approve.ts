import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Approve (and pay) or reject a pending refund request",
  input: z.object({
    id: z.string().describe("Refund request ID"),
    decision: z.enum(["approve", "reject"]).default("approve").describe("Decision"),
  }),
  positional: ["id"],
  examples: [{ id: "r-1" }],
  // 승인 = 사람 표면만 (specs/apps.md §8 도메인 상태 승인). MCP (모델 · 화면) 에서는 없는 명령어
  expose: { mcp: false, stdio: false },
  // 사람 행위자만 (CLI 의 로컬 주체 = human, mext.config.ts localPrincipal)
  authorize: (_input, ctx) => ctx.caller.actor?.kind === "human",
  requiresConfirmation: true,
  audit: {
    target: ({ id }) => ({ type: "refund", id }),
    summary: ({ id, decision }) => `${decision === "approve" ? "Approved" : "Rejected"} refund ${id}`,
  },
  // 실행 = 상태가 pending 일 때만 (저장소의 상태로 판정. 호출 메타데이터가 아니다)
  execute({ id, decision }, ctx) {
    const refund = ctx.app.shop.refunds.get(id)
    if (refund === undefined) throw new CommandError("REFUND_NOT_FOUND", `No refund request ${id}.`, { id })
    if (refund.status !== "pending") throw new CommandError("NOT_PENDING", `Refund ${id} is already ${refund.status}.`, { id, status: refund.status })
    refund.status = decision === "approve" ? "refunded" : "rejected"
    refund.decidedBy = ctx.caller.actor?.id ?? ctx.principal.id
    return { id, status: refund.status, decidedBy: refund.decidedBy }
  },
})
