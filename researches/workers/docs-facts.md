# Cloudflare Workers platform facts relevant to mext `.mext/handler.js` (researched 2026-12-11)

Primary sources: developers.cloudflare.com (dates = page `dateModified` metadata), cloudflare/workerd `main`
(HEAD db9389200ce7, committed 2026-12-09; latest release `v1.20261209.1`, published 2026-12-10).
Quotes come from WebFetch extraction of the pages. workerd quotes are verbatim from raw source files.
Anything not confirmed from a primary source is marked **UNVERIFIED**.

---

## 1. compatibility_date and the Node-related flags

**Which date to use**
- "When you start your project, you should always set `compatibility_date` to the current date."
  https://developers.cloudflare.com/workers/configuration/compatibility-dates/ (as of 2026-04-23)
- If the API upload has no date, "it defaults to the oldest compatibility date" (2021-11-02). Same page.
- Wrangler requires the key: "At a minimum, the `name`, `main` and `compatibility_date` keys are required to deploy a Worker."
  https://developers.cloudflare.com/workers/wrangler/configuration/ (sample config shows `"compatibility_date": "2026-12-11"`, which is today's date auto-filled)
- Latest runtime: workerd release `v1.20261209.1` (2026-12-10). The version number carries the runtime's date (2026-12-09).
  **UNVERIFIED:** the exact rule for the newest date that deploy or local workerd will accept, i.e. whether a date later than the runtime's is rejected.
  Practical choice: today's date (2026-12-11), or `2026-12-09` to match the latest workerd.
- Defaults that land after today, from `compatibility-date.capnp`: `udp_ingress` 2026-12-16, `fetch_redirect_error` 2026-12-22,
  `rpc_dispose_cancels_call` and `webcrypto_ed25519_spec_verify` 2027-01-12.
  https://github.com/cloudflare/workerd/blob/main/src/workerd/io/compatibility-date.capnp

**Node flags**

| Flag | Default-on date (workerd capnp) | Notes |
|---|---|---|
| `nodejs_compat` | `$compatEnableDate("2026-08-04")` | Before that date you must opt in |
| `nodejs_compat_v2` | `$impliedByAfterDate(name = "nodeJsCompat", date = "2024-09-23")`, `$compatEnableDate("2026-08-04")` | "Node.js Compat built-ins may be imported/required with or without the node: prefix · the globals Buffer and process are available everywhere" |
| `nodejs_compat_populate_process_env` | implied by nodejs_compat after 2025-04-01 | "Automatically populate process.env from text bindings only when nodejs_compat is being used." Opt out with `nodejs_compat_do_not_populate_process_env` |
| `enable_nodejs_fs_module` (`node:fs`) | implied by nodejs_compat after **2025-09-15** | The docs fs page says 2025-09-01. The capnp source says 2025-09-15, and the capnp is authoritative |
| `enable_nodejs_process_v2` | implied by nodejs_compat after 2025-09-15 | Full `process` object |
| `nodejs_process_version_24` | 2026-11-24 | |
| `new_module_registry` (adds `import.meta.url`) | `$compatEnableDate("2026-11-17")`; opt out with `legacy_module_registry` | See §3/§5 |
| `allow_eval_during_startup` | 2025-06-01 | `eval`/`new Function` at startup |
| `disallow_importable_env` | no default date | When set, `process.env` is not populated |

- Docs: for dates 2026-08-04 or later, "Workers enables both `nodejs_compat` and `nodejs_compat_v2` by default", and
  "Built-in Node.js APIs and polyfills are available without additional configuration."
  For dates "from `2024-09-23` through `2026-08-03`", you must "add the `nodejs_compat` compatibility flag".
  https://developers.cloudflare.com/workers/runtime-apis/nodejs/ (as of 2026-08-12)
- The flags page agrees and says the flags "are not used" for dates on or after 2026-08-04, and that existing projects do not need to remove them.
  It also says `process.env` is filled from "bindings that hold text or JSON values, such as environment variables, secrets".
  https://developers.cloudflare.com/workers/configuration/compatibility-flags/ (no date shown, fetched 2026-12-11)
- `node:crypto`: "All `node:crypto` APIs are fully supported in Workers with the following exceptions". The listed exceptions include "`randomUUIDv7` is not supported".
  randomBytes and randomUUID are not listed as exceptions, so they are supported.
  https://developers.cloudflare.com/workers/runtime-apis/nodejs/crypto/ (as of 2026-10-17)

