// Node 에서 .mext/handler.js (createFetchHandler) 를 HTTP 로 띄운다. workerd 결과와 비교할 기준 (tests/workerd.test.ts).
// node fetch-handler-server.mjs <handler.js 절대 경로> → stdout 첫 줄 = 포트. 도입 프로젝트 설치본 (npm pack) 을 그대로 쓰도록
// 별도 프로세스 (NODE_OPTIONS --conditions=src 없이) 로 실행한다
import { createServer } from "node:http"
import { pathToFileURL } from "node:url"

const handler = (await import(pathToFileURL(process.argv[2]).href)).default

const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v)
  const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined
  const response = await handler.fetch(new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers, body }))
  res.writeHead(response.status, Object.fromEntries(response.headers))
  res.end(Buffer.from(await response.arrayBuffer()))
})
server.listen(0, "127.0.0.1", () => process.stdout.write(`${server.address().port}\n`))
process.on("SIGTERM", () => server.close(() => process.exit(0)))
