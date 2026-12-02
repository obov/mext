# @obov/mext

File-based CLI + MCP framework. Write a command file under `commands/` and the same command is exposed as a CLI command and as an MCP server tool (Streamable HTTP and stdio, MCP 2026-07-28).
The name is MCP + Next: Next.js-style file-based routing with a `dev` → `build` → `start` lifecycle.

Full documentation (Korean): [github.com/obov/mext](https://github.com/obov/mext#readme). Specifications: [specs/](https://github.com/obov/mext/tree/main/specs).

## Install

```bash
npm install @obov/mext zod        # Node >= 22.18 or Bun >= 1.4
npm install -D rolldown           # optional peer: mext build and view (ui) bundles
```

## Quick start

```ts
// commands/users/get.ts  →  command ID users.get, CLI `users get`
import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Get a user by ID",
  input: z.object({ id: z.string() }),
  readOnly: true,
  positional: ["id"],
  execute: ({ id }) => ({ id, name: "Ada" }),
})
```

```bash
npx mext run users get usr_123 --json   # run locally
npx mext dev                            # dev MCP server with file watching: POST http://127.0.0.1:3100/mcp
npx mext build && npx mext start        # production server from .mext/ (no TypeScript at runtime)
```

## What it covers

- MCP server (Streamable HTTP, stdio): tools, resources, prompts, tasks, auth, approvals, audit
- Local and remote CLI, plus a generated customer CLI (`cli` config)
- Typed client (`@obov/mext/client`) and a versioned HTTP API with OpenAPI (`api` config)
- MCP Apps: tool views (`ui`), with an inspector (`mext inspect`)
- Client plugin bundles: `mext build --target openai | claude | all` and `mext test`

Examples: [examples/](https://github.com/obov/mext/tree/main/examples). Changes: [CHANGELOG.md](https://github.com/obov/mext/blob/main/packages/mext/CHANGELOG.md).

## License

[MIT](./LICENSE)
