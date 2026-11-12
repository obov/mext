import { randomBytes } from "node:crypto"

/** ctx.app: 프로세스당 1회 생성되는 의존성. 여기서는 메모리 저장소 (서버를 다시 띄우면 처음 상태) */
export interface Note {
  id: string
  title: string
  content: string
  tags: string[]
  status: "draft" | "published"
  author: string
}

export interface Notes {
  list(): Note[]
  get(id: string): Note | undefined
  create(fields: Pick<Note, "title" | "content" | "tags" | "author">): Note
}

const SEED: Note[] = [
  { id: "n1", title: "Welcome", content: "Notes from the HTTP API example.", tags: ["intro"], status: "published", author: "ada" },
  { id: "n2", title: "Draft plan", content: "Version the API before the mobile app ships.", tags: [], status: "draft", author: "ada" },
]

export function createNotes(): Notes {
  const notes = new Map<string, Note>(SEED.map((note) => [note.id, { ...note, tags: [...note.tags] }]))
  let next = SEED.length + 1
  return {
    list: () => [...notes.values()],
    get: (id) => notes.get(id),
    create(fields) {
      const note: Note = { id: `n${next++}`, status: "draft", ...fields }
      notes.set(note.id, note)
      return note
    },
  }
}

/**
 * 쿠키 세션 (메모리). 실제 서비스 = Better Auth 등 (로그인 · 갱신 · 만료). mext 는 세션을 Principal 로 바꾸는 api.auth 만 쓴다.
 * mext.config.ts (api.auth) 와 routes/ (login · logout) 가 같은 Map 을 쓴다
 */
export const SESSION_COOKIE = "sid"

export interface Session {
  user: string
  role: "editor" | "reader"
}

const USERS: Record<string, Session["role"]> = { ada: "editor", rin: "reader" }
const sessions = new Map<string, Session>()

export function login(user: string): string | undefined {
  const role = USERS[user]
  if (role === undefined) return undefined
  const sid = randomBytes(16).toString("base64url")
  sessions.set(sid, { user, role })
  return sid
}

export function logout(sid: string | undefined): void {
  if (sid !== undefined) sessions.delete(sid)
}

export function sessionOf(cookie: string | null | undefined): { sid: string; session: Session } | undefined {
  const sid = cookie
    ?.split(";")
    .map((part) => part.trim().split("="))
    .find(([name]) => name === SESSION_COOKIE)?.[1]
  const session = sid === undefined ? undefined : sessions.get(sid)
  return sid !== undefined && session !== undefined ? { sid, session } : undefined
}

declare module "@obov/mext" {
  interface MextApp {
    notes: Notes
  }
}
