# examples

[한국어](README.md)

Five examples. Each folder's README has the full walkthrough (CLI, remote, MCP, build).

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

The per-example READMEs are in Korean.
