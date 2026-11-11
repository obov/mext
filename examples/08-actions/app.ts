import type { AuditEvent } from "@obov/mext"

/** ctx.app: 프로세스당 1회 생성되는 의존성. 여기서는 메모리 저장소 (서버를 다시 띄우면 처음 상태) */
export interface Post {
  id: string
  title: string
  body: string
  status: "draft" | "published"
  /** 만든 행위자 (ctx.caller.actor.id). 행위자 미지정 = 주체 ID */
  author: string
  /** 검토한 편집자. null = 아직 검토 전 (게시할 수 없다) */
  reviewedBy: string | null
}

export interface Studio {
  posts: {
    list(): Post[]
    get(id: string): Post | undefined
    create(fields: Pick<Post, "title" | "body" | "author">): Post
    remove(id: string): boolean
  }
  /** audit.sink 가 받은 이벤트 (최근 100건). 실제 서비스 = DB 의 감사 테이블 */
  audit: {
    record(event: AuditEvent): void
    recent(limit: number): AuditEvent[]
  }
}

const SEED: Post[] = [
  { id: "p1", title: "Launch notes", body: "What ships this week.", status: "draft", author: "ada", reviewedBy: "ada" },
  { id: "p2", title: "Pricing update", body: "Draft numbers. Not reviewed yet.", status: "draft", author: "ivy", reviewedBy: null },
  { id: "p3", title: "Welcome", body: "Hello from the studio.", status: "published", author: "ada", reviewedBy: "ada" },
]

export function createStudio(): Studio {
  const posts = new Map<string, Post>(SEED.map((post) => [post.id, { ...post }]))
  const events: AuditEvent[] = []
  let next = SEED.length + 1
  return {
    posts: {
      list: () => [...posts.values()],
      get: (id) => posts.get(id),
      create(fields) {
        const post: Post = { id: `p${next++}`, status: "draft", reviewedBy: null, ...fields }
        posts.set(post.id, post)
        return post
      },
      remove: (id) => posts.delete(id),
    },
    audit: {
      record(event) {
        events.push(event)
        if (events.length > 100) events.shift()
      },
      recent: (limit) => events.slice(-limit).reverse(),
    },
  }
}

declare module "@obov/mext" {
  interface MextApp {
    studio: Studio
  }
}