## 2. Global-scope (module top-level) restrictions

- workerd source, verbatim, `src/workerd/io/io-context.h` (HEAD 2026-12-09):
  > "Disallowed operation called within global scope. Asynchronous I/O (ex: fetch() or connect()), setting a timeout, and generating random values are not allowed within global scope. To fix this error, perform this operation within a handler. https://developers.cloudflare.com/workers/runtime-apis/handlers/"

  https://github.com/cloudflare/workerd/blob/main/src/workerd/io/io-context.h
- The rule is still in force at HEAD. `src/cloudflare/internal/hyperdrive.ts` works around it:
  > "bindings are constructed at global scope, where generating random values is disallowed."
- No compatibility flag relaxes it. I found no random or global-I/O flag in compatibility-date.capnp or on the flags page.
  The only startup relaxation is `allow_eval_during_startup`, which covers eval only.
  Consequence: `crypto.randomUUID()`, `crypto.getRandomValues()`, `node:crypto.randomBytes`, `setTimeout` and `fetch` must not run at module top level, whatever the compat date.
  **UNVERIFIED by test:** that `node:crypto.randomBytes` goes through the same check. It is very likely, because it is built on the same entropy source.
- Startup budget: "A Worker must parse and execute its global scope (top-level code outside of handlers) within 1 second."
  https://developers.cloudflare.com/workers/platform/limits/ (as of 2026-11-25)
- Deploy-time errors: "Script startup exceeded CPU time limit … more than the startup time limit (1s) of CPU time".
  "Script startup exceeded memory limit … more than the memory limit (128 MB)". Both are error 10021.
  https://developers.cloudflare.com/workers/observability/errors/ (as of 2026-11-28)
- The public docs pages for Web Crypto and node:crypto do not mention the global-scope rule. The workerd source is the authority here.

## 3. `import.meta.url`

- workerd design doc: "The new registry provides `import.meta.url`, `import.meta.main`, and `import.meta.resolve()` on all ESM modules. The legacy registry had no `import.meta` support."
  Bundle modules resolve relative to `bundleBase` "(typically `file:///bundle/`)".
  https://github.com/cloudflare/workerd/blob/main/docs/reference/detail/new-module-registry.md
- workerd test: `strictEqual(import.meta.url, 'file:///bundle/worker');` (`src/workerd/api/tests/new-module-registry-stack-test.js`). The value is `file:///bundle/<module name as uploaded>`.
- Blog: output like "`file:///bundle/index.js, main: true`". `createRequire(import.meta.url)` works.
  https://blog.cloudflare.com/workers-module-registry-nodejs/ (2026-09-09)
- Changelog: "JavaScript Workers with a compatibility date of `2026-11-17` or later will use the new module registry by default."
  Opt out with `legacy_module_registry`. Before that date you can opt in with `new_module_registry`.
  "Existing Workers keep their current behavior until you change their compatibility date or flags."
  Resolving a URL does not check whether the module exists.
  https://developers.cloudflare.com/changelog/post/2026-11-02-module-registry-default/ (2026-11-02)
- What this means for mext:
  - With compat date ≥ 2026-11-17, `import.meta.url` is defined and its value is `file:///bundle/<path>`.
  - On the legacy registry it is undefined.
  - When wrangler/esbuild bundles everything into one file, `import.meta.url` is the URL of the single output module, not of the original source files.
  - **UNVERIFIED:** whether wrangler's esbuild step rewrites or shims `import.meta.url`. I found no doc either way.
- The new registry also has behavior changes. It "rejects invalid import attributes". `require()` of an ESM graph that contains top-level await fails.

## 4. Filesystem (`node:fs`)

https://developers.cloudflare.com/workers/runtime-apis/nodejs/fs/ (as of 2026-04-23)

- Enabled with nodejs_compat. The capnp default is 2025-09-15; before that date you also need `enable_nodejs_fs_module`. Turn it off with `disable_nodejs_fs_module`.
- `/bundle`: "The `/bundle` directory contains the files for all modules included in your Worker bundle". The files are read-only.
  So modules uploaded as Text/Data/ESModule through `rules` / `find_additional_modules` can be read with `fs.readFileSync('/bundle/<name>')`.
  **UNVERIFIED:** that the path matches exactly when Wrangler prefixes names with a content hash. Use `preserve_file_names` to keep names stable.
