// 할 일 화면. 호스트가 iframe 에 띄우고 도구 결과를 보낸다 (ui/notifications/tool-result). HTML 에 데이터 없음 (specs/apps.md §4).
// 화면에서 부르는 도구 = 호스트가 서버에 보내는 tools/call: 모델의 호출과 같은 invoke (scopes · authorize · 승인 · 감사).
// 테마 · 색 변수 · 글꼴 · 표시 방식 = host context (ui/initialize · host-context-changed) 를 따른다
import "./zod-jitless.ts"
import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
  type McpUiStyles,
} from "@modelcontextprotocol/ext-apps/app-with-deps"

interface Todo {
  id: string
  text: string
  done: boolean
}

interface TodoList {
  items: Todo[]
  total: number
  done: number
  cleared?: number
  /** todos.import (file entrypoint): 호스트가 연 파일. 화면이 읽어서 줄마다 todos.add */
  import?: { name: string; resourceUri: string }
}

interface ToolResult {
  isError?: boolean
  structuredContent?: unknown
  resultType?: string
}

const app = new App({ name: "mext-todo", version: "1.0.0" }, { availableDisplayModes: ["inline", "fullscreen"] })

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T

function status(text: string, error = false): void {
  $("status").textContent = text
  $("status").classList.toggle("error", error)
}

/** 마지막으로 그린 목록. 거부된 호출 뒤 화면 상태 (체크박스) 를 되돌린다 */
let current: TodoList | undefined

function render(list: TodoList): void {
  current = list
  $("count").textContent = `${list.done}/${list.total}`
  $("items").replaceChildren(
    ...list.items.map((todo) => {
      const li = document.createElement("li")
      li.classList.toggle("done", todo.done)
      const label = document.createElement("label")
      const box = document.createElement("input")
      box.type = "checkbox"
      box.checked = todo.done
      box.addEventListener("change", () => void run("todos.toggle", { id: todo.id, done: box.checked }))
      const text = document.createElement("span")
      text.textContent = todo.text
      label.append(box, text)
      const remove = document.createElement("button")
      remove.type = "button"
      remove.className = "remove"
      remove.title = `Remove ${todo.id}`
      remove.textContent = "×"
      remove.addEventListener("click", () => void run("todos.remove", { id: todo.id }))
      li.append(label, remove)
      return li
    }),
  )
  ;($("clear") as HTMLButtonElement).disabled = list.done === 0
}

/** 결과 하나를 그린다. 오류 = code · message (권한 거부 · 승인 필요 등), 화면에 넘어온 MRTR 요청 = 표시만 */
function show(result: ToolResult): void {
  if (result.resultType === "input_required") return status("The host passed an approval request to the view (not handled here)", true)
  if (result.isError) {
    if (current) render(current)
    const error = (result.structuredContent as { error?: { code: string; message: string } } | undefined)?.error
    return status(error ? `${error.code}: ${error.message}` : "Error", true)
  }
  const list = result.structuredContent as TodoList
  render(list)
  status(list.cleared === undefined ? "" : `Cleared ${list.cleared}`)
  if (list.import) void importFile(list.import)
}

/** 한 줄 = 할 일 하나. 목록 기호 ("- [ ] " · "- " · "* ") 를 빼고 빈 줄 · 제목 (#) 은 건너뛴다 */
function linesOf(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^[-*]\s+(\[[ xX]\]\s+)?/, "").slice(0, 200))
    .filter((line) => line !== "" && !line.startsWith("#"))
}

/** file entrypoint: resourceUri (host-resource://) 읽기 = 호스트가 처리 (ChatGPT · mext inspector). 서버로 가지 않는다 */
async function importFile(file: { name: string; resourceUri: string }): Promise<void> {
  status(`Reading ${file.name}…`)
  try {
    const item = (await app.readServerResource({ uri: file.resourceUri })).contents[0]
    if (item === undefined || !("text" in item)) return status(`${file.name}: not a text file`, true)
    let added = 0
    for (const text of linesOf(item.text)) {
      const result = (await app.callServerTool({ name: "todos.add", arguments: { text } })) as ToolResult
      show(result)
      // 거부 · LIST_FULL = show 가 오류 표시, 거기서 멈춘다
      if (result.isError || result.resultType === "input_required") return
      added++
    }
    status(`Imported ${added} from ${file.name}`)
  } catch (error) {
    status(error instanceof Error ? error.message : String(error), true)
  }
}

async function run(name: string, args: Record<string, unknown>): Promise<void> {
  status("…")
  try {
    show(await app.callServerTool({ name, arguments: args }))
  } catch (error) {
    status(error instanceof Error ? error.message : String(error), true)
  }
}

/* ---------------------------------------------------------------- host context */

let applied: string[] = []

function applyContext(context: McpUiHostContext): void {
  if (context.theme) applyDocumentTheme(context.theme)
  if (context.styles) {
    // 다른 세트 (또는 변수 없음) 로 바뀌면 이전 변수를 지운다
    for (const key of applied) document.documentElement.style.removeProperty(key)
    const variables = (context.styles.variables ?? {}) as McpUiStyles
    applyHostStyleVariables(variables)
    applied = Object.keys(variables)
    if (context.styles.css?.fonts) applyHostFonts(context.styles.css.fonts)
  }
  if (context.displayMode) {
    document.documentElement.dataset.displayMode = context.displayMode
    $("fullscreen").textContent = context.displayMode === "fullscreen" ? "Exit fullscreen" : "Fullscreen"
  }
  if (context.availableDisplayModes) $("fullscreen").hidden = !context.availableDisplayModes.includes("fullscreen")
  const inset = context.safeAreaInsets
  if (inset) document.body.style.padding = `${12 + inset.top}px ${12 + inset.right}px ${12 + inset.bottom}px ${12 + inset.left}px`
}

app.addEventListener("toolresult", (result) => show(result as ToolResult))
app.addEventListener("hostcontextchanged", (context) => applyContext(context))

$("refresh").addEventListener("click", () => void run("todos.list", {}))
$("clear").addEventListener("click", () => void run("todos.clear-done", {}))
$("add").addEventListener("submit", (event) => {
  event.preventDefault()
  const input = $<HTMLInputElement>("text")
  const text = input.value.trim()
  if (text === "") return
  input.value = ""
  void run("todos.add", { text })
})
$("fullscreen").addEventListener("click", async () => {
  const mode = document.documentElement.dataset.displayMode === "fullscreen" ? "inline" : "fullscreen"
  try {
    const result = await app.requestDisplayMode({ mode })
    applyContext({ displayMode: result.mode })
  } catch (error) {
    status(error instanceof Error ? error.message : String(error), true)
  }
})

await app.connect()
const context = app.getHostContext()
if (context) applyContext(context)
