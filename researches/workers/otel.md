# Workers: OpenTelemetry span (instrumentation.ts) 내보내기 조사 (MYA-354)

조사일 2026-12-12. 기준 mext origin/main `2950696` (0.18.0). workerd 1.20261209.1, compat date 2026-12-09 · 2025-04-01.
제품 코드 (packages/) 와 저장소 package.json 은 바꾸지 않았다. 후보는 임시 폴더에 설치한 패키지의 dist · .mext/handler.js 를
고쳐서 시험했다. 재현 스크립트는 `scripts/otel-poc.mjs` 이다.

## 1. 결론

| 항목 | 판정 |
| -- | -- |
| 지원 가능 여부 | 가능. mext span (`mext.command <id>`) 이 workerd 에서 만들어지고, 로컬 수신 서버까지 내보내진다 (PoC B2 · B4 ~ B6 · A1 · L1) |
| 지금 span 이 없는 원인 | `instrumentation.ts:147-165` 의 `import(OTEL_API)` 가 변수 specifier 다. esbuild (wrangler) 가 따라가지 못해 번들에 없고, 실행 시 import 가 실패한다. 실패는 삼켜지고 no-op 이 된다 (S0) |
| 권장 방식 | (b) mext build 가 handler.js 모듈 표에 `"@opentelemetry/api": () => import("@opentelemetry/api")` 를 넣는다. 조건은 도입 프로젝트에서 그 패키지가 해석될 때만이다. loadBuild 는 표 항목을 `importOtel` 로 넘긴다. 깨는 변경은 없지만 계약 확장이 필요하다 (§3 (b) 세부 · §8) |
| 필수 제약 (도입 프로젝트 몫) | 요청 끝에 `ctx.waitUntil(provider.forceFlush())` 가 필요하다. 없으면 Simple · Batch 프로세서 모두 span 0건이다 (B1 · B3) |
| 선택 제약 | 핸들러 안에서 앱이 만든 span 을 mext span 아래에 두려면 context manager 가 필요하다. `AsyncLocalStorageContextManager` (nodejs_compat) 로 동작을 확인했다 (B5). 없으면 새 trace 의 root 가 된다 (B4) |
| (c) Workers 내장 tracing | 보완 수단이다. 대체는 아니다. 플랫폼 자동 span (fetch · 바인딩) 은 mext 변경 없이 켤 수 있다. 하지만 API 가 `@opentelemetry/api` 가 아니고, traceparent 전파가 없다. 로컬 workerd 에서는 no-op 이다 (C1) |

## 2. 원인 (S0)

- `instrumentation.ts` 의 `defaultOtel()` 은 `resolveOtel(() => import(OTEL_API))` 를 호출한다. `OTEL_API` 는 상수 변수이고, R5 = 선택 peer 를 번들러가 포함하지 않게 하려는 의도다.
  - tsc 출력: `import(__rewriteRelativeImportExtension(OTEL_API))`
  - esbuild 는 이 식을 해석하지 않고 그대로 둔다. 번들에서는 `OTEL_API = "@opentelemetry/api"` 와 런타임 `import(...)` 로 남는다.
- workerd 모듈 레지스트리에는 번들 1개뿐이다 → `import("@opentelemetry/api")` 실패 → `resolveOtel` 의 catch → `otel` 없음 → span 없음.
  오류 로그는 남지 않는다 (S0 log = register 만).
- `register()` 는 정상 실행된다. 도입 프로젝트의 `instrumentation.ts` 는 모듈 표 (`instrumentation.js`) 로 번들된다.
  SDK provider 등록까지는 되지만 mext 가 api 를 얻지 못한다.
- `loadBuild` (start.ts:241) 는 `loadInstrumentation(source)` 만 부른다. `importOtel` 주입 경로 (`LoadInstrumentationOptions.importOtel`, 테스트용) 는 쓰이지 않는다.

## 3. 후보 비교

