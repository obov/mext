/** ctx.app: 프로세스당 1회 생성되는 의존성 (여기서는 메모리 저장소) */
export interface Note {
  id: string
  title: string
  owner: string
}

export interface NotesStore {
  list(): Note[]
  /** 없는 ID 도 성공 (멱등) */
  remove(id: string): void
}

export function createNotesStore(): NotesStore {
  const notes = new Map<string, Note>(
    [
      { id: "n1", title: "Quarterly plan", owner: "demo-user" },
      { id: "n2", title: "Release checklist", owner: "demo-user" },
      { id: "n3", title: "Retro notes", owner: "someone-else" },
    ].map((n) => [n.id, n]),
  )
  return {
    list: () => [...notes.values()],
    remove: (id) => void notes.delete(id),
  }
}

declare module "@obov/mext" {
  interface MextApp {
    notes: NotesStore
  }
}
