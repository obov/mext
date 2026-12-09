# MCP Registry server.json schema (fixture)

Official schema for `server.json`, kept as a test fixture (specs/extensions.md §5.5). Not read at runtime.

```text
file      server.schema.2025-12-11.json
source    https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json
repo      https://github.com/modelcontextprotocol/registry  docs/reference/server-json/CHANGELOG.md (latest dated entry = 2025-12-11)
version   2025-12-11 (stable; the "Draft" section of the changelog is unreleased and not followed)
fetched   2026-12-10
sha256    3fba09590c99f61735d234822279f4223fab9e300c0a81e81c91ab62a4114de0
```

To upgrade: fetch the new dated schema, replace the file, update this note, and update packages/mext/src/targets/registry.ts
(`REGISTRY_SCHEMA_URL` · rules) and specs/extensions.md §5.5 together. tests/target-registry.test.ts compares the code's rules with this file.
