import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { PassThrough } from "node:stream"
import { z } from "zod"
import {
  Client,
  ReadBuffer,
  serializeMessage,
  StreamableHTTPClientTransport,
  UrlElicitationRequiredError,
  type CallToolResult,
  type ElicitResult,
  type JSONRPCMessage,
  type Transport,
} from "@modelcontextprotocol/client"
import {
  createRegistry,
  createResourceSet,
  defineCommand,
  defineResource,
  memoryState,
  serveMcpStdio,
  startMcpHttpServer,
  withResources,
  type ApprovalConfig,
  type Command,
  type MextState,
  type Principal,
  type ToolExposure,
} from "@obov/mext"
import { createApprovals } from "../packages/mext/src/approval.ts"

// 클라이언트 호환성 (공식 MCP TypeScript SDK 클라이언트, @modelcontextprotocol/client):
// 실제 앱이 쓰는 고수준 API (listTools · callTool · elicitation/create 핸들러 · listen) 로 mext 서버에 붙어
// 서버 응답을 SDK 가 받아 사용자 (핸들러) 에게 넘기고 결과를 돌려주는지 끝까지 확인한다.
// 서버 응답 모양 자체는 mcp-*.test.ts · approval*.test.ts · policy-parity.test.ts 가 맡는다.

const ran: string[] = []

const SERVER_ICON = [{ src: "https://example.com/server.png", mimeType: "image/png", sizes: ["48x48"] }]
const TOOL_ICON = [{ src: "https://example.com/post.svg", mimeType: "image/svg+xml", sizes: ["any"] }]

const commands: Record<string, Command<any, any>> = {
  "posts.get": defineCommand({
    description: "Get a post",
    title: "Get post",
    icons: TOOL_ICON,
    input: z.object({ id: z.string() }),
    output: z.object({ id: z.string(), title: z.string() }),
    readOnly: true,
    execute: ({ id }) => ({ id, title: `Post ${id}` }),
  }),
  "posts.publish": defineCommand({
    description: "Publish a post",
    input: z.object({ id: z.string() }),
    needsApproval: true,
    execute: ({ id }) => {
      ran.push(`publish:${id}`)
      return { published: id }
    },
  }),
  "posts.rename": defineCommand({
    description: "Rename a post (asks for the new title)",
    input: z.object({ id: z.string() }),
    execute: async ({ id }, ctx) => {
      const { title } = await ctx.ask({ kind: "input", message: "New title?", schema: z.object({ title: z.string() }) })
      return { id, title }
    },
  }),
  "reports.export": defineCommand({
    description: "Export a report",
    input: z.object({ format: z.enum(["csv", "json"]) }),
    output: z.object({ format: z.string(), rows: z.number() }),
    readOnly: true,
    tool: "standalone",
    execute: ({ format }) => ({ format, rows: 3 }),
  }),
  touch: defineCommand({
    description: "Mark a resource as updated",
    input: z.object({ uri: z.string() }),
    readOnly: true,
    async execute({ uri }, ctx) {
      await ctx.resourceUpdated(uri)
      return { ok: true }
    },
  }),
}
const resources = createResourceSet([{ resource: defineResource({ uri: "docs://readme", description: "Readme", subscribe: true, read: () => "x" }) }])
const registry = withResources(createRegistry({ commands: Object.entries(commands).map(([id, command]) => ({ id, command })) }), resources)

const human: Principal = { id: "user_1", kind: "token", scopes: ["*"], actor: { kind: "human", id: "user_1" } }

type Era = "modern" | "legacy"
type Wire = "http" | "stdio"
const ERAS: Era[] = ["modern", "legacy"]
const WIRES: Wire[] = ["http", "stdio"]

type Elicit = (params: Record<string, any>) => ElicitResult | Promise<ElicitResult>

interface Options {
  tools?: ToolExposure
  approval?: ApprovalConfig
  state?: MextState
  /** 클라이언트 elicitation capability. 기본 form 만 */
  elicitation?: { form?: Record<string, never>; url?: Record<string, never> }
  elicit?: Elicit
}

/** stdio 서버 (프로세스 내) 와 SDK Client 사이의 줄 단위 JSON-RPC Transport (SDK ReadBuffer · serializeMessage) */
class PipeTransport implements Transport {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void
  private readonly buffer = new ReadBuffer()
  private readonly toServer: PassThrough
  private readonly fromServer: PassThrough

