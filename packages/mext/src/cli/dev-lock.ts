import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

/** .mext/dev/lock 내용. url = listen 전에는 null */
export interface DevLock {
  pid: number
  url: string | null
  startedAt: string
}

/** <cwd>/.mext/dev/lock */
export function devLockPath(cwd: string): string {
  return join(resolve(cwd), ".mext", "dev", "lock")
}

/** 살아 있는 mext dev 의 잠금. 없음 · 죽은 pid · 읽을 수 없음 = undefined */
export function readDevLock(cwd: string): DevLock | undefined {
  const lock = parseLock(devLockPath(cwd))
  return lock && pidAlive(lock.pid) ? lock : undefined
}

/**
 * 잠금 획득 (O_EXCL 생성). 이미 살아 있는 다른 프로세스의 잠금 = { running }.
 * 죽은 pid · 깨진 파일 = 오래된 잠금으로 보고 교체
 */
export function acquireDevLock(cwd: string, url: string | null = null): { acquired: DevLock } | { running: DevLock } {
  const path = devLockPath(cwd)
  mkdirSync(dirname(path), { recursive: true })
  const lock: DevLock = { pid: process.pid, url, startedAt: new Date().toISOString() }
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(path, `${JSON.stringify(lock)}\n`, { flag: "wx" })
      return { acquired: lock }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 3) throw error
    }
    const existing = parseLock(path)
    if (existing && existing.pid !== process.pid && pidAlive(existing.pid)) return { running: existing }
    rmSync(path, { force: true })
  }
}

/** 획득한 잠금의 url 갱신 (임시 파일 rename) */
export function updateDevLock(cwd: string, lock: DevLock): void {
  const path = devLockPath(cwd)
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(lock)}\n`)
  renameSync(tmp, path)
}

/** 이 프로세스의 잠금이면 삭제 (동기. process exit 처리기에서도 호출) */
export function releaseDevLock(cwd: string): void {
  const path = devLockPath(cwd)
  if (parseLock(path)?.pid === process.pid) rmSync(path, { force: true })
}

function parseLock(path: string): DevLock | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<DevLock>
    if (typeof value.pid !== "number") return undefined
    return { pid: value.pid, url: typeof value.url === "string" ? value.url : null, startedAt: String(value.startedAt ?? "") }
  } catch {
    return undefined
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}
