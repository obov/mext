# Cloudflare Workers (workerd) 지원 조사 (MYA-321)

조사일 2026-12-11. 기준 mext origin/main `3cbb299` (0.18.0). 제품 코드는 바꾸지 않은 조사 · scratch 프로토타입 기록이다.
기획안 (Linear): "Workers 공식 지원 — 기획안 (조사 · 최소 변경 설계 · 지원 범위 · 테스트)" (MYA-321 문서).

| 파일 | 내용 |
| -- | -- |
| docs-facts.md | Workers 공식 문서 · workerd 소스 기준 사실 (compat date · flags · 전역 범위 · import.meta.url · node:fs · 동적 import · 한도 · isolate · 로컬 시험) |
| compat.md | 기능별 호환 매트릭스 · 시험 하네스 (workerd 바이너리) · CI 설계 |
| otel.md | OpenTelemetry span 내보내기 조사 (MYA-354): 원인 · 후보 (a) (b) (c) 비교 · flush · 권장안 · PoC 결과 |
| subs-events.md | 자원 갱신 구독 · MCP Events 전달 조사 (MYA-353): DO 허브 · 폴링 · bus 주입 비교 · callback 보안 동등성 · 상주 worker 대체 · 후속 제안 |
| prototype.diff | 최소 변경 프로토타입 (HEAD 대비 +139/−71, 9개 파일). 구현의 출발점 |
| repro/ | B1 ~ B4 재현 로그 (wrangler dev --local, 01-minimal) · 번들 분석 스크립트 · wrangler 설정 · otel-poc.log (MYA-354 원본 출력) · subs-events-poc.log (MYA-353 원본 출력) |
| scripts/ | workerd 직접 실행 실험 (포트 0 · control-fd · 전역 난수 · 요청 간 스트림) · MCP 시험 클라이언트 · otel-poc.mjs (MYA-354 재현) · subs-events-poc.mjs (MYA-353 재현) |

## 최소 변경 설계 조사 결과 (요약)

### B1 ~ B4 재현 (실제 `mext build` 산출물)

wrangler 4.62 + compat 2026-01-31 (4.62 가 받는 최신), wrangler 4.173 + compat 2026-12-09 (새 모듈 레지스트리).

| # | 위치 | 2026-01-31 | 2026-12-09 | 오류 |
| -- | -- | -- | -- | -- |
| B1 | `feedback.ts:493` 최상위 `randomBytes` | 재현 | 재현 | `Disallowed operation called within global scope` |
| B2 | `build-cli.ts:30` (같은 종류 `cli/dev.ts:249`) 최상위 `import.meta.url` | 재현 | 재현 안 됨 | `Cannot read properties of undefined (reading 'slice')` |
| B3 | `mcp/server.ts:337` 최상위 `randomUUID` | 재현 | 재현 | B1 과 같음 |
| B5 | 생성된 handler.js 의 `new URL(".", import.meta.url)` | 재현 | 재현 안 됨 | `TypeError: Invalid URL string.` |
| B4 | `start.ts:206` manifest 읽기, `:234 · :253` 파일 URL import | 재현 | 재현 | 첫 요청 500 `no build found in /bundle/` |
| B4' | `version.ts:10` package.json 읽기 | B4 에 가려짐 | 재현 | 500 `no such file or directory, readAll '/package.json'` |

nodejs_compat 없이는 node 내장 19개 (crypto · fs · path · url · http · https · net · dns/promises · os · stream · zlib · module · util ·
child_process · readline · async_hooks · console · events · timers/promises) 를 해석하지 못한다 → nodejs_compat 필수.

### 빌드 전용 코드가 런타임 번들에 들어오는 원인

1. `mcp/server.ts:26` 이 공개 배럴 (`../index.ts`) 전체를 import (handler → start → mcp/http → mcp/server → index → build · build-cli · cli/* · remote/*)
2. 사용자 명령어도 `import { defineCommand } from "@obov/mext"` (같은 배럴)

tree-shaking 뒤 바이트는 작다 (build-cli 744 B, build 1.9 KB). 문제는 최상위 부작용이 Workers 에서 실행되는 것.
번들 (01-minimal, esbuild): HEAD 1,307 KB (gzip 272) · 프로토타입 1,874 KB (gzip 351, 증가분은 사용자 코드의 zod 네임스페이스).
선택: `"sideEffects": false` = mext 몫 527 → 438 KB (패키지 전체 부작용 검토 필요해 보류).

### 설계 (권장안 a: manifest · 모듈 로더 주입)

build 가 handler.js 를 다음처럼 생성한다. 런타임은 표에 있으면 표, 없으면 지금처럼 파일 URL import (Node · Bun 동작 불변).

```js
import manifest from "./manifest.json" with { type: "json" }
export default createFetchHandler(typeof import.meta.url === "string" ? new URL(".", import.meta.url) : undefined, {
  manifest, modules: { "commands/greet.js": () => import("./commands/greet.js"), /* … */ } })
```

대안 (b) fs + `/bundle` + `find_additional_modules`: 실측 실패. 명령어 모듈의 `zod` · `@obov/mext` 외부 import 를 wrangler 가
번들하지 않아 `Module not found: file:///bundle/commands/zod`. 사용자 wrangler 설정 · 2026-11-17 이후 날짜에 의존 → 기각.

### 프로토타입 검증 (scratch)

| 시험 | 결과 |
| -- | -- |
| workerd (두 wrangler · 두 date): 01-minimal MCP initialize · tools/list · tools/call | 통과 |
| workerd: 09-http-api health · discovery · route · API v1/v2 · openapi · docs · MCP Bearer | 통과 (Node 와 같은 응답). `GET /` 만 앱 route 의 `process.cwd()` 파일 읽기로 500 |
| tsc · oxlint · Node 전체 1669/1669 · bun 83/83 · `node .mext/server.js` | 통과 |

### fetch 경로의 런타임 의존 분류

| 분류 | 위치 |
| -- | -- |
| 반드시 변경 | start.ts manifest · 모듈 import, version.ts |
| 주입 가능 | openapi JSON (프로토타입 반영) · UI 화면 `.mext/ui/*.html` (미반영) |
| Node 전용 기능 | MCP Events 웹훅 전달 (node:http · dns) · feedback 파일 sink · OTel 자동 연결 · 로컬 principal · node:http listen |
| 빌드 · dev 전용 | icons · skills · scan · typegen · targets (최상위 부작용만 제거) |

### 남은 위험

실제 엣지 · 1초 시작 한도 미측정 · UI 화면 · feedback view 소스맵 미제공 · `mextVersion` 상수화 (VERSION = package.json 테스트 필요) ·
`HANDLER_JS` 가 산출물과 달라짐 · 배럴이 늘 번들에 들어옴 (최상위 부작용 재발 방지 = 번들 smoke 회귀 테스트)
