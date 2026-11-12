import { join } from "node:path"

// GET /app = web/main.ts 를 브라우저용으로 번들한 스크립트 (요청 시 rolldown, 프로세스당 1회).
// 데모용. 실제 서비스 = 웹 앱 빌드 도구 (Vite 등) 가 같은 import (@obov/mext/client · @obov/mext/action) 를 번들한다
let bundle: Promise<string> | undefined

export async function GET(): Promise<Response> {
  bundle ??= build()
  try {
    return new Response(await bundle, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" } })
  } catch (error) {
    bundle = undefined
    return new Response(`console.error(${JSON.stringify(`web/main.ts: ${error instanceof Error ? error.message : "build failed"}`)})`, {
      status: 500,
      headers: { "Content-Type": "text/javascript; charset=utf-8" },
    })
  }
}

async function build(): Promise<string> {
  const { rolldown } = await import("rolldown")
  const bundler = await rolldown({
    input: join(process.cwd(), "web/main.ts"),
    platform: "browser",
    // 이 저장소 = @obov/mext 원본 (.ts). 도입 프로젝트 = 이 줄 없이 npm 패키지 (dist)
    resolve: { conditionNames: ["src", "browser", "import", "default"] },
    transform: { define: { "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "development") } },
    logLevel: "silent",
  })
  const { output } = await bundler.generate({ format: "esm" })
  await bundler.close()
  return output[0].code
}
