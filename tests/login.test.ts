import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createServer, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import {
  browserDecision,
  credentialStore,
  loadRegistry,
  loginCommand,
  runCli,
  startMcpHttpServer,
  systemBrowserOpener,
  unauthenticated,
  type AuthCommandOptions,
  type CliIo,
  type McpHttpOptions,
  type McpHttpServer,
  type Principal,
  type Registry,
} from "@obov/mext"

/**
 * login 보강 · logout (spec §5 login 브라우저 판정 · headless, logout, <BIN>_NO_KEYRING).
 * 실제 키체인 · 홈 디렉터리는 쓰지 않는다 (MEXT_CREDENTIALS_FILE · XDG_CONFIG_HOME + MEXT_NO_KEYRING).
 */

const basicDir = join(import.meta.dirname, "fixtures/cli/basic")

interface Run {
  code: number
  stdout: string
  stderr: string
}

type MextIo = Partial<CliIo> & { input?: string; onStderr?: (chunk: string) => void }

function ioFor(io: MextIo, out: { stdout: string; stderr: string }): Partial<CliIo> {
  const { input, onStderr, ...rest } = io
  return {
    cwd: basicDir,
    isTTY: false,
    env: {},
    stdin: Readable.from(input === undefined ? [] : [input]),
    stdout: { write: (s: string) => (out.stdout += s) },
    stderr: {
      write: (s: string) => {
        out.stderr += s
        onStderr?.(s)
      },
    },
    ...rest,
  }
}

async function mext(argv: string[], io: MextIo = {}): Promise<Run> {
  const out = { stdout: "", stderr: "" }
  const code = await runCli(argv, ioFor(io, out))
  return { code, ...out }
}

/** loginCommand 직접 (브라우저 opener · platform · sleep 주입) */
async function login(options: Partial<AuthCommandOptions>, argv: string[], io: MextIo = {}): Promise<Run> {
  const out = { stdout: "", stderr: "" }
  const resolved = ioFor(io, out) as CliIo
  // 기본 opener = no-op. 주입 없는 테스트가 실제 브라우저를 열지 않게 한다
  const code = await loginCommand({ bin: "mext", platform: "darwin", openBrowser: () => {}, ...options })(argv, {
    ...resolved,
    env: resolved.env ?? {},
  })
  return { code, ...out }
}

const json = (s: string): unknown => JSON.parse(s)

function tokenAuth(tokens: Map<string, Principal>): McpHttpOptions["auth"] {
  return ({ authorization }) => {
    if (authorization === undefined) throw unauthenticated("missing_token")
    const principal = tokens.get(authorization.replace(/^Bearer\s+/i, ""))
    if (!principal) throw unauthenticated("invalid_token")
    return principal
  }
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections()
  return new Promise((resolve) => server.close(() => resolve()))
}

// ---------------------------------------------------------------- 테스트 인가 서버

type PollStep = "authorization_pending" | "slow_down" | "access_denied" | "expired_token" | "approve"

interface AuthServer {
  issuer: string
  requests: { path: string; params: Record<string, string> }[]
  /** device token polling 응답 순서 (끝나면 approve) */
  poll: PollStep[]
  /** revocation 응답 status (기본 200) */
  revocationStatus: number
  close(): Promise<void>
}

/**
 * RFC 8414 메타데이터 · 동적 등록 · authorize 자동 승인 (iss) · token (PKCE · resource · refresh · device_code) ·
 * device_authorization_endpoint (RFC 8628, 선택) · revocation_endpoint (RFC 7009, 선택)
 */