- `/tmp`: writable, but "the contents of `/tmp` are not persistent and are unique to each request".
  A file written in one request is not visible to concurrent or later requests.
- `/dev`: null, random, full, zero.
- "All VFS operations are synchronous". Files are held in memory and count toward the 128 MB isolate memory limit.
- The manifest can be read in one of three ways:
  - `import manifest from './manifest.json'`: JSON module, the most portable.
  - `fs.readFileSync('/bundle/manifest.json')`, if the file is uploaded as a module (Text/Data rule).
  - Inlined at build time.

## 5. Dynamic `import()` and lazy loading

https://developers.cloudflare.com/workers/wrangler/bundling/ (as of 2026-11-02) and https://developers.cloudflare.com/workers/wrangler/configuration/

- Computed specifiers: "Previously, variable based dynamic imports … always fail at runtime because Wrangler had no way of knowing which modules to include in the upload."
  The fix is a rule such as `{ "type": "EsModule", "globs": ["./lang/**/*.mjs"], "fallthrough": true }`, which makes those files available at runtime.
  "This approach is useful for supporting lazy loading of large or dynamically imported JavaScript files."
- `find_additional_modules: true`: "Wrangler will traverse the file tree below `base_dir`" and uploads matching files as unbundled external modules.
  It "Defaults to true if `no_bundle` is true, otherwise false."
- `base_dir`: "Defaults to the directory containing the `main` entry point".
- `preserve_file_names`: keeps file names. Without it, Wrangler content-hash-prefixes them.
- `no_bundle` / `--no-bundle`: "Skip Wrangler's internal bundling and transpilation steps and deploy your Worker script directly."
- `rules` types: "`ESModule`, `CommonJS`, `CompiledWasm`, `Text` or `Data`".
- Only modules that are part of the upload can be imported. Arbitrary `file:` or `https:` URLs cannot be loaded at runtime.
  In the new registry, specifiers must be "subordinate to `bundleBase`", with no `cloudflare:`/`workerd:` protocol (workerd new-module-registry.md).
  mext's current `import(pathToFileURL(abs).href)` would therefore need to become `import('./commands/x.js')` or `import('file:///bundle/commands/x.js')`.
  **UNVERIFIED:** whether an absolute `file:///bundle/...` specifier resolves for dynamic import. It probably does under the new registry, since specifiers are URL-based. Prefer relative specifiers.
- Startup effect:
  - New registry: "Fully lazy compilation and evaluation. No modules are compiled during `ModuleRegistry` construction … The legacy registry eagerly compiled all worker bundle ESM modules at startup." (workerd doc)
  - Blog: "Modules compile lazily when first imported (statically or dynamically)", whereas the old registry "compiles your entire Worker bundle up front".
  - So with compat date ≥ 2026-11-17, separately uploaded modules that are only imported dynamically do not add to the 1 s startup budget. On the legacy registry they still pay the compile cost.
  - Uploaded modules still count toward the 64 MiB size limit.

## 6. Limits

https://developers.cloudflare.com/workers/platform/limits/ (as of 2026-11-25)

| Item | Free | Paid |
|---|---|---|
| Worker size | "Worker size (uncompressed) \| 64 MiB \| 64 MiB". "There is no compressed size limit. Only the uncompressed bundle size counts." | same |
| Startup | "1 second" (global scope parse+execute) | same |
| CPU per HTTP request | "10 ms" | "5 min (default: 30 seconds)". Set with `limits.cpu_ms`, max 300,000 |
| Memory | "Memory per isolate \| 128 MB" | same |
| Subrequests | "50" | "10,000 (up to 10M)" |
| Simultaneous open connections | "6" | "6" |
| Env vars | 64 per Worker, 5 KB each | 128 per Worker, 5 KB each |
| Workers per account | 100 | 500 |
| Static asset files per version | 20,000 | 100,000 (25 MiB each) |
| Module count | no limit stated (**UNVERIFIED**) | |
| HTTP duration | "There is no hard limit on duration for HTTP-triggered Workers." | same |

Note: these numbers differ from older figures still quoted around the web (3/10 MB compressed, 400 ms startup). The current page lists 64 MiB uncompressed and a 1 s startup.

## 7. Isolate model, state, background work, streaming

