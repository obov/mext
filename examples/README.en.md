# examples

[한국어](README.md)

Fourteen examples. Each folder's README has the full walkthrough (CLI, remote, MCP, build).

## Setup (repo root, once)

```bash
npm install
npm run build        # builds the dist bin used by npx mext. Without it, use npm run mext -- … instead of npx mext …
```

Requires Node >= 22.18.

## Quick run

```bash
cd examples/01-minimal
npx mext run greet Ada                          # message  Hello, Ada.

cd ../02-namespaces
npx mext run help
npx mext run users list --json

cd ../03-auth-confirm
npx mext run whoami                             # local principal (scopes *)
npx mext run notes delete n1 --yes

cd ../04-long-running
npx mext run report --steps 3 --delay-ms 200    # progress on stderr, Ctrl-C cancels

cd ../05-local-bin
npx mext run check samples/messy.md             # CommandError + cli.errors (exit 3)

cd ../06-resources
npx mext run articles search deploy --json      # resources and prompts are MCP-only (see curl in the README)

cd ../07-stateful
npx mext run deploy staging                     # local = synchronous. Server + tasks-capable client = task

cd ../08-actions
npm run demo                                    # server (port 3210) + the mext inspect web UI. Switch callers on the page
```

## Run as a server (remote CLI, MCP)

```bash
npx mext dev                                    # terminal 1: http://127.0.0.1:3100/mcp
npx mext run --url http://127.0.0.1:3100/mcp greet Ada   # terminal 2
```

Production build: `npx mext build` → `npx mext start` (output in `.mext/`, not committed).

## Index

| Example | What it shows |
| --- | --- |
| [01-minimal](01-minimal/README.md) | One command file, no config, CLI + MCP |
| [02-namespaces](02-namespaces/README.md) | Folders as namespaces, aliases, 3-level help |
| [03-auth-confirm](03-auth-confirm/README.md) | auth, scopes, destructive confirmation, OAuth login, customer CLI (needs `npm run auth-server`) |
| [04-long-running](04-long-running/README.md) | progress, cancellation, instrumentation.ts |
| [05-local-bin](05-local-bin/README.md) | local bin (`cli.local`), files on the user's machine, CommandError, cli.errors, `mcp serve` |
| [06-resources](06-resources/README.md) | resources, prompts, completion, `tools: "command"` (outputSchema). Stateless |
| [07-stateful](07-stateful/README.md) | `state: memoryState()`, tasks, subscriptions/listen, URL-mode `ctx.ask`, routes |
| [08-actions](08-actions/README.md) | caller (`ctx.caller`), `expose`, `authorize`, approval (`needsApproval`), audit, typed client, `mext inspect` demo (`npm run demo`). README in Korean |
| [09-http-api](09-http-api/README.md) | versioned HTTP API (`api`), cookie session, version files (`versions/v1`), OpenAPI, typed client HTTP mode, `@obov/mext/action` web app. README in Korean |
| [10-apps](10-apps/README.md) | MCP Apps views (`ui`), view-only command (`authorize`), domain-state approval, official MCP Inspector `--app-info`. README in Korean |
| [11-todo-app](11-todo-app/README.md) | MCP Apps host measurement: todo view, two view-only commands, `needsApproval` path, audit NDJSON, request-log proxy, test levels L1 to L4. README in Korean |
| [12-skills-plugin](12-skills-plugin/README.md) | Plugin-only project (no `commands/`): one Agent Skill as a ChatGPT and Claude plugin, `skills.exclude`, upload ZIP. README in Korean |
| [13-events](13-events/README.md) | MCP Events in production shape: shared SQLite store (reference implementation), `ctx.emit(definition)`, out-of-request publish (`createPublisher`), subscription filters, receive permission, external representation, `mext test --target openai` events step. README in Korean |
| [14-workers](14-workers/README.md) | Cloudflare Workers deployment: `.mext/handler.js` as the wrangler `main`, `nodejs_compat`, auth, `server.publicUrl` from env, two-round `ctx.ask` (`MEXT_SECRET`), behaviour and limits of unsupported features. README in Korean |

The per-example READMEs are in Korean.