async function startAuthServer(
  tokens: Map<string, Principal>,
  features: { device?: boolean; revocation?: boolean } = {},
): Promise<AuthServer> {
  const requests: AuthServer["requests"] = []
  const clients = new Map<string, string[]>()
  const codes = new Map<string, { clientId: string; redirectUri: string; challenge: string; resource: string }>()
  const devices = new Map<string, { clientId: string; resource: string; scope: string }>()
  const refreshTokens = new Map<string, string>()
  let n = 0
  let issuer = ""
  const principal: Principal = { id: "user_oauth", kind: "token", scopes: ["*"] }
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body))
  }
  const issue = (clientId: string, scope?: string) => {
    const access = `at_${++n}`
    const refresh = `rt_${n}`
    tokens.set(access, principal)
    refreshTokens.set(refresh, clientId)
    return { access_token: access, token_type: "Bearer", expires_in: 3600, refresh_token: refresh, ...(scope ? { scope } : {}) }
  }
  const state: AuthServer = { issuer: "", requests, poll: [], revocationStatus: 200, close: async () => {} }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", issuer)
    let body = ""
    for await (const chunk of req) body += chunk
    const params = Object.fromEntries(
      req.method === "POST" && req.headers["content-type"]?.includes("x-www-form-urlencoded")
        ? new URLSearchParams(body)
        : url.searchParams,
    )
    requests.push({ path: url.pathname, params })
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return send(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        ...(features.device ? { device_authorization_endpoint: `${issuer}/device` } : {}),
        ...(features.revocation ? { revocation_endpoint: `${issuer}/revoke` } : {}),
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        authorization_response_iss_parameter_supported: true,
      })
    }
    if (url.pathname === "/register" && req.method === "POST") {
      const meta = JSON.parse(body) as { redirect_uris?: string[] }
      const clientId = `client_${++n}`
      clients.set(clientId, meta.redirect_uris ?? [])
      return send(res, 201, { ...meta, client_id: clientId })
    }
    if (url.pathname === "/authorize") {
      const p = url.searchParams
      const redirect = p.get("redirect_uri") ?? ""
      if (!clients.get(p.get("client_id") ?? "")?.includes(redirect)) return send(res, 400, { error: "invalid_request" })
      const code = `code_${++n}`
      codes.set(code, {
        clientId: p.get("client_id")!,
        redirectUri: redirect,
        challenge: p.get("code_challenge") ?? "",
        resource: p.get("resource") ?? "",
      })
      const target = new URL(redirect)
      target.searchParams.set("code", code)
      target.searchParams.set("state", p.get("state") ?? "")
      target.searchParams.set("iss", issuer)
      res.writeHead(302, { Location: target.href }).end()
      return
    }
    if (url.pathname === "/device" && req.method === "POST" && features.device) {
      if (!clients.has(params.client_id ?? "")) return send(res, 400, { error: "invalid_client" })
      const deviceCode = `dc_${++n}`
      devices.set(deviceCode, { clientId: params.client_id!, resource: params.resource ?? "", scope: params.scope ?? "" })
      return send(res, 200, {
        device_code: deviceCode,
        user_code: "WDJB-MJHT",
        verification_uri: `${issuer}/activate`,
        verification_uri_complete: `${issuer}/activate?user_code=WDJB-MJHT`,
        expires_in: 900,
        interval: 1,
      })
    }
    if (url.pathname === "/revoke" && req.method === "POST" && features.revocation) {
      if (state.revocationStatus !== 200) return send(res, state.revocationStatus, { error: "server_error" })
      tokens.delete(params.token ?? "")
      refreshTokens.delete(params.token ?? "")
      res.writeHead(200).end()
      return
    }
    if (url.pathname === "/token" && req.method === "POST") {
      if (params.grant_type === "authorization_code") {
        const c = codes.get(params.code ?? "")
        codes.delete(params.code ?? "")
        const challenge = createHash("sha256").update(params.code_verifier ?? "").digest("base64url")
        if (!c || c.clientId !== params.client_id || c.redirectUri !== params.redirect_uri || c.challenge !== challenge) {
          return send(res, 400, { error: "invalid_grant" })
        }
        return send(res, 200, issue(c.clientId))
      }
      if (params.grant_type === "urn:ietf:params:oauth:grant-type:device_code") {
        const d = devices.get(params.device_code ?? "")
        if (!d || d.clientId !== params.client_id) return send(res, 400, { error: "invalid_grant" })
        const step = state.poll.shift() ?? "approve"
        if (step !== "approve") return send(res, 400, { error: step })
        devices.delete(params.device_code!)
        return send(res, 200, issue(d.clientId, d.scope))
      }
      if (params.grant_type === "refresh_token") {
        const clientId = refreshTokens.get(params.refresh_token ?? "")
        if (clientId === undefined || clientId !== params.client_id) return send(res, 400, { error: "invalid_grant" })
        return send(res, 200, issue(clientId))
      }
      return send(res, 400, { error: "unsupported_grant_type" })
    }
    send(res, 404, { error: "not_found" })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  state.issuer = issuer
  state.close = () => closeServer(server)
  return state
}

