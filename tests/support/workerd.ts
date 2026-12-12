// workerd 시험 하네스 (specs/mext.md §10.1): wrangler 와 같은 esbuild 번들 → capnp 설정 생성 → workerd 바이너리 실행.
// 연구 기록 = researches/workers/compat.md §2 (포트 0 · control-fd · 시작 대기 상한 · 종료)
import { spawn, type ChildProcess } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import type { Plugin } from "esbuild"

const require = createRequire(import.meta.url)

/** devDependency workerd 의 바이너리 경로 · 버전 · 지원하는 최신 compatibility_date (CJS 패키지 = require: Node · Bun 같은 모양) */
export function workerdInfo(): { bin: string; version: string; compatibilityDate: string } {
  const mod = require("workerd") as { default: string; version: string; compatibilityDate: string }
  return { bin: mod.default, version: mod.version, compatibilityDate: mod.compatibilityDate }
}

/* ---------------------------------------------------------------- 번들 (wrangler 4.173.1 과 같은 설정) */

/**
 * wrangler 4.173.1 (src/deployment-bundle/bundle.ts bundleWorker) 의 esbuild 설정을 옮긴 것. 기본값 그대로의 `wrangler deploy` 와 같은 결과를 노린다:
 *   format esm · target es2024 · supported { import-source, using } · conditions ["workerd","worker","browser"] (WRANGLER_BUILD_CONDITIONS 기본) ·
 *   platform = 미지정 (esbuild 기본 browser, WRANGLER_BUILD_PLATFORM 기본) · keepNames true (keep_names 기본) · minify false ·
 *   loader .js · .mjs · .cjs = jsx · define process.env.NODE_ENV = "production" (deploy) · external __STATIC_CONTENT_MANIFEST ·
 *   nodejs_compat (v2) = hybrid 플러그인 (아래 nodejsHybridPlugin): @cloudflare/unenv-preset 의 compat date 별 alias · external · inject · polyfill.
 * 다른 점: sourcemap 끔 (실행 무관) · wrangler 의 미들웨어 · 진단 플러그인 없음 (기본 설정에서 번들 내용에 영향 없음).
 * 버전은 루트 devDependencies (esbuild · unenv · @cloudflare/unenv-preset) = wrangler 4.173.1 의 의존성과 같은 값으로 고정
 */
export async function bundleWorker(
  entry: string,
  outfile: string,
  options: { compatibilityDate: string; compatibilityFlags?: string[]; projectRoot: string },
): Promise<void> {
  const esbuild = await import("esbuild")
  const compatibilityFlags = options.compatibilityFlags ?? ["nodejs_compat"]
  const nodeEnv = JSON.stringify("production")
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    absWorkingDir: options.projectRoot,
    outfile,
    keepNames: true,
    // cloudflare:* = workerd 내장 (wrangler 의 cloudflare-internal 플러그인과 같다)
    external: ["__STATIC_CONTENT_MANIFEST", "cloudflare:*"],
    format: "esm",
    target: "es2024",
    supported: { "import-source": true, using: true },
    sourcemap: false,
    minify: false,
    metafile: true,
    conditions: ["workerd", "worker", "browser"],
    define: {
      "process.env.NODE_ENV": nodeEnv,
      "global.process.env.NODE_ENV": nodeEnv,
      "globalThis.process.env.NODE_ENV": nodeEnv,
    },
    loader: { ".js": "jsx", ".mjs": "jsx", ".cjs": "jsx" },
    plugins: [nodejsHybridPlugin(options.compatibilityDate, compatibilityFlags)],
    logLevel: "silent",
  })
  if (result.errors.length > 0) throw new Error(result.errors.map((e) => e.text).join("\n"))
}

