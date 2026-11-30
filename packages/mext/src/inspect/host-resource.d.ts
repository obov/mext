// host-resource.js 의 타입 (테스트 · 타입 검사용. 런타임 = 브라우저 번들 · Node 그대로)

export declare const HOST_RESOURCE_SCHEME: "host-resource://"
export declare const RESOURCE_META_KEY: "openai/resource"
export declare const HOST_RESOURCE_METHODS: readonly string[]
export declare const HOST_RESOURCE_MAX_BYTES: number

export interface HostFile {
  uri: string
  name: string
  mimeType?: string
  bytes: Uint8Array
  version: number
  subscribed: boolean
  writes: number
}

export interface JsonRpcMessage {
  jsonrpc?: "2.0"
  id?: string | number
  method?: string
  params?: Record<string, unknown>
  result?: Record<string, unknown>
  error?: { code: number; message: string }
}

export declare function createHostFile(options: { name: string; bytes: ArrayBuffer | Uint8Array; mimeType?: string; n?: number }): HostFile
export declare function fileInput(file: HostFile): { file: { name: string; resourceUri: string } }
export declare function etagOf(file: HostFile): string
export declare function isHostResourceRequest(message: unknown): boolean
export declare function handleHostResource(file: HostFile | undefined, message: JsonRpcMessage): { response: JsonRpcMessage; notification?: JsonRpcMessage; problem?: string }