/** stderr 의 authorize URL 을 브라우저 대신 따라간다 (자동 승인 → loopback callback) */
const follow = (seen: { status?: number }) => (chunk: string) => {
  const m = /https?:\/\/127\.0\.0\.1:\d+\/authorize\?\S+/.exec(chunk)
  if (m) void fetch(m[0]).then((res) => (seen.status = res.status))
}

const authorizeUrlIn = (text: string): string | undefined => /https?:\/\/127\.0\.0\.1:\d+\/authorize\?\S+/.exec(text)?.[0]

interface Env {
  as: AuthServer
  mcp: McpHttpServer
  tokens: Map<string, Principal>
}

async function startEnv(registry: Registry, features: { device?: boolean; revocation?: boolean }): Promise<Env> {
  const tokens = new Map<string, Principal>([["admin", { id: "user_admin", kind: "token", scopes: ["*"] }]])
  const as = await startAuthServer(tokens, features)
  const mcp = await startMcpHttpServer({
    registry,
    auth: tokenAuth(tokens),
    oauth: { authorizationServers: [as.issuer] },
    server: { port: 0 },
  })
  return { as, mcp, tokens }
}

async function stopEnv(env: Env): Promise<void> {
  await env.mcp.close()
  await env.as.close()
}

let registry: Registry
let dir: string
let fileN = 0
const credFile = () => join(dir, `credentials-${++fileN}.json`)

before(async () => {
  registry = await loadRegistry(join(basicDir, "commands"))
  dir = await mkdtemp(join(tmpdir(), "mext-login-test-"))
})
after(async () => {
  await rm(dir, { recursive: true, force: true })
})

// ---------------------------------------------------------------- 브라우저 판정

