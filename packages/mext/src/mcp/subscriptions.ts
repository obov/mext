import type { McpServer, ServerEventBus } from "@modelcontextprotocol/server"
import { assertResourceUri } from "../invoke.ts"
import { hasScope, type Principal } from "../principal.ts"
import { matchResource, resourceEntries, type ResourceSet } from "../resource.ts"
import { STATE_KEY_PREFIX, type MextState } from "../state.ts"

/**
 * subscriptions/listen (§12.5).
 * D5: SDK 2.4.0 은 listen 을 transport 진입점에서 처리한다 (HTTP createMcpHandler 의 listen router · stdio serveStdio 의
 * StdioListenRouter: ack 먼저 · subscription id 표시 · 15초 keepalive · notifications/cancelled · 종료 result).
 * SDK 의 ack 범위 = 서버 capability 만 → mext 는 요청을 SDK 에 넘기기 전에 notifications 를 허용 부분으로 줄이고 (narrowListenRequest),
 * 갱신 이벤트를 공급한다 (HTTP = SDK ServerEventBus, stdio = 연결 인스턴스의 notifications/resources/updated)
 */

/** bus 채널. 메시지 = JSON { uri } */
export const RESOURCE_UPDATED_CHANNEL = `${STATE_KEY_PREFIX}resource-updated`

export interface SubscriptionOptions {
  state?: MextState | undefined
  resources?: ResourceSet | undefined
}

/** capability resources.subscribe 조건 (§12.5): state 설정 + subscribe: true 자원 */
export function subscribable(options: SubscriptionOptions): boolean {
  return options.state !== undefined && options.resources !== undefined && resourceEntries(options.resources).some((e) => e.subscribe)
}

/** 구독 가능한 URI: state 설정 + 매칭 자원 (고정 우선 · 템플릿, read 와 같은 매칭) 이 subscribe: true + scopes 보유 */
export function subscriptionPermitted(options: SubscriptionOptions, principal: Principal, uri: string): boolean {
  if (options.state === undefined || options.resources === undefined) return false
  const entry = matchResource(options.resources, uri)?.entry
  return entry !== undefined && entry.subscribe && entry.scopes.every((s) => hasScope(principal, s))
}

const LIST_CHANGED_KEYS = ["toolsListChanged", "promptsListChanged", "resourcesListChanged"] as const

/**
 * subscriptions/listen 요청이면 params.notifications 를 허용 부분으로 바꾼 사본, 아니면 undefined.
 * listChanged 3종 = 제외 (목록은 빌드 시 고정), resourceSubscriptions = subscriptionPermitted 통과분 (중복 제거, 요청 순서).
 * notifications 형식이 틀리면 그대로 (SDK 가 -32602)
 */
export function narrowListenRequest(body: unknown, options: SubscriptionOptions, principal: Principal): unknown {
  if (!isRecord(body) || body.method !== "subscriptions/listen" || !isRecord(body.params)) return undefined
  const filter = body.params.notifications
  if (!isRecord(filter)) return undefined
  const uris = filter.resourceSubscriptions
  if (uris !== undefined && !(Array.isArray(uris) && uris.every((u) => typeof u === "string"))) return undefined
  if (LIST_CHANGED_KEYS.some((k) => filter[k] !== undefined && typeof filter[k] !== "boolean")) return undefined
  const permitted = [...new Set((uris ?? []) as string[])].filter((uri) => subscriptionPermitted(options, principal, uri))
  return {
    ...body,
    params: { ...body.params, notifications: permitted.length > 0 ? { resourceSubscriptions: permitted } : {} },
  }
}

/* ---------------------------------------------------------------- 갱신 전달 (ctx.resourceUpdated) */

export interface ResourceUpdates {
  /** 갱신 발행. bus 있음 = 채널로 모든 인스턴스, 없음 = 같은 프로세스 리스너. bus 오류 = stderr 1줄 (거부하지 않음) */
  publish(uri: string): Promise<void>
  /** 이 프로세스의 수신. 반환 = 해제. bus 구독 실패 = onerror */
  listen(listener: (uri: string) => void, onerror?: (error: Error) => void): () => void
}

const hubs = new WeakMap<MextState, ResourceUpdates>()

/** state 별 갱신 허브 (같은 state = 같은 허브. HTTP · route · stdio 가 공유). state 없음 = undefined */
export function resourceUpdates(state: MextState | undefined): ResourceUpdates | undefined {
  if (state === undefined) return undefined
  let hub = hubs.get(state)
  if (!hub) hubs.set(state, (hub = createHub(state)))
  return hub
}

/** ctx.resourceUpdated 구현. state 없음 = no-op. uri 가 문자열 아님 = TypeError (핸들러 버그) */
export function resourceUpdatedFn(state: MextState | undefined): (uri: string) => Promise<void> {
  const hub = resourceUpdates(state)
  return async (uri) => {
    assertResourceUri(uri)
    await hub?.publish(uri)
  }
}