- "isolates are not necessarily long-lived". An isolate "may be spun down and evicted". "A single instance of the runtime can run hundreds or thousands of isolates."
  "Cloudflare recommends you do not use or mutate global state".
  https://developers.cloudflare.com/workers/reference/how-workers-works/ (as of 2026-09-18)
- "Workers reuse isolates across requests. A variable set during one request is still present during the next." Request-scoped data should never live in module-level variables.
  https://developers.cloudflare.com/workers/best-practices/workers-best-practices/ (as of 2026-11-28)
  Global caches are therefore best-effort only. Durable state belongs in KV, D1, Durable Objects or R2. The MCP transport page says to keep persistent data in "a Durable Object, D1, KV, or R2".
- `ctx.waitUntil()`: "can extend execution for up to 30 seconds after the response is sent". "If any Promises have not settled after 30 seconds, they are canceled." For longer work, use Queues.
  https://developers.cloudflare.com/workers/runtime-apis/context/ (as of 2026-11-18)
- Client disconnect: "When the client disconnects or the response is complete, tasks associated with that request may be canceled." limits page
- Streaming: "A Worker that is still streaming a response body remains active." The page does not mention SSE. Cloudflare enforces no response body size limit.
- Cron Triggers and Queue consumers: 15 min wall time. CPU is 5 min max on Paid and 10 ms on Free. Durable Objects: "No hard limit while the caller stays connected". DO alarms: 15 min.
- MCP on Workers: "Use `createMcpHandler` to create an MCP server that handles Streamable HTTP transport". "The stateless handler has no MCP session".
  The old SSE transport "has been deprecated in favor of Streamable HTTP". `McpAgent` is marked deprecated.
  Persisted data should be keyed "by the authenticated user rather than an MCP session ID".
  https://developers.cloudflare.com/agents/model-context-protocol/transport/ (as of 2026-10-27)
- What this means for mext: a long SSE / Streamable HTTP response is fine on duration, because there is no wall limit while the client stays connected.
  CPU time still counts against the CPU limit. Each request may land on a different isolate, so in-memory session or task stores do not work. Use a DO for sessions and long-running tasks.

## 8. Local testing / CI without a Cloudflare account

- `/workers/testing/` (as of 2026-12-02): "For most projects, use the Workers Vitest integration for unit tests and the test server for integration tests."
  "Miniflare is not a hardened sandbox".
- Vitest: the package is now **`@cloudflare/vitest-plugin`**, a Vite plugin `cloudflareTest({ wrangler: { configPath } })`. It "runs tests in a local Workers runtime using Miniflare".
  The docs mention running "without Cloudflare credentials or remote usage charges" in CI. Users of `@cloudflare/vitest-pool-workers` should follow the migration guide.
  `exports.default.fetch()` comes from `cloudflare:workers`.
  https://developers.cloudflare.com/workers/testing/vitest-integration/ (as of 2026-12-02)
- Integration: `createTestHarness()` is "a Wrangler API for integration testing from any Node.js test runner". It "Runs your project's production build".
  It replaces `unstable_startWorker()` (deprecated; changelog 2026-07-21) and `unstable_dev`.
  https://developers.cloudflare.com/workers/testing/test-server/ (as of 2026-12-02), https://developers.cloudflare.com/changelog/post/2026-07-21-integration-test-harness/
- `wrangler dev`: by default it runs "in a local `workerd` process" via Miniflare. `--remote` is "(Legacy)".
  `--local` disables all remote binding connections, which is useful when "offline or not logged in".
  https://developers.cloudflare.com/workers/development-testing/ (as of 2026-11-30)
- Miniflare "uses a local `workerd` process to implement Workers runtime APIs", and it has a programmatic API.
  https://developers.cloudflare.com/workers/testing/miniflare/ (as of 2026-10-18)
- Recommendation for mext CI, which has no account or login:
  - Fastest smoke test: Miniflare directly, or `wrangler dev --local`. Load `.mext/handler.js` as a module worker with the same compat date and flags, then POST an MCP request.
  - Alternatives: `createTestHarness()` from a Node test runner, or the `@cloudflare/vitest-plugin`.
  - None of these needs a login when no remote bindings are configured.
  - The raw `workerd` binary with a capnp config is possible but lower-level. **UNVERIFIED:** I found no current doc that recommends it for CI.