describe("브라우저 판정", () => {
  test("SSH · Linux display 없음 = 열지 않음, 그 외 = 열기", () => {
    assert.deepEqual(browserDecision({ SSH_CONNECTION: "10.0.0.1 5000 10.0.0.2 22" }, "darwin"), { open: false, reason: "ssh" })
    assert.deepEqual(browserDecision({ SSH_CLIENT: "10.0.0.1 5000 22" }, "darwin"), { open: false, reason: "ssh" })
    assert.deepEqual(browserDecision({ SSH_TTY: "/dev/ttys001", DISPLAY: ":0" }, "linux"), { open: false, reason: "ssh" })
    assert.deepEqual(browserDecision({}, "linux"), { open: false, reason: "no-display" })
    assert.deepEqual(browserDecision({ DISPLAY: ":0" }, "linux"), { open: true })
    assert.deepEqual(browserDecision({ WAYLAND_DISPLAY: "wayland-0" }, "linux"), { open: true })
    assert.deepEqual(browserDecision({}, "darwin"), { open: true })
    assert.deepEqual(browserDecision({}, "win32"), { open: true })
  })

  test("BROWSER 환경변수 = 여는 명령 (%s 치환)", async () => {
    const out = join(dir, "browser-out.txt")
    const script = join(dir, "browser.mjs")
    await writeFile(script, `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(out)}, process.argv[2])\n`)
    systemBrowserOpener({ BROWSER: `${process.execPath} ${script} %s` }, "linux")("http://example.test/authorize?a=1")
    let text: string | undefined
    for (let i = 0; i < 100 && text === undefined; i++) {
      text = await readFile(out, "utf8").catch(() => undefined)
      if (text === undefined) await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(text, "http://example.test/authorize?a=1")
  })
})

// ---------------------------------------------------------------- authorization code: SSH · 붙여넣기

describe("login: 브라우저 판정 · redirect URL 붙여넣기", () => {
  let env: Env
  before(async () => {
    env = await startEnv(registry, {})
  })
  after(async () => stopEnv(env))

  test("SSH_CONNECTION = 브라우저 미실행 + authorize URL stderr 출력, 데스크톱 = opener 호출", async () => {
    const opened: string[] = []
    const seen: { status?: number } = {}
    const ssh = await login(
      { openBrowser: (u) => opened.push(u) },
      ["--url", env.mcp.url],
      { env: { MEXT_CREDENTIALS_FILE: credFile(), SSH_CONNECTION: "10.0.0.1 5000 10.0.0.2 22" }, onStderr: follow(seen) },
    )
    assert.equal(ssh.code, 0, ssh.stderr)
    assert.equal(opened.length, 0)
    assert.match(ssh.stderr, /Open this URL in a browser to log in/)
    assert.ok(authorizeUrlIn(ssh.stderr))
    assert.equal(seen.status, 200)

    // Linux · display 없음도 열지 않음
    const linux = await login(
      { openBrowser: (u) => opened.push(u), platform: "linux" },
      ["--url", env.mcp.url],
      { env: { MEXT_CREDENTIALS_FILE: credFile() }, onStderr: follow({}) },
    )
    assert.equal(linux.code, 0, linux.stderr)
    assert.equal(opened.length, 0)

    // 데스크톱: opener 에 같은 authorize URL, 출력도 함
    const desktop = await login(
      { openBrowser: (u) => opened.push(u) },
      ["--url", env.mcp.url],
      { env: { MEXT_CREDENTIALS_FILE: credFile() }, onStderr: follow({}) },
    )
    assert.equal(desktop.code, 0, desktop.stderr)
    assert.equal(opened.length, 1)
    assert.equal(opened[0], authorizeUrlIn(desktop.stderr))
    assert.match(desktop.stderr, /Opening a browser/)

    // --no-browser 도 미실행
    await login({ openBrowser: (u) => opened.push(u) }, ["--url", env.mcp.url, "--no-browser"], {
      env: { MEXT_CREDENTIALS_FILE: credFile() },
      onStderr: follow({}),
    })
    assert.equal(opened.length, 1)
  })

  test("붙여넣은 redirect URL 로 login (TTY) · 잘못된 줄은 다시 묻기 · 이후 mext run --url", async () => {
    const file = credFile()
    const stdin = new PassThrough()
    let pasted = false
    const r = await login({ openBrowser: () => assert.fail("browser opened") }, ["--url", env.mcp.url], {
      isTTY: true,
      stdin,
      env: { MEXT_CREDENTIALS_FILE: file, SSH_TTY: "/dev/ttys001" },
      onStderr(chunk) {
        const authorize = authorizeUrlIn(chunk)
        if (!authorize || pasted) return
        pasted = true
        // 다른 머신의 브라우저: authorize → redirect (loopback 에 닿지 않음) → 주소창 URL 을 붙여넣기
        void fetch(authorize, { redirect: "manual" }).then((res) => {
          stdin.write("not a url\n")
          stdin.write(`${res.headers.get("location")}\n`)
        })
      },
    })
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stderr, /Redirect URL: /)
    assert.match(r.stderr, /Not a redirect URL/)
    assert.match(r.stderr, /Logged in to /)
    const ping = await mext(["run", "--url", env.mcp.url, "ping", "--json"], { env: { MEXT_CREDENTIALS_FILE: file } })
    assert.equal(ping.code, 0, ping.stderr)
    assert.equal((json(ping.stdout) as { principal: string }).principal, "user_oauth")
  })

  test("붙여넣은 URL 의 state 불일치 = login 실패 · 저장 없음", async () => {
    const file = credFile()
    const stdin = new PassThrough()
    let pasted = false
    const r = await login({}, ["--url", env.mcp.url, "--no-browser"], {
      isTTY: true,
      stdin,
      env: { MEXT_CREDENTIALS_FILE: file },
      onStderr(chunk) {
        const authorize = authorizeUrlIn(chunk)
        if (!authorize || pasted) return
        pasted = true
        void fetch(authorize, { redirect: "manual" }).then((res) => {
          const location = new URL(res.headers.get("location")!)
          location.searchParams.set("state", "forged")
          stdin.write(`${location.href}\n`)
        })
      },
    })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /state mismatch/)
    await assert.rejects(stat(file))
  })
})

// ---------------------------------------------------------------- device flow

