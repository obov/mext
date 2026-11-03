import { execFile, spawn } from "node:child_process"
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

/**
 * 서버 URL 별 토큰 저장 (D6). OS 키체인 = 시스템 CLI (child_process, 네이티브 의존성 없음):
 * macOS `security` (login keychain, generic password) · Linux `secret-tool` (Secret Service).
 * 키체인을 쓸 수 없으면 (그 외 OS · 명령 없음 · 실패) 또는 <BIN>_NO_KEYRING 이면 ~/.config/<bin>/credentials.json (0600).
 * <BIN>_CREDENTIALS_FILE 환경변수 = 그 파일만 사용 (키체인 · 홈 디렉터리 미사용. 테스트 · CI 용).
 */

/**
 * 저장 항목. OAuth (login) = issuer · token_endpoint · client_id · resource 가 있다.
 * API key (login --with-token) = access_token (· token_type) 만.
 */
export interface StoredCredentials {
  access_token: string
  token_type?: string
  refresh_token?: string
  /** epoch ms. 없으면 만료 모름 */
  expires_at?: number
  scope?: string
  /** 토큰을 발급한 인가 서버 (RFC 8414 issuer) */
  issuer?: string
  token_endpoint?: string
  client_id?: string
  client_secret?: string
  token_endpoint_auth_method?: string
  /** RFC 8707 resource (토큰 대상 MCP 서버) */
  resource?: string
}

export interface CredentialStore {
  /** 표시용: "macOS keychain" · "Secret Service" · 파일 경로 */
  readonly location: string
  get(serverUrl: string): Promise<StoredCredentials | undefined>
  set(serverUrl: string, credentials: StoredCredentials): Promise<void>
  delete(serverUrl: string): Promise<void>
}

export interface CredentialStoreOptions {
  env: Record<string, string | undefined>
  /** 실행 파일 이름. 환경변수 접두 (<BIN>_CREDENTIALS_FILE · <BIN>_NO_KEYRING) · 설정 폴더 · 키체인 service. 기본 mext */
  bin?: string
  /** 기본 process.platform */
  platform?: NodeJS.Platform
}

/** 서버 URL 정규화 (저장 키 · RFC 8707 resource): scheme · host 소문자 (URL 파서), fragment 제거, 끝 / 제거 */
export function canonicalServerUrl(url: string): string {
  const u = new URL(url)
  u.hash = ""
  let text = u.href
  if (u.pathname === "/" && u.search === "") text = text.replace(/\/$/, "")
  else if (text.endsWith("/") && u.search === "") text = text.slice(0, -1)
  return text
}

/** 실행 파일 이름 → 환경변수 접두. mext → MEXT, my-app → MY_APP */
export function envPrefix(bin: string): string {
  return bin.toUpperCase().replace(/[^A-Z0-9]/g, "_")
}

/** 환경변수 플래그: 비어 있지 않고 0 · false 가 아니면 켜짐 */
export function envFlag(value: string | undefined): boolean {
  return value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false"
}

export function credentialStore(options: CredentialStoreOptions): CredentialStore {
  const bin = options.bin ?? "mext"
  const prefix = envPrefix(bin)
  const forced = options.env[`${prefix}_CREDENTIALS_FILE`]
  if (forced !== undefined && forced !== "") return fileStore(forced)
  const configHome = options.env.XDG_CONFIG_HOME || join(homedir(), ".config")
  const file = fileStore(join(configHome, bin, "credentials.json"))
  if (envFlag(options.env[`${prefix}_NO_KEYRING`])) return file
  const platform = options.platform ?? process.platform
  const keychain = platform === "darwin" ? macKeychain(bin) : platform === "linux" ? secretService(bin) : undefined
  return keychain ? withFallback(keychain, file) : file
}

/** 키체인 우선, 실패하면 파일 */
function withFallback(primary: CredentialStore, fallback: CredentialStore): CredentialStore {
  let location = primary.location
  return {
    get location() {
      return location
    },
    async get(url) {
      try {
        const found = await primary.get(url)
        if (found) return found
      } catch {
        // 키체인 사용 불가 → 파일
      }
      return fallback.get(url)
    },
    async set(url, credentials) {
      try {
        await primary.set(url, credentials)
        location = primary.location
        await fallback.delete(url).catch(() => {})
      } catch {
        await fallback.set(url, credentials)
        location = fallback.location
      }
    },
    async delete(url) {
      await primary.delete(url).catch(() => {})
      await fallback.delete(url)
    },
  }
}

