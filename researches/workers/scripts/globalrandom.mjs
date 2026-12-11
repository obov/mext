import { randomBytes, randomUUID } from "node:crypto"
const KEY = randomBytes(32)
const S = `x.${randomUUID()}`
export default { async fetch() { return new Response(`ok ${KEY.length} ${S.length}`) } }