describe("login: device flow (device_authorization_endpoint)", () => {
  let env: Env
  before(async () => {
    env = await startEnv(registry, { device: true })
  })
  after(async () => stopEnv(env))

  test("SSH = device flow 자동 선택 · JSON 한 줄 (non-TTY) · pending · slow_down polling · 저장 토큰으로 실행", async () => {
    const file = credFile()
    const sleeps: number[] = []
    env.as.poll = ["authorization_pending", "slow_down", "authorization_pending"]
    const r = await login(
      { openBrowser: () => assert.fail("browser opened"), sleep: async (ms) => void sleeps.push(ms) },
      ["--url", env.mcp.url],
      { env: { MEXT_CREDENTIALS_FILE: file, SSH_CONNECTION: "10.0.0.1 5000 10.0.0.2 22" } },
    )
    assert.equal(r.code, 0, r.stderr)
    const line = json(r.stderr.split("\n")[0]!) as Record<string, unknown>
    assert.deepEqual(line, {
      verification_uri: `${env.as.issuer}/activate`,
      verification_uri_complete: `${env.as.issuer}/activate?user_code=WDJB-MJHT`,
      user_code: "WDJB-MJHT",
      expires_in: 900,
    })
    // interval 1초, slow_down 뒤 +5초 (RFC 8628 3.5)
    assert.deepEqual(sleeps, [1000, 1000, 6000, 6000])
    const register = env.as.requests.find((q) => q.path === "/register")
    assert.ok(register)
    const device = env.as.requests.find((q) => q.path === "/device")!
    assert.equal(device.params.resource, env.mcp.url)
    const polls = env.as.requests.filter((q) => q.path === "/token")
    assert.equal(polls.length, 4)
    assert.ok(polls.every((q) => q.params.grant_type === "urn:ietf:params:oauth:grant-type:device_code"))
    assert.ok(!env.as.requests.some((q) => q.path === "/authorize"))

    const ping = await mext(["run", "--url", env.mcp.url, "ping", "--json"], { env: { MEXT_CREDENTIALS_FILE: file } })
    assert.equal(ping.code, 0, ping.stderr)
    assert.equal((json(ping.stdout) as { principal: string }).principal, "user_oauth")
  })

  test("--device (데스크톱 TTY) = 코드 텍스트 · verification_uri_complete 열기 · --json 결과 flow", async () => {
    const opened: string[] = []
    const r = await login(
      { openBrowser: (u) => opened.push(u), sleep: async () => {} },
      ["--url", env.mcp.url, "--device", "--json"],
      { isTTY: true, env: { MEXT_CREDENTIALS_FILE: credFile() } },
    )
    assert.equal(r.code, 0, r.stderr)
    // --json 이면 TTY 여도 JSON 한 줄
    assert.equal((json(r.stderr.split("\n")[0]!) as { user_code: string }).user_code, "WDJB-MJHT")
    assert.deepEqual(opened, [`${env.as.issuer}/activate?user_code=WDJB-MJHT`])
    assert.equal((json(r.stdout) as { flow: string }).flow, "device")

    const text = await login(
      { openBrowser: () => {}, sleep: async () => {} },
      ["--url", env.mcp.url, "--device"],
      { isTTY: true, env: { MEXT_CREDENTIALS_FILE: credFile() } },
    )
    assert.equal(text.code, 0, text.stderr)
    assert.match(text.stderr, /confirm the code: WDJB-MJHT/)
    assert.match(text.stderr, /Waiting for authorization/)
  })

  test("access_denied · expired_token = 실패 · --no-device = authorization code", async () => {
    env.as.poll = ["authorization_pending", "access_denied"]
    const denied = await login({ sleep: async () => {} }, ["--url", env.mcp.url, "--device"], {
      env: { MEXT_CREDENTIALS_FILE: credFile() },
    })
    assert.equal(denied.code, 1)
    assert.match(denied.stderr, /Authorization was denied/)

    env.as.poll = ["expired_token"]
    const expired = await login({ sleep: async () => {} }, ["--url", env.mcp.url, "--device", "--json"], {
      env: { MEXT_CREDENTIALS_FILE: credFile() },
    })
    assert.equal(expired.code, 1)
    const last = expired.stderr.trim().split("\n").slice(1).join("\n")
    assert.deepEqual(json(last), {
      code: "LOGIN_FAILED",
      message: "The device code expired before authorization. Run login again.",
    })
    env.as.poll = []

    const seen: { status?: number } = {}
    const code = await login({ openBrowser: () => {} }, ["--url", env.mcp.url, "--no-device"], {
      env: { MEXT_CREDENTIALS_FILE: credFile(), SSH_CONNECTION: "x" },
      onStderr: follow(seen),
    })
    assert.equal(code.code, 0, code.stderr)
    assert.equal(seen.status, 200)
  })

  test("--device 인데 인가 서버에 device_authorization_endpoint 없음 = 오류", async () => {
    const plain = await startEnv(registry, {})
    try {
      const r = await mext(["login", "--url", plain.mcp.url, "--device"], { env: { MEXT_CREDENTIALS_FILE: credFile() } })
      assert.equal(r.code, 1)
      assert.match(r.stderr, /does not support the device authorization grant \(no device_authorization_endpoint\)/)
    } finally {
      await stopEnv(plain)
    }
  })
})