| 후보 | 방식 | PoC | 공개 API | 판단 |
| -- | -- | -- | -- | -- |
| (a) | `instrumentation.ts` 가 `export const otel = api` 를 넘기고, mext 가 쓴다 (`InstrumentationModule` 에 `otel?` 추가) | A1: span 2건 · 부모 = traceparent · 예외 이벤트 | 추가 (InstrumentationModule.otel) | 동작한다. 하지만 도입 프로젝트가 할 일이 하나 늘고 공개 계약이 생긴다. 내장 tracing 어댑터를 끼울 자리로는 쓸모가 있다 (§6) |
| (b) | build 가 handler.js 표에 정적 specifier 항목을 넣는다 (해석될 때만). loadBuild 가 `importOtel: modules["@opentelemetry/api"]` | B2 · B4 ~ B6: span 정상 | 깨는 변경 없음, 계약 확장 필요 (handler.js 모듈 표 키 · `LoadBuildOptions.modules` 의미 · `handlerJs` 인자) | **권장**. MYA-355 (UI 텍스트 모듈) 와 같은 표 경로다. Node · Bun · 폴더 URL 경로는 지금 그대로다 |
| (b') | mext 소스의 specifier 를 리터럴로 바꾼다 (`import("@opentelemetry/api")`) | L1: OTel 설치 = 동작. L2: 미설치 = **번들 실패** `Could not resolve "@opentelemetry/api"` | 없음 | 기각. 선택 peer 가 깨진다 (미설치 프로젝트의 wrangler 번들 실패) |
| (b) 무조건 | 해석 여부와 무관하게 표 항목을 넣는다 | B7: 미설치 = 번들 실패 (`.mext/handler.js:9:39`) | 없음 | 기각. 해석될 때만 넣어야 한다 (N1 = 항목 없음 = 지금 산출물, 번들 · 동작 정상) |
| (c) | Workers 내장 tracing (`observability.traces`, `cloudflare:workers` 의 `tracing`) | C1: API 는 있다. 로컬은 no-op (`isTraced: false`, id 0) | 없음 (자동 span) / 어댑터면 (a) 와 같음 | 보완. §6 |

### (b) 세부

- 표 항목 조건: build 시점에 도입 프로젝트 (cwd) 에서 `@opentelemetry/api` 가 해석될 때 (`createRequire(<cwd>/package.json).resolve` 등).
  해석되지 않으면 항목이 없고 지금 산출물과 같다 (N1).
- 계약 확장 (깨는 변경 없음, 공개 계약은 넓어진다):
  - spec §10.1 handler.js 계약 (specs/mext.md 의 "생성 형태", 1142행 부근) = 모듈 표 키는 manifest 모듈 경로다.
    bare 패키지 키 `"@opentelemetry/api"` 는 지금 계약 밖이므로 계약 문구를 넓혀야 한다.
  - `LoadBuildOptions.modules` (start.ts:80) = 공개 entry `@obov/mext/start` 의 `createFetchHandler` 인자다.
    지금 의미는 "manifest 의 모듈 경로 → import" 이고, 예약 키 (패키지 이름) 를 더하는 의미 확장이 된다.
  - `handlerJs(manifest, files)` (index.ts:236 공개 export) 는 cwd 를 받지 않는다.
    "해석될 때만" 판정을 하려면 선택 인자를 추가하거나 (additive), 호출자 (buildProject) 가 판정해 다른 경로로 넘겨야 한다.
- 같은 번들 안의 api 가 1개가 아니어도 된다. `@opentelemetry/api` 1.x 는 전역 심볼 (`Symbol.for("opentelemetry.js.api.1")`) 에 provider 를 둔다.
  그래서 instrumentation 이 등록한 provider 를 mext 쪽 api 가 본다 (B · L1 · A1 모두 같은 결과).
- Node (`mext start` · server.js · 예전 handler.js) 는 지금처럼 `defaultOtel()` (변수 specifier) 를 쓴다.
  새 handler.js 를 Node 에서 쓰면 표 항목 → 같은 패키지 → 결과가 같다.

## 4. exporter flush · 전역 범위

| 시나리오 | processor | 요청 끝 flush | 결과 |
| -- | -- | -- | -- |
| B1 | SimpleSpanProcessor | 없음 | span 0건 (export fetch 가 요청 종료와 함께 끊긴다, 오류 로그 없음) |
| B2 | SimpleSpanProcessor | `ctx.waitUntil(provider.forceFlush())` | 2건 |
| B3 | BatchSpanProcessor | 없음 | 0건 (타이머 export 가 요청 밖이라 오지 않는다) |
| B4 | BatchSpanProcessor | 있음 | 4건 (nested 포함) |
| B6 | BatchSpanProcessor + `@opentelemetry/exporter-trace-otlp-http@0.223.2` | 있음 | 2건 (OTLP/JSON `/v1/traces`, workerd 에서 fetch 전송 동작) |

- `register()` 의 실행 시점: 첫 요청 안 (`createFetchHandler` 의 init → `loadBuild`) 이다. 전역 범위가 아니므로 provider · 타이머 생성이 허용된다 (B3 · B4 에서 오류 없음).
  instrumentation.ts 최상위 (모듈 평가) 도 표의 동적 import 라 첫 요청 안에서 평가된다.
  최상위에서 I/O · 난수 · 타이머를 쓰지 않는 것은 다른 사용자 모듈과 같은 규칙이다 (docs-facts.md).
- flush 를 넣는 자리:
  1. 지금 가능 (PoC 방식): 도입 프로젝트가 Worker main 을 래퍼로 둔다. `.mext/handler.js` 와 `.mext/instrumentation.js` 를 import 한다.
     `handler.fetch(request, env, ctx)` 뒤에 `ctx.waitUntil(flush())` 를 부른다.
     같은 `.mext/instrumentation.js` 를 import 해야 handler.js 표와 같은 모듈 인스턴스 (같은 provider) 가 된다.
     원본 `instrumentation.ts` 를 import 하면 다른 인스턴스가 된다.
  2. mext 후속 (선택): `createFetchHandler` 가 응답 뒤 `findWaitUntil(rest)` (호출 start.ts:190, 정의 start.ts:197-206) 로 flush 를 넘긴다.
     flush 대상을 얻는 방법은 둘이다. (i) `InstrumentationModule` 에 선택 export (예: `flush`) 를 추가한다 = 공개 계약.
     (ii) `otel.trace.getTracerProvider()` 의 delegate `forceFlush` 를 부른다 = 공개 API 없음이지만 SDK 내부 모양 (ProxyTracerProvider.getDelegate) 에 기댄다.
- 응답 뒤에 끝나는 span 은 래퍼 flush 가 놓칠 수 있다. 예: SSE progress 스트림, `taskExecution: "waitUntil"` 의 task 실행.
  waitUntil 30초 한도 안에서 task 끝에 flush 해야 한다 = 검증 전.

## 5. context · 전파

- traceparent: MCP `params._meta.traceparent` → mext 의 `propagation.extract` → span 부모 = 원격 span (`parent=remote`, 같은 traceId).
  도입 프로젝트가 `W3CTraceContextPropagator` 를 등록해야 한다 (register 안, Node 와 같다).
- 핸들러 안의 앱 span: context manager 가 없으면 `context.active()` = ROOT → 새 trace 의 root 가 된다 (B4 `app.child parent=root (new trace)`).
  `@opentelemetry/context-async-hooks` 의 `AsyncLocalStorageContextManager` 를 register 에서 켜면 부모 = `mext.command nested` (B5).
  nodejs_compat 의 `node:async_hooks` 로 동작하며, 두 compat date 모두 같은 결과다.
- MCP SDK 관찰 (범위 밖, 결과에 영향. 별도 항목 MYA-365): `@modelcontextprotocol/server` 2.5.0 은 `@opentelemetry/api` 를 dependencies 로 가진다.

  ```text
  $ npm view @modelcontextprotocol/server@2.5.0 dependencies
  { zod: '^4.2.0', '@opentelemetry/api': '~1.9.0', '@modelcontextprotocol/core': '2.5.0' }
  $ npm view @modelcontextprotocol/server time --json   (발췌)
  "2.4.0": "2026-10-23T18:20:13.773Z",
  "2.5.0": "2026-12-08T15:41:51.580Z"
  ```

  - 서버 옵션 `openTelemetry: true` 일 때 SDK 가 자체 span 을 만든다 (설치본 dist 의 `openTelemetryInstrumentation`, 기본 꺼짐).
  - 파급:
    - mext 의존 범위 `^2.4.0` → 새 설치는 2.5.0 → `@opentelemetry/api` 가 항상 설치 · 번들된다 (PoC 1차 실행, 고정 전에 확인).
    - 따라서 위 "미설치 → 번들 실패" (L2 · B7) 는 MCP SDK 를 2.4.x 로 고정한 프로젝트에만 해당한다.
    - "(b) 의 표 항목이 항상 생긴다" 는 npm hoisting 을 전제로 한다.
      pnpm 엄격 설치 등에서는 api 가 MCP SDK 의 간접 의존일 뿐이라 `createRequire(<cwd>).resolve` 가 실패할 수 있고, 그러면 항목이 없다 (span 없음, 번들은 정상).
  - PoC 는 재현을 위해 MCP SDK 를 저장소 lock 과 같은 2.4.0 으로 고정했다 (`overrides`).

## 6. (c) Workers 내장 tracing

공식 문서 근거:

- 자동 tracing: https://developers.cloudflare.com/workers/observability/traces/
  wrangler `observability.traces.enabled`, `head_sampling_rate`.
  fetch · 바인딩 · handler span 이 자동으로 생기며 mext 코드 변경이 필요 없다.
- custom span: https://developers.cloudflare.com/workers/observability/traces/custom-spans/
  `import { tracing } from "cloudflare:workers"` 또는 `ctx.tracing` (`enterSpan` · `startActiveSpan` · `startSpan` · `getActiveSpan`).
  span 메서드는 `setAttribute(s)` · `recordException` · `setStatus` (코드 `"unset" | "ok" | "error"` 문자열, 다른 값은 TypeError) · `updateName` · `spanContext()` · `isTraced` · `end`.
  "Trace context is also not propagated automatically." `@opentelemetry/api` 연결 (bridge) 언급은 없다.
  관련 changelog:
  - https://developers.cloudflare.com/changelog/post/2026-06-16-custom-spans/
  - https://developers.cloudflare.com/changelog/post/2026-07-28-start-active-span/
  - https://developers.cloudflare.com/changelog/post/2026-09-25-custom-span-apis/
  - https://developers.cloudflare.com/changelog/post/2026-10-26-span-context-status-update-name/
- 한계: https://developers.cloudflare.com/workers/observability/traces/known-limitations
  "trace IDs are not propagated to services outside of Cloudflare" (W3C 전파는 계획).
  0 ms span (Spectre 대응 시계), span · 속성 이름 미확정 (beta).
- 외부 내보내기: https://developers.cloudflare.com/workers/observability/exporting-opentelemetry-data/
  Cloudflare 가 만든 trace · 로그를 대시보드 destination 으로 OTLP 수집기에 보낸다 (계정 설정).
- 로컬: workerd 1.20261209.1 에는 `tracing` export 와 `ctx.tracing` 이 있다.
  `enterSpan` 의 span 은 `isTraced: false`, traceId · spanId = 0 이다 (C1, 두 compat date 같음). 로컬에서는 내보내기를 검증할 수 없다.
  실제 배포 검증은 이번 범위 밖이다 (Cloudflare 계정 미사용).

판단:

- 플랫폼 자동 span 만 원하면 mext 변경 없이 (c) 를 켜면 된다. 이때 mext 명령어 span (`mext.command`) 은 없다.
- mext span 을 내장 tracing 으로 보내는 어댑터 (OtelApi 모양 → `tracing`) 는 만들 수 있다. 다만 다음 차이가 있다.
  `startActiveSpan(name, options, context, fn)` 의 context 인자가 없다. `propagation.extract` 가 없다 (traceparent 연결 불가). status 가 숫자가 아닌 문자열이다.
  배포에서만 확인할 수 있다 → 후속 후보로 둔다 ((a) 의 `otel` export 자리에 어댑터를 넘기는 형태).

## 7. 재현

```sh
npm install                                   # 저장소 루트 (workerd · esbuild · unenv devDependencies)
node researches/workers/scripts/otel-poc.mjs  # 약 40초. KEEP=1 = 임시 폴더 남김, RAW=1 = JSON, ONLY=<이름 일부> = 시나리오 거르기
```

- 하는 일:
  1. packages/mext 를 임시 폴더에서 npm pack 한다.
  2. 임시 프로젝트 2개에 설치한다. project = OTel 포함, bare = OTel 없음. 설치 대상은 zod · rolldown · `@opentelemetry/{api,core,sdk-trace-base}` (저장소와 같은 판) · `exporter-trace-otlp-http@0.223.2` · `context-async-hooks@2.12.0` 이다 (임시 폴더에만).
  3. `mext build` 를 실행한다.
  4. 후보별로 임시 설치본만 패치하고 `tests/support/workerd.ts` 의 `bundleWorker` (wrangler 4.173.1 설정) 로 번들한다.
  5. workerd 를 실행한다.
  6. MCP `tools/call` (hello · boom · nested, `_meta.traceparent`) 을 보낸다. Node 로컬 수신 서버가 받은 span 을 요약한다.
- workerd 의 기본 외부 연결은 public 만 허용한다 (`connecting to 127.0.0.1:… is not allowed`).
  그래서 스크립트는 하네스 capnp 설정에 `internet` 서비스 (`allow = ["public", "local"]`) 를 더해 직접 실행한다. 시험 환경 조정이며 실제 Workers 와는 무관하다.
- 고정 범위: 직접 설치하는 패키지 (zod · rolldown · `@opentelemetry/*`) 는 판을 지정하고, MCP SDK 는 `overrides` 로 고정한다.
  임시 프로젝트에 lockfile 이 없으므로 간접 의존은 각 범위 안에서 바뀔 수 있다.
- 출력에는 시각 · 포트 · span id 가 없다. 재실행해도 같은 텍스트가 나온다 (2026-12-12 실행, 세 번 같음).
- 원본 출력 = `repro/otel-poc.log`. 아래는 사람이 줄인 **요약** 이다 (원본과 같은 내용, 두 date 중 하나 · 반복 생략).

```text
{"workerd":"1.20261209.1","dates":["2026-12-09","2025-04-01"],"otel":{"api":"1.9.1","sdk":"2.12.0","exporter":"@opentelemetry/exporter-trace-otlp-http@0.223.2","context":"@opentelemetry/context-async-hooks@2.12.0"},"mcpServer":"2.4.0"}
(2026-12-09 · 2025-04-01 결과 같음. 2026-12-09 만 싣는다)
S0 current (variable specifier)        bundle ok · hello 200 ok · boom 200 isError · nested 200 ok · spans (none) · log: POC register simple fetch no-context-manager
B1 table entry, simple, no flush       spans (none)
B2 table entry, simple, waitUntil flush
    fetch:mext.command boom parent=remote status=2 events=[exception]
    fetch:mext.command hello parent=remote status=0 events=[]
B3 table entry, batch, no flush        spans (none)
B4 table entry, batch, waitUntil flush
    fetch:app.child parent=root (new trace) status=0 events=[]
    fetch:mext.command boom parent=remote status=2 events=[exception]
    fetch:mext.command hello parent=remote status=0 events=[]
    fetch:mext.command nested parent=remote status=0 events=[]
B5 table entry, batch, waitUntil flush, AsyncLocalStorage context
    fetch:app.child parent=mext.command nested status=0 events=[]
    (mext.command 3건 = B4 와 같음)
B6 table entry, batch, OTLP http exporter, waitUntil flush
    otlp:mext.command boom parent=remote status=2 events=[exception]
    otlp:mext.command hello parent=remote status=0 events=[]
A1 export otel, batch, waitUntil flush                       (B2 와 같은 2건)
L1 literal specifier in mext, OTel installed, batch, flush   (B2 와 같은 2건)
L2 literal specifier in mext, OTel NOT installed
    bundle: FAIL node_modules/@obov/mext/dist/instrumentation.js:80:45: ERROR: Could not resolve "@opentelemetry/api"
B7 table entry unconditional, OTel NOT installed
    bundle: FAIL .mext/handler.js:9:39: ERROR: Could not resolve "@opentelemetry/api"
N1 no OTel, current output             bundle ok · hello 200 ok · boom 200 isError · spans (none)
C1 native tracing (cloudflare:workers)
    exports: … tracing · waitUntil … · tracing: enterSpan · getActiveSpan · startActiveSpan · startSpan · withActiveSpan · ctx.tracing: object
    enterSpan span: addLink · addLinks · end · isTraced · recordException · setAttribute · setAttributes · setStatus · spanContext · updateName
    isTraced false · spanContext {traceId 0…0, spanId 0…0, traceFlags 0}
```

status 숫자 = OTel `SpanStatusCode` (0 UNSET · 2 ERROR). `events=[exception]` = 핸들러 예외의 recordException.
`parent=remote` = `_meta.traceparent` 의 span (`b7ad6b7169203331`).

## 8. 후속 구현 제안

권장안 (b) 를 구현할 때의 범위. 깨는 변경은 없고, 공개 계약 확장이 있다.

1. build: 표 항목 · 해석 판정
   - buildProject 가 cwd 에서 `@opentelemetry/api` 해석을 판정하고, 해석될 때만 handler.js 모듈 표에 `"@opentelemetry/api": () => import("@opentelemetry/api")` 를 넣는다.
   - `handlerJs(manifest, files)` (공개 export) 에 선택 인자를 추가하거나 (additive) 호출자 쪽 경로로 넘긴다.
   - npm hoisting 이 아닌 설치 (pnpm 엄격) 에서의 판정 결과를 정한다 (MYA-365 와 연계).
2. 런타임: loadBuild → importOtel
   - `loadBuild` 가 `options.modules?.["@opentelemetry/api"]` 를 `loadInstrumentation(..., { importOtel })` 로 넘긴다.
   - 항목이 없으면 지금과 같다 (`defaultOtel()`).
3. spec: handler.js 계약 갱신
   - §10.1 "생성 형태": 모듈 표 키에 예약 패키지 키 `@opentelemetry/api` 를 추가한다.
   - `LoadBuildOptions.modules` 문서 (start.ts) 의 의미도 같이 넓힌다.
   - §11 · §10.1 OTel 행: Workers 에서의 flush · context manager 안내.
4. flush 자리 (둘 중 선택)
   - 래퍼 안내 (공개 API 추가 없음): 도입 프로젝트가 Worker main 래퍼에서 `.mext/instrumentation.js` 를 import 하고 `ctx.waitUntil(flush())` 를 부른다 (PoC 방식). 문서 · examples/14-workers 예시.
   - mext 가 `createFetchHandler` 에서 `findWaitUntil` 로 flush 를 넘긴다.
     `InstrumentationModule` 에 선택 export (예: `flush`) 를 두면 공개 API 추가다.
     전역 tracer provider 의 `forceFlush` 를 부르면 공개 API 추가는 없지만 SDK 내부 모양에 기댄다.
     task (`waitUntil` 실행) · SSE 처럼 응답 뒤에 끝나는 span 의 flush 시점도 함께 정한다.
5. 테스트
   - workerd (tests/workerd.test.ts): OTel 설치 프로젝트에서 로컬 수신 서버로 span 이 오는지 확인한다 (traceparent 부모 · 예외 이벤트).
   - OTel 미설치 (MCP SDK 2.4.x 고정) 프로젝트: 번들 정상 · 항목 없음.
   - Node 회귀: 표 항목이 있는 새 handler.js · 예전 handler.js 모두 span 이 같다.
6. (보류) Workers 내장 tracing 어댑터
   - OtelApi 모양 → `cloudflare:workers` 의 `tracing` 으로 옮긴다. (a) 의 `otel` export 자리로 넘기므로 공개 API 추가다.
   - Cloudflare 의 traceparent 전파와 배포 환경 검증이 가능해진 뒤에 다룬다.
