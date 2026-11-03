import { issueToken } from "./token.ts"

// npm run token -- [scope ...]   개발용 토큰 발급 → MEXT_TOKEN · Authorization: Bearer
const scopes = process.argv.slice(2)
const scope = scopes.length > 0 ? scopes.join(" ") : "notes:read notes:write"
process.stdout.write(`${issueToken({ sub: process.env.AUTH_USER ?? "demo-user", scope })}\n`)