  constructor(toServer: PassThrough, fromServer: PassThrough) {
    this.toServer = toServer
    this.fromServer = fromServer
  }

  async start(): Promise<void> {
    this.fromServer.on("data", (chunk: Buffer) => {
      this.buffer.append(chunk)
      for (let message = this.buffer.readMessage(); message; message = this.buffer.readMessage()) this.onmessage?.(message)
    })
  }

  async send(message: JSONRPCMessage): Promise<void> {
    this.toServer.write(serializeMessage(message))
  }

  async close(): Promise<void> {
    this.toServer.end()
    this.onclose?.()
  }
}

/** mext 서버 (wire) + SDK Client (era) 를 열고 run 뒤 닫는다 */
async function withClient(wire: Wire, era: Era, options: Options, run: (client: Client) => Promise<void>): Promise<void> {
  const client = new Client(
    { name: "compat", version: "1.0.0" },
    {
      capabilities: { elicitation: options.elicitation ?? { form: {} } },
      versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" },
    },
  )
  client.setRequestHandler("elicitation/create", async (request) => {
    if (!options.elicit) throw new Error(`unexpected elicitation ${JSON.stringify(request.params)}`)
    return options.elicit(request.params)
  })
  const common = {
    registry,
    tools: options.tools ?? "execute",
    name: "compat",
    icons: SERVER_ICON,
    ...(options.approval ? { approval: options.approval } : {}),
    ...(options.state ? { state: options.state } : {}),
  }
  if (wire === "http") {
    const server = await startMcpHttpServer({ ...common, auth: () => human, server: { port: 0 } })
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { Authorization: "Bearer t" } } }))
      await run(client)
    } finally {
      await client.close()
      await server.close()
    }
    return
  }
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const server = serveMcpStdio({ ...common, principal: human, stdin, stdout })
  try {
    await client.connect(new PipeTransport(stdin, stdout))
    await run(client)
  } finally {
    await client.close()
    await server.close()
  }
}

/** 노출 방식별 명령어 호출 (dispatcher = { command, args }) */
function callCommand(client: Client, tools: ToolExposure, command: string, args: Record<string, unknown>, readOnly = false): Promise<CallToolResult> {
  if (tools === "command") return client.callTool({ name: command, arguments: args })
  const name = tools === "split" ? (readOnly ? "query" : "mutate") : "execute"
  return client.callTool({ name, arguments: { command, args } })
}

function errorOf(result: CallToolResult): { code: string } & Record<string, any> {
  assert.equal(result.isError, true, JSON.stringify(result))
  return (result.structuredContent as { error: { code: string } & Record<string, any> }).error
}

function eraName(client: Client): string {
  return client.getProtocolEra() ?? "?"
}