// ---------------------------------------------------------------- logout

describe("mext logout --url", () => {
  let env: Env
  before(async () => {
    env = await startEnv(registry, { revocation: true })
  })
  after(async () => stopEnv(env))

  test("revocation (refresh → access) + 저장분 삭제 · 이후 run = login 안내 · 두 번째 logout", async () => {
    const file = credFile()
    const login = await mext(["login", "--url", env.mcp.url, "--no-browser"], {
      env: { MEXT_CREDENTIALS_FILE: file },
      onStderr: follow({}),
    })
    assert.equal(login.code, 0, login.stderr)
    const saved = (json(await readFile(file, "utf8")) as { servers: Record<string, { access_token: string; refresh_token: string }> })
      .servers[env.mcp.url]!

    const out = await mext(["logout", "--url", env.mcp.url], { env: { MEXT_CREDENTIALS_FILE: file } })
    assert.equal(out.code, 0, out.stderr)
    assert.match(out.stderr, /Revoked refresh token and access token at /)
    assert.match(out.stderr, /Logged out of /)
    const revokes = env.as.requests.filter((q) => q.path === "/revoke").map((q) => q.params)
    assert.deepEqual(
      revokes.map((p) => [p.token, p.token_type_hint]),
      [
        [saved.refresh_token, "refresh_token"],
        [saved.access_token, "access_token"],
      ],
    )
    assert.ok(revokes.every((p) => typeof p.client_id === "string"))
    await assert.rejects(stat(file)) // 마지막 항목이면 파일 삭제
    assert.equal(env.tokens.has(saved.access_token), false)

    const run = await mext(["run", "--url", env.mcp.url, "ping", "--json"], { env: { MEXT_CREDENTIALS_FILE: file } })
    assert.equal(run.code, 77)

    const again = await mext(["logout", "--url", env.mcp.url, "--json"], { env: { MEXT_CREDENTIALS_FILE: file } })
    assert.equal(again.code, 0)
    assert.deepEqual(json(again.stdout), { url: env.mcp.url, loggedIn: false, storage: file, revoked: [] })
  })

  test("revocation 실패 = 경고, 삭제는 진행", async () => {
    const file = credFile()
    const login = await mext(["login", "--url", env.mcp.url, "--no-browser"], {
      env: { MEXT_CREDENTIALS_FILE: file },
      onStderr: follow({}),
    })
    assert.equal(login.code, 0, login.stderr)
    env.as.revocationStatus = 503
    try {
      const out = await mext(["logout", "--url", env.mcp.url, "--json"], { env: { MEXT_CREDENTIALS_FILE: file } })
      assert.equal(out.code, 0, out.stderr)
      const result = json(out.stdout) as { loggedIn: boolean; revoked: string[]; errors: string[] }
      assert.equal(result.loggedIn, true)
      assert.deepEqual(result.revoked, [])
      assert.equal(result.errors.length, 2)
      assert.match(result.errors[0]!, /refresh_token revocation failed \(HTTP 503\)/)
      await assert.rejects(stat(file))
    } finally {
      env.as.revocationStatus = 200
    }
  })

  test("logout 사용법 · help 에 logout", async () => {
    assert.equal((await mext(["logout"])).code, 2)
    assert.equal((await mext(["logout", "--url", env.mcp.url, "--bogus"])).code, 2)
    assert.match((await mext(["help"])).stdout, /logout\s+Revoke and remove stored credentials/)
  })
})

