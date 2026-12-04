// sales.report 화면. 호스트가 iframe 에 띄우고 도구 결과를 보낸다 (ui/notifications/tool-result).
// 화면에서 부르는 도구 = 호스트가 서버에 보내는 tools/call: 모델의 호출과 같은 invoke (expose · scopes · authorize · 감사)
import { App } from "@modelcontextprotocol/ext-apps/app-with-deps"
import { installFeedback } from "@obov/mext/ui"

interface Report {
  region: string
  orders: { id: string; month: string; amount: number; refunded: number }[]
  refunds: { id: string; orderId: string; amount: number; status: string }[]
}

const app = new App({ name: "mext-sales-report", version: "1.0.0" }, {})
let region = "kr"

const $ = (id: string): HTMLElement => document.getElementById(id)!

function render(report: Report): void {
  region = report.region
  $("region").textContent = report.region.toUpperCase()
  const rows = report.orders.map((o) => {
    const tr = document.createElement("tr")
    for (const cell of [o.id, o.month, String(o.amount), String(o.refunded)]) {
      const td = document.createElement("td")
      td.textContent = cell
      tr.append(td)
    }
    const action = document.createElement("td")
    const button = document.createElement("button")
    button.type = "button"
    button.textContent = "Request refund"
    button.addEventListener("click", () => void requestRefund(o.id, o.amount - o.refunded))
    action.append(button)
    tr.append(action)
    return tr
  })
  $("orders").replaceChildren(...rows)
  $("refunds").replaceChildren(
    ...report.refunds.map((r) => {
      const li = document.createElement("li")
      li.className = r.status
      li.textContent = `${r.id} · ${r.orderId} · ${r.amount} · ${r.status}`
      return li
    }),
  )
}

function show(result: { isError?: boolean; structuredContent?: unknown }): void {
  if (result.isError) {
    const error = (result.structuredContent as { error?: { code: string; message: string } } | undefined)?.error
    $("status").textContent = error ? `${error.code}: ${error.message}` : "Error"
    return
  }
  render(result.structuredContent as Report)
}

/** 화면 전용 명령어 refunds.request. 승인은 사람이 web 표면 · CLI 에서 (refunds.approve) */
async function requestRefund(orderId: string, amount: number): Promise<void> {
  const result = await app.callServerTool({ name: "refunds.request", arguments: { orderId, amount, reason: "Requested from the sales view" } })
  if (result.isError) return show(result)
  const { id, next } = result.structuredContent as { id: string; next: string }
  $("status").textContent = `Refund ${id} is pending; ${next}`
  await refresh()
}

async function refresh(): Promise<void> {
  show(await app.callServerTool({ name: "sales.report", arguments: { region } }))
}

app.addEventListener("toolresult", (result) => show(result))
$("refresh").addEventListener("click", () => void refresh())
await app.connect()
// 연결 전에 난 오류 (mext 포착기의 큐) · 이후 예외 · 도구 오류를 feedback.view 로 (호스트 경유, CSP 선언 불필요)
installFeedback(app)