for (const wire of WIRES) {
  for (const era of ERAS) {
    describe(`SDK 클라이언트 · ${wire} · ${era}`, () => {
      test("연결: 협상 era · serverInfo (이름 · icons)", async () => {
        await withClient(wire, era, {}, async (client) => {
          assert.equal(eraName(client), era === "modern" ? "modern" : "legacy")
          const info = client.getServerVersion()
          assert.equal(info?.name, "compat")
          assert.deepEqual(info?.icons, SERVER_ICON)
        })
      })

      test("노출 방식 (command · execute · split) + 별도 도구: listTools · callTool · outputSchema 검증 통과", async () => {
        const expected: Record<ToolExposure, string[]> = {
          command: ["posts.get", "posts.publish", "posts.rename", "reports.export", "touch"],
          execute: ["execute", "reports.export"],
          split: ["mutate", "query", "reports.export"],
        }
        for (const tools of ["command", "execute", "split"] as ToolExposure[]) {
          await withClient(wire, era, { tools }, async (client) => {
            const listed = (await client.listTools()).tools
            assert.deepEqual(listed.map((t) => t.name).sort(), expected[tools], tools)

            // 별도 도구: 명령어별 inputSchema · outputSchema, SDK 가 structuredContent 를 outputSchema 로 검증한 뒤 반환
            const report = listed.find((t) => t.name === "reports.export")!
            assert.ok(report.outputSchema, "standalone tool has outputSchema")
            const exported = await client.callTool({ name: "reports.export", arguments: { format: "csv" } })
            assert.deepEqual(exported.structuredContent, { format: "csv", rows: 3 })

            // 명령어 호출 (노출 방식별 경로)
            const got = await callCommand(client, tools, "posts.get", { id: "p1" }, true)
            assert.notEqual(got.isError, true, JSON.stringify(got))
            assert.deepEqual(got.structuredContent, { id: "p1", title: "Post p1" })

            if (tools === "command") {
              const tool = listed.find((t) => t.name === "posts.get")!
              assert.equal(tool.title, "Get post")
              assert.deepEqual(tool.icons, TOOL_ICON)
              assert.ok(tool.outputSchema)
            } else {
              // 별도 도구는 dispatcher 경로에서 빠진다: UNKNOWN_COMMAND + details.tool
              const viaDispatcher = await callCommand(client, tools, "reports.export", { format: "csv" }, true)
              const error = errorOf(viaDispatcher)
              assert.equal(error.code, "UNKNOWN_COMMAND")
              assert.equal(error.details?.tool ?? error.tool, "reports.export", JSON.stringify(error))
            }
          })
        }
      })

      test("ask 승인 (form elicitation): accept = 실행 · decline · cancel = INPUT_DECLINED (2025 = INPUT_UNAVAILABLE, 묻지 않음)", async () => {
        for (const action of ["accept", "decline", "cancel"] as const) {
          ran.length = 0
          let asked = 0
          const elicit: Elicit = (params) => {
            asked++
            assert.equal(params.mode ?? "form", "form")
            assert.equal(params.requestedSchema.type, "object")
            assert.ok(params.requestedSchema.properties.confirm, JSON.stringify(params.requestedSchema))
            return action === "accept" ? { action, content: { confirm: true } } : { action }
          }
          await withClient(wire, era, { elicit }, async (client) => {
            const result = await client.callTool({ name: "execute", arguments: { command: "posts.publish", args: { id: "p1" } } })
            if (era === "legacy") {
              assert.equal(errorOf(result).code, "INPUT_UNAVAILABLE")
              assert.equal(asked, 0)
              assert.deepEqual(ran, [])
              return
            }
            assert.equal(asked, 1)
            if (action === "accept") {
              assert.notEqual(result.isError, true, JSON.stringify(result))
              assert.deepEqual(result.structuredContent, { published: "p1" })
              assert.deepEqual(ran, ["publish:p1"])
            } else {
              assert.equal(errorOf(result).code, "INPUT_DECLINED")
              assert.deepEqual(ran, [])
            }
          })
          if (era === "legacy") break
        }
      })

      test("ctx.ask 입력 요청 (form): SDK 핸들러의 content 가 핸들러로 돌아간다", async () => {
        const elicit: Elicit = (params) => {
          assert.equal(params.message, "New title?")
          assert.ok(params.requestedSchema.properties.title)
          return { action: "accept", content: { title: "Hello" } }
        }
        await withClient(wire, era, { elicit }, async (client) => {
          const result = await client.callTool({ name: "execute", arguments: { command: "posts.rename", args: { id: "p1" } } })
          if (era === "legacy") assert.equal(errorOf(result).code, "INPUT_UNAVAILABLE")
          else assert.deepEqual(result.structuredContent, { id: "p1", title: "Hello" })
        })
      })

      describe("URL 승인 (approval.surfaces mcp · stdio = url)", () => {
        const PAGE = "https://app.example/approve/"
        const approval: ApprovalConfig = { surfaces: { mcp: "url", stdio: "url" }, url: { page: (id) => `${PAGE}${id}` } }
        const grant = (state: MextState, url: string) =>
          createApprovals(approval, state)!.grant(url.slice(PAGE.length), { principalId: human.id })

        if (era === "modern") {
          test("elicitation.url 선언: url 모드 elicitation 수신 → 승인 페이지 grant → accept = 실행", async () => {
            ran.length = 0
            const state = memoryState()
            const urls: string[] = []
            const elicit: Elicit = async (params) => {
              assert.equal(params.mode, "url")
              // 2026-07-28 = elicitationId 없음 (SDK 의 2026 스키마가 제거한 필드. mext 가 보내도 SDK 가 버린다)
              assert.equal(params.elicitationId, undefined)
              urls.push(params.url)
              const result = await grant(state, params.url)
              assert.equal(result.ok, true, JSON.stringify(result))
              return { action: "accept" }
            }
            await withClient(wire, era, { approval, state, elicitation: { form: {}, url: {} }, elicit }, async (client) => {
              const result = await client.callTool({ name: "execute", arguments: { command: "posts.publish", args: { id: "p1" } } })
              assert.notEqual(result.isError, true, JSON.stringify(result))
              assert.deepEqual(ran, ["publish:p1"])
              assert.equal(urls.length, 1)
              assert.ok(urls[0]!.startsWith(PAGE))
            })
          })

          test("elicitation.url 선언: decline = INPUT_DECLINED, 실행 없음", async () => {
            ran.length = 0
            await withClient(wire, era, { approval, state: memoryState(), elicitation: { form: {}, url: {} }, elicit: () => ({ action: "decline" }) }, async (client) => {
              const result = await client.callTool({ name: "execute", arguments: { command: "posts.publish", args: { id: "p1" } } })
              assert.equal(errorOf(result).code, "INPUT_DECLINED")
              assert.deepEqual(ran, [])
            })
          })

          test("elicitation.url 미선언: INPUT_UNAVAILABLE + details.url (도구 오류 결과) → grant 후 재호출 = 실행", async () => {
            ran.length = 0
            const state = memoryState()
            await withClient(wire, era, { approval, state }, async (client) => {
              const call = () => client.callTool({ name: "execute", arguments: { command: "posts.publish", args: { id: "p1" } } })
              const error = errorOf(await call())
              assert.equal(error.code, "INPUT_UNAVAILABLE")
              const url = error.details?.url ?? error.url
              assert.ok(typeof url === "string" && url.startsWith(PAGE), JSON.stringify(error))
              assert.equal((await grant(state, url)).ok, true)
              const result = await call()
              assert.notEqual(result.isError, true, JSON.stringify(result))
              assert.deepEqual(ran, ["publish:p1"])
            })
          })
        } else {
          test("2025 요청: -32042 → SDK UrlElicitationRequiredError (elicitations[0].url) → grant 후 재호출 = 실행", async () => {
            ran.length = 0
            const state = memoryState()
            await withClient(wire, era, { approval, state, elicitation: { form: {}, url: {} } }, async (client) => {
              const call = () => client.callTool({ name: "execute", arguments: { command: "posts.publish", args: { id: "p1" } } })
              let caught: unknown
              try {
                await call()
              } catch (error) {
                caught = error
              }
              assert.ok(caught instanceof UrlElicitationRequiredError, String(caught))
              const [elicitation] = caught.elicitations
              assert.equal(elicitation?.mode, "url")
              assert.ok(elicitation!.url.startsWith(PAGE))
              assert.ok(elicitation!.elicitationId)
              assert.deepEqual(ran, [])
              assert.equal((await grant(state, elicitation!.url)).ok, true)
              const result = await call()
              assert.notEqual(result.isError, true, JSON.stringify(result))
              assert.deepEqual(ran, ["publish:p1"])
            })
          })
        }
      })

      if (era === "modern") {
        test("subscriptions/listen: listen() ack · ctx.resourceUpdated → notifications/resources/updated 핸들러", async () => {
          await withClient(wire, era, { state: memoryState() }, async (client) => {
            const updated: string[] = []
            let notify: () => void = () => {}
            const arrived = new Promise<void>((resolve) => (notify = resolve))
            client.setNotificationHandler("notifications/resources/updated", (notification) => {
              updated.push(notification.params.uri)
              notify()
            })
            const subscription = await client.listen({ resourceSubscriptions: ["docs://readme"] })
            assert.deepEqual(subscription.honoredFilter.resourceSubscriptions, ["docs://readme"])
            const touched = await client.callTool({ name: "execute", arguments: { command: "touch", args: { uri: "docs://readme" } } })
            assert.notEqual(touched.isError, true, JSON.stringify(touched))
            await Promise.race([arrived, new Promise((_, reject) => setTimeout(() => reject(new Error("no resources/updated")), 3_000))])
            assert.deepEqual(updated, ["docs://readme"])
            await subscription.close()
          })
        })
      }
    })
  }
}