/* 파일 */

interface CredentialsFile {
  version: 1
  servers: Record<string, StoredCredentials>
}

export function fileStore(path: string): CredentialStore {
  const read = async (): Promise<CredentialsFile> => {
    let text: string
    try {
      text = await readFile(path, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, servers: {} }
      throw error
    }
    const parsed = JSON.parse(text) as Partial<CredentialsFile>
    return { version: 1, servers: typeof parsed.servers === "object" && parsed.servers !== null ? parsed.servers : {} }
  }
  const write = async (data: CredentialsFile): Promise<void> => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = `${path}.${process.pid}.tmp`
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
    await chmod(tmp, 0o600)
    await rename(tmp, path)
  }
  return {
    location: path,
    async get(url) {
      return (await read()).servers[canonicalServerUrl(url)]
    },
    async set(url, credentials) {
      const data = await read()
      data.servers[canonicalServerUrl(url)] = credentials
      await write(data)
    },
    async delete(url) {
      const data = await read()
      const key = canonicalServerUrl(url)
      if (!(key in data.servers)) return
      delete data.servers[key]
      if (Object.keys(data.servers).length === 0) await rm(path, { force: true })
      else await write(data)
    },
  }
}

/* macOS: security (login keychain). 비밀은 argv 가 아닌 security -i 의 stdin 으로 전달 */

function macKeychain(bin: string): CredentialStore {
  const service = `${bin} credentials`
  return {
    location: "macOS keychain",
    async get(url) {
      const account = canonicalServerUrl(url)
      const r = await run("security", ["find-generic-password", "-s", service, "-a", account, "-w"])
      if (r.code === 44) return undefined // errSecItemNotFound
      if (r.code !== 0) throw new Error(`security find-generic-password failed (${r.code})`)
      return decode(Buffer.from(r.stdout.trim(), "hex").toString("utf8"))
    },
    async set(url, credentials) {
      const account = canonicalServerUrl(url)
      if (/["\\\n]/.test(account) || /["\\\n]/.test(service)) throw new Error("unsupported keychain account")
      const secret = Buffer.from(JSON.stringify(credentials), "utf8").toString("hex")
      const r = await run("security", ["-i"], `add-generic-password -U -s "${service}" -a "${account}" -w ${secret}\n`)
      if (r.code !== 0 || /error/i.test(r.stderr)) throw new Error(`security add-generic-password failed (${r.code})`)
    },
    async delete(url) {
      const r = await run("security", ["delete-generic-password", "-s", service, "-a", canonicalServerUrl(url)])
      if (r.code !== 0 && r.code !== 44) throw new Error(`security delete-generic-password failed (${r.code})`)
    },
  }
}

/* Linux: secret-tool (Secret Service). 비밀은 stdin */

function secretService(bin: string): CredentialStore {
  const attrs = (url: string) => ["service", `${bin} credentials`, "url", canonicalServerUrl(url)]
  return {
    location: "Secret Service",
    async get(url) {
      const r = await run("secret-tool", ["lookup", ...attrs(url)])
      if (r.code === 1 && r.stdout === "" && r.stderr === "") return undefined
      if (r.code !== 0) throw new Error(`secret-tool lookup failed (${r.code})`)
      return decode(r.stdout)
    },
    async set(url, credentials) {
      const label = `${bin} ${canonicalServerUrl(url)}`
      const r = await run("secret-tool", ["store", "--label", label, ...attrs(url)], JSON.stringify(credentials))
      if (r.code !== 0) throw new Error(`secret-tool store failed (${r.code})`)
    },
    async delete(url) {
      await run("secret-tool", ["clear", ...attrs(url)])
    },
  }
}

function decode(text: string): StoredCredentials | undefined {
  const value = JSON.parse(text) as StoredCredentials
  return typeof value?.access_token === "string" ? value : undefined
}

interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/** 명령 실행. 명령 없음 (ENOENT) = throw. 10초 제한 */
function run(command: string, args: readonly string[], input?: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (input === undefined) {
      execFile(command, args, { timeout: 10_000, encoding: "utf8" }, (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") return reject(error)
        resolve({ code: error ? (error.code as number) : 0, stdout, stderr })
      })
      return
    }
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], timeout: 10_000 })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d))
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d))
    child.on("error", reject)
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }))
    child.stdin.end(input)
  })
}