function createHub(state: MextState): ResourceUpdates {
  const listeners = new Set<(uri: string) => void>()
  const bus = state.bus
  let unsubscribe: Promise<(() => Promise<void>) | undefined> | undefined

  const deliver = (uri: string): void => {
    for (const listener of [...listeners]) {
      try {
        listener(uri)
      } catch {
        // 수신자 예외는 발행자 · 다른 수신자에 전파하지 않는다
      }
    }
  }
  const onMessage = (message: string): void => {
    let uri: unknown
    try {
      uri = (JSON.parse(message) as { uri?: unknown } | null)?.uri
    } catch {
      return
    }
    if (typeof uri === "string") deliver(uri)
  }

  return {
    async publish(uri) {
      if (!bus) return deliver(uri)
      try {
        await bus.publish(RESOURCE_UPDATED_CHANNEL, JSON.stringify({ uri }))
      } catch (error) {
        process.stderr.write(`mext: resourceUpdated ${uri}: bus publish failed: ${error instanceof Error ? error.message : String(error)}\n`)
      }
    },
    listen(listener, onerror) {
      listeners.add(listener)
      if (bus && unsubscribe === undefined) {
        unsubscribe = Promise.resolve()
          .then(() => bus.subscribe(RESOURCE_UPDATED_CHANNEL, onMessage))
          .catch((error: unknown) => {
            unsubscribe = undefined
            onerror?.(error instanceof Error ? error : new Error(String(error)))
            return undefined
          })
      }
      return () => {
        if (!listeners.delete(listener) || listeners.size > 0 || unsubscribe === undefined) return
        const pending = unsubscribe
        unsubscribe = undefined
        void pending.then((off) => off?.()).catch((error: unknown) => onerror?.(error instanceof Error ? error : new Error(String(error))))
      }
    },
  }
}

/* ---------------------------------------------------------------- 서버 인스턴스 · 진입점 연결 */

export interface InstallSubscriptionOptions extends SubscriptionOptions {
  /** 2025 레거시 = resources/subscribe 미구현이므로 선언하지 않는다 */
  era: "modern" | "legacy"
  /** stdio = 연결 인스턴스가 갱신을 notifications/resources/updated 로 보낸다 (SDK StdioListenRouter 가 구독별로 표시) */
  deliver: boolean
  onerror?: (error: Error) => void
}

/**
 * McpServer 에 resources.subscribe capability (조건 충족 · 2026-07-28 만) 선언 + (stdio) 갱신 전달.
 * installResourceHandlers 뒤 · transport 연결 전에 호출
 */
export function installSubscriptions(server: McpServer, options: InstallSubscriptionOptions): void {
  if (options.era !== "modern" || !subscribable(options)) return
  const inner = server.server
  inner.registerCapabilities({ resources: { subscribe: true, listChanged: false } })
  if (!options.deliver) return
  const unlisten = resourceUpdates(options.state)!.listen((uri) => {
    void inner.sendResourceUpdated({ uri }).catch(() => {})
  }, options.onerror)
  const previous = inner.onclose
  inner.onclose = () => {
    unlisten()
    previous?.()
  }
}

/** HTTP: 허브 → SDK listen router 의 bus. 반환 = 해제. 조건 미충족 = 연결 없음 */
export function bridgeResourceUpdates(
  bus: ServerEventBus,
  options: SubscriptionOptions & { onerror?: (error: Error) => void },
): () => void {
  if (!subscribable(options)) return () => {}
  return resourceUpdates(options.state)!.listen((uri) => bus.publish({ kind: "resource_updated", uri }), options.onerror)
}

/**
 * 응답 본문을 감싸 소비자가 끝까지 읽었을 때 resolve 하는 done (서버 종료 시 완료 result 전달 대기).
 * highWaterMark 0 = 소비자가 읽을 때만 원본을 읽는다
 */
export function trackBody(response: Response): { response: Response; done: Promise<void> } {
  const body = response.body
  if (body === null) return { response, done: Promise.resolve() }
  const reader = body.getReader()
  let finish!: () => void
  const done = new Promise<void>((resolve) => {
    finish = resolve
  })
  const tracked = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const chunk = await reader.read()
          if (chunk.done) {
            controller.close()
            finish()
          } else controller.enqueue(chunk.value)
        } catch (error) {
          controller.error(error)
          finish()
        }
      },
      cancel(reason) {
        finish()
        return reader.cancel(reason)
      },
    },
    { highWaterMark: 0 },
  )
  return { response: new Response(tracked, { status: response.status, statusText: response.statusText, headers: response.headers }), done }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