// ---------------------------------------------------------------- --with-token · <BIN>_NO_KEYRING

describe("login --with-token · MEXT_NO_KEYRING", () => {
  let env: Env
  before(async () => {
    env = await startEnv(registry, { revocation: true })
  })
  after(async () => stopEnv(env))

  test("--with-token: stdin 한 줄 저장 → mext run --url 이 사용 · 거부된 토큰은 저장 안 함 · logout", async () => {
    const file = credFile()
    const ok = await mext(["login", "--url", env.mcp.url, "--with-token"], {
      input: "admin\n",
      env: { MEXT_CREDENTIALS_FILE: file },
    })
    assert.equal(ok.code, 0, ok.stderr)
    assert.match(ok.stderr, /Token saved for /)
    const saved = json(await readFile(file, "utf8")) as { servers: Record<string, unknown> }
    assert.deepEqual(saved.servers[env.mcp.url], { access_token: "admin", token_type: "Bearer" })
    const ping = await mext(["run", "--url", env.mcp.url, "ping", "--json"], { env: { MEXT_CREDENTIALS_FILE: file } })
    assert.equal(ping.code, 0, ping.stderr)
    assert.equal((json(ping.stdout) as { principal: string }).principal, "user_admin")

    const other = credFile()
    const bad = await mext(["login", "--url", env.mcp.url, "--with-token", "--json"], {
      input: "nope\n",
      env: { MEXT_CREDENTIALS_FILE: other },
    })
    assert.equal(bad.code, 77)
    assert.equal((json(bad.stderr) as { code: string }).code, "LOGIN_FAILED")
    await assert.rejects(stat(other))
    const empty = await mext(["login", "--url", env.mcp.url, "--with-token"], { env: { MEXT_CREDENTIALS_FILE: other } })
    assert.equal(empty.code, 2)

    // API key 는 revocation 대상 아님 (issuer 없음) → 삭제만
    const before = env.as.requests.length
    const out = await mext(["logout", "--url", env.mcp.url], { env: { MEXT_CREDENTIALS_FILE: file } })
    assert.equal(out.code, 0, out.stderr)
    assert.equal(env.as.requests.length, before)
    await assert.rejects(stat(file))
  })

  test("<BIN>_NO_KEYRING = 파일만 (~/.config/<bin>/credentials.json, XDG_CONFIG_HOME)", async () => {
    const config = join(dir, "xdg")
    assert.equal(credentialStore({ env: { XDG_CONFIG_HOME: config }, platform: "darwin" }).location, "macOS keychain")
    assert.equal(credentialStore({ env: { XDG_CONFIG_HOME: config }, platform: "linux" }).location, "Secret Service")
    const envNoKeyring = { XDG_CONFIG_HOME: config, MEXT_NO_KEYRING: "1" }
    const path = join(config, "mext", "credentials.json")
    assert.equal(credentialStore({ env: envNoKeyring, platform: "darwin" }).location, path)
    assert.equal(credentialStore({ env: { ...envNoKeyring, MEXT_NO_KEYRING: "0" }, platform: "darwin" }).location, "macOS keychain")
    assert.equal(
      credentialStore({ env: { XDG_CONFIG_HOME: config, MYAPP_NO_KEYRING: "true" }, bin: "myapp", platform: "linux" }).location,
      join(config, "myapp", "credentials.json"),
    )

    // CLI: 키체인 대신 파일에 저장 · 실행이 읽음
    const r = await mext(["login", "--url", env.mcp.url, "--with-token", "--json"], { input: "admin\n", env: envNoKeyring })
    assert.equal(r.code, 0, r.stderr)
    assert.equal((json(r.stdout) as { storage: string }).storage, path)
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    const ping = await mext(["run", "--url", env.mcp.url, "ping", "--json"], { env: envNoKeyring })
    assert.equal((json(ping.stdout) as { principal: string }).principal, "user_admin")
    const out = await mext(["logout", "--url", env.mcp.url], { env: envNoKeyring })
    assert.equal(out.code, 0, out.stderr)
    await assert.rejects(stat(path))
  })
})