/** wrangler 의 hybrid-nodejs_compat 플러그인 (src/deployment-bundle/esbuild-plugins/hybrid-nodejs-compat.ts) 을 옮긴 것 */
function nodejsHybridPlugin(compatibilityDate: string, compatibilityFlags: string[]): Plugin {
  return {
    name: "hybrid-nodejs_compat",
    async setup(build) {
      const { defineEnv } = await import("unenv")
      const { getCloudflarePreset, nonPrefixedNodeModules } = await import("@cloudflare/unenv-preset")
      const { alias, inject, external, polyfill } = defineEnv({
        presets: [getCloudflarePreset({ compatibilityDate, compatibilityFlags }), { alias: { debug: "debug" } }],
        npmShims: true,
      }).env
      const nodeJsModuleRegexp = new RegExp(`^(${nonPrefixedNodeModules.join("|")}|node:.+)$`)

      // require("node:x") = default 를 다시 내보내는 가상 ESM
      build.onResolve({ filter: nodeJsModuleRegexp }, (args) =>
        args.kind === "require-call" ? { path: args.path, namespace: "node-built-in-modules" } : undefined,
      )
      build.onLoad({ filter: /.*/, namespace: "node-built-in-modules" }, ({ path }) => ({
        contents: `import libDefault from '${path}';\nmodule.exports = libDefault;`,
        loader: "js",
      }))

      // alias: workerd 내장 = external, 그 외 = unenv 폴리필 파일
      const aliasAbsolute: Record<string, string> = {}
      const nativeAliases = new Set<string>()
      for (const [module, unresolved] of Object.entries(alias)) {
        if ((unresolved.startsWith("node:") || nonPrefixedNodeModules.includes(unresolved)) && external.includes(unresolved)) {
          aliasAbsolute[module] = unresolved
          nativeAliases.add(module)
          continue
        }
        try {
          aliasAbsolute[module] = require.resolve(unresolved)
        } catch {
          // wrangler 와 같다: 해석 못 하는 alias 는 건너뛴다
        }
      }
      const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      const aliasRe = new RegExp(`^(${Object.keys(aliasAbsolute).map(escape).join("|")})$`)
      build.onResolve({ filter: aliasRe }, (args) => {
        const unresolved = alias[args.path]!
        if (args.kind === "require-call" && (unresolved.startsWith("unenv/npm/") || unresolved.startsWith("unenv/mock/"))) {
          return { path: args.path, namespace: "required-unenv-alias" }
        }
        return { path: aliasAbsolute[args.path]!, external: nativeAliases.has(args.path) }
      })
      build.onLoad({ filter: /.*/, namespace: "required-unenv-alias" }, ({ path }) => ({
        contents: `import * as esm from '${path}';\nmodule.exports = Object.entries(esm).filter(([k,]) => k !== 'default').reduce((cjs, [k, value]) => Object.defineProperty(cjs, k, { value, enumerable: true }), "default" in esm ? esm.default : {});`,
        loader: "js",
      }))

      // 전역 주입 (inject) · 폴리필
      const prefix = resolve(tmpdir(), "_virtual_unenv_global_polyfill-")
      const injectsByModule = new Map<string, { injectedName: string; exportName: string; importName: string }[]>()
      const virtualToModule = new Map<string, string>()
      for (const [injectedName, spec] of Object.entries(inject)) {
        const [module, exportName, importName] = Array.isArray(spec) ? [spec[0]!, spec[1]!, spec[1]!] : [spec, "default", "defaultExport"]
        if (!injectsByModule.has(module)) {
          injectsByModule.set(module, [])
          virtualToModule.set(prefix + module.replaceAll("/", "-"), module)
        }
        injectsByModule.get(module)!.push({ injectedName, exportName, importName })
      }
      build.initialOptions.inject = [...(build.initialOptions.inject ?? []), ...virtualToModule.keys(), ...polyfill.map((m) => require.resolve(m))]
      const virtualRe = /_virtual_unenv_global_polyfill-(.+)$/
      build.onResolve({ filter: virtualRe }, ({ path }) => ({ path }))
      build.onLoad({ filter: virtualRe }, ({ path }) => {
        const module = virtualToModule.get(path)!
        const injects = injectsByModule.get(module)!
        const names = injects.map(({ exportName, importName }) => (importName === exportName ? exportName : `${exportName} as ${importName}`))
        return {
          contents: `import { ${names.join(", ")} } from "${module}";\n${injects.map(({ injectedName, importName }) => `globalThis.${injectedName} = ${importName};`).join("\n")}`,
          resolveDir: resolve(import.meta.dirname, ".."),
        }
      })
    },
  }
}

/* ---------------------------------------------------------------- 실행 */

export interface WorkerdService {
  /** 서비스 · 소켓 이름 (영문 · 숫자) */
  name: string
  /** 번들한 ES 모듈 1개 (절대 경로) */
  module: string
  compatibilityDate: string
  compatibilityFlags?: string[]
  /** 텍스트 바인딩 (nodejs_compat + compat date ≥ 2025-04-01 = process.env 로도 보인다) */
  bindings?: Record<string, string>
  /** Durable Object namespace 바인딩: 이름 → 다른 서비스 (serviceName) 가 정의한 className (cross-script) */
  durableObjectBindings?: Record<string, { className: string; serviceName: string }>
  /** 이 서비스 모듈이 export 하는 Durable Object 클래스. 저장소 = 메모리 (프로세스 종료 = 소멸) */
  durableObjects?: string[]
}

export interface Workerd {
  /** 서비스 이름 → http://127.0.0.1:<port> */
  readonly urls: Readonly<Record<string, string>>
  /** 지금까지의 stderr (+ stdout) */
  output(): string
  close(): Promise<void>
}

const capnpString = (s: string): string => JSON.stringify(s)

