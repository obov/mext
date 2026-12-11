// usage: node client.mjs <url> <toolArgsJson> [token]
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
const [url, args, token] = process.argv.slice(2)
const client = new Client({ name: "t", version: "1" })
await client.connect(new StreamableHTTPClientTransport(new URL(url), token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {}))
console.log("server:", JSON.stringify(client.getServerVersion()))
const tools = await client.listTools()
console.log("tools:", tools.tools.map((t) => t.name).join(","))
const res = await client.callTool({ name: "execute", arguments: JSON.parse(args) })
console.log("call:", JSON.stringify(res.structuredContent ?? res.content).slice(0, 400))
await client.close()
