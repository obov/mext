import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { REGIONS, salesReport } from "../../data.ts"

export default defineCommand({
  description: "Monthly sales of a region, with refund requests. Hosts with MCP Apps show it as an interactive view",
  input: z.object({ region: z.enum(REGIONS).default("kr").describe("Region") }),
  positional: ["region"],
  readOnly: true,
  examples: [{ region: "kr" }],
  // 화면 (MCP Apps): 도구 _meta.ui.resourceUri = ui://shop/sales.report. 모델 · 화면 모두 부른다 (visibility 기본)
  // 화면은 이 명령어 결과 (structuredContent) 를 받아 그린다. 화면 HTML 에 데이터는 없다 (specs/apps.md §4 내용 규칙)
  ui: "./_views/report.html",
  execute: ({ region }, ctx) => salesReport(ctx.app.shop, region),
})