/**
 * capnp 설정: 서비스마다 worker + 소켓 (127.0.0.1:0, --socket-addr 로 덮는다).
 * embed 경로 = 설정 파일 폴더 기준 상대 경로 (capnp 의 "/" 시작 경로는 파일 시스템 루트가 아니라 import path 기준)
 */
export function workerdConfig(services: readonly WorkerdService[], configDir: string): string {
  const lines = [`using Workerd = import "/workerd/workerd.capnp";`, `const config :Workerd.Config = (`]
  lines.push(`  services = [${services.map((s) => `(name = ${capnpString(s.name)}, worker = .${s.name})`).join(", ")}],`)
  lines.push(`  sockets = [${services.map((s) => `(name = ${capnpString(s.name)}, address = "127.0.0.1:0", http = (), service = ${capnpString(s.name)})`).join(", ")}],`)
  lines.push(`);`)
  for (const s of services) {
    const bindings = [
      ...Object.entries(s.bindings ?? {}).map(([k, v]) => `(name = ${capnpString(k)}, text = ${capnpString(v)})`),
      ...Object.entries(s.durableObjectBindings ?? {}).map(
        ([k, v]) => `(name = ${capnpString(k)}, durableObjectNamespace = (className = ${capnpString(v.className)}, serviceName = ${capnpString(v.serviceName)}))`,
      ),
    ]
    const objects = (s.durableObjects ?? []).map((c) => `(className = ${capnpString(c)}, uniqueKey = ${capnpString(`${s.name}-${c}`)})`)
    lines.push(
      `const ${s.name} :Workerd.Worker = (`,
      `  modules = [(name = "worker.mjs", esModule = embed ${capnpString(relative(configDir, s.module))})],`,
      `  compatibilityDate = ${capnpString(s.compatibilityDate)},`,
      `  compatibilityFlags = [${(s.compatibilityFlags ?? ["nodejs_compat"]).map(capnpString).join(", ")}],`,
      `  bindings = [${bindings.join(", ")}],`,
      ...(objects.length > 0 ? [`  durableObjectNamespaces = [${objects.join(", ")}],`, `  durableObjectStorage = (inMemory = void),`] : []),
      `);`,
    )
  }
  return `${lines.join("\n")}\n`
}

/**
 * workerd serve: 소켓마다 --socket-addr <name>=127.0.0.1:0, --control-fd 3 의 {"event":"listen","socket":…,"port":…} 로 포트를 받는다.
 * 시작 대기 상한 = timeoutMs (넘거나 먼저 종료 = stderr 를 담아 실패). 종료 = SIGTERM → 2초 뒤 SIGKILL
 */
export async function startWorkerd(services: readonly WorkerdService[], options: { timeoutMs?: number } = {}): Promise<Workerd> {
  const { bin } = workerdInfo()
  const dir = mkdtempSync(join(tmpdir(), "mext-workerd-cfg-"))
  const config = join(dir, "config.capnp")
  writeFileSync(config, workerdConfig(services, dir))
  const args = ["serve", config, "--control-fd", "3", ...services.flatMap((s) => ["--socket-addr", `${s.name}=127.0.0.1:0`])]
  const child: ChildProcess = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe", "pipe"] })
  let output = ""
  child.stdout!.setEncoding("utf8").on("data", (d: string) => (output += d))
  child.stderr!.setEncoding("utf8").on("data", (d: string) => (output += d))
  const exited = new Promise<void>((done) => child.once("exit", () => done()))

  const close = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM")
      const timer = setTimeout(() => child.kill("SIGKILL"), 2000)
      await exited
      clearTimeout(timer)
    }
    rmSync(dir, { recursive: true, force: true })
  }

  const ports: Record<string, number> = {}
  try {
    await new Promise<void>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`workerd did not listen within ${options.timeoutMs ?? 10_000}ms\n${output}`)), options.timeoutMs ?? 10_000)
      let buffer = ""
      const control = child.stdio[3] as NodeJS.ReadableStream
      control.setEncoding("utf8")
      control.on("data", (chunk: string) => {
        buffer += chunk
        let i: number
        while ((i = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, i)
          buffer = buffer.slice(i + 1)
          try {
            const event = JSON.parse(line) as { event?: string; socket?: string; port?: number }
            if (event.event === "listen" && event.socket !== undefined && event.port !== undefined) ports[event.socket] = event.port
          } catch {
            // 다른 제어 메시지
          }
        }
        if (services.every((s) => ports[s.name] !== undefined)) {
          clearTimeout(timer)
          done()
        }
      })
      child.once("exit", (code, signal) => {
        clearTimeout(timer)
        fail(new Error(`workerd exited before listening (code ${String(code)}, signal ${String(signal)})\n${output}`))
      })
    })
  } catch (error) {
    await close()
    throw error
  }
  return {
    urls: Object.fromEntries(services.map((s) => [s.name, `http://127.0.0.1:${ports[s.name]}`])),
    output: () => output,
    close,
  }
}
