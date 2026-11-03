# Gunshi 분석 (mext 참고용)

대상: https://github.com/kazupon/gunshi · v1.0.0-rc.3 (`d68a6b0`), 인자 파서 `args-tokens` 포함. 읽기만, 실행 없음.
경로 접두: `G/` = gunshi, `A/` = args-tokens.

Zod · standard-schema · 중첩 객체 · AbortSignal · 대화형 입력 · MCP 지원 없음.

## 요약

- 정의: `define()` 은 객체를 그대로 반환, 제네릭으로만 타입 추론 (`G/packages/gunshi/src/definition.ts:120`). args = `{type, short, description, required, multiple, negatable, choices, default, toKebab, conflicts, metavar, parse, hidden}` (`A/src/resolver.ts:58-566`). 핸들러 `run(ctx)` → `string | void` (`G/packages/gunshi/src/types.ts:805`)
- 서브커맨드: `subCommands` 트리, `ctx.commandPath`. `lazy(loader, meta)` 는 meta 로 먼저 라우팅 · 파싱, 로드된 정의와 다르면 `err:cmd:lazy-schema-mismatch` (`G/packages/gunshi/src/cli/core.ts:156-171,1208`)
- help: renderer plugin. `<x>` 필수 · `[x]` 기본값 있음, `(default: …)` · `choices: a | b` (`G/packages/plugin-renderer/src/usage.ts:466,534`). `cliUsage` = 실행 없이 help 만
- plugin: `plugin({id, dependencies, setup, extension})`, 실행마다 extension factory → `ctx.extensions[id]`, 이후 ctx deepFreeze (`G/packages/gunshi/src/context.ts:234,244`)
- ctx: name · description · env · args · explicit · values · positionals · rest · tokens · commandPath · callMode · log · extensions · validationError (`types.ts:445-543`)
- 오류: 코드 + values 의 `ArgsValidationError` (`A/src/resolver.ts:579`), `err:cmd:not-found` · `ambiguous` (`G/packages/gunshi/src/error.ts:15,32`), AggregateError. unknown command · option 을 `--help` 보다 먼저 처리 (`error.ts:311`). exit code 는 검증 오류만 1
- 출력: usage = stdout, 검증 오류 = stderr (`G/packages/plugin-global/src/extension.ts:101`)
- 에이전트: `getAgentProfile()` 은 UX 힌트일 뿐 보안 경계 아님 (`G/packages/gunshi/src/agent.ts:66`). `@gunshi/docs` 가 llms.txt 형식 md 배포
- 테스트: vitest · usage 스냅샷 · `*.test-d.ts`. e2e = fixture `[case, cmd]` 로 playground 실행, bun · deno 포함 (`G/e2e/playground.spec.ts`)

## 채택할 것

- 오류 코드 + values + 영문 fallback message (`A/src/resolver.ts:579`) — spec §4 구조화 오류. i18n 키 겸용 가능
- unknown command · option 을 `--help` 보다 먼저 (`G/packages/gunshi/src/error.ts:311`) — §4 · §5
- 편집거리 기반 후보 제안 (`G/packages/plugin-suggestion/src/index.ts:66`) — §4 `suggested`
- lazy metadata 라우팅 (`core.ts:156`) — §3 manifest 에 스키마 · 플래그 메타, 모듈 import 는 실행 직전. 불일치 = 빌드 오류
- help 만 렌더하는 모드 — §6 MCP help 와 CLI help 가 같은 렌더러
- stdout = 결과, stderr = 진단 — §5 `--json` 순수성
- `explicit` 맵 (사용자가 직접 준 플래그 여부, `types.ts:475`) — §4 `ask` · `requiresConfirmation` 판단
- fixture 기반 e2e · usage 스냅샷 — §8 CLI `--json` = MCP `structuredContent` 비교

## 피할 것

- strict 기본 off (모르는 플래그가 다음 값을 삼킴, `A/src/resolver.ts:575`). mext 는 항상 strict
- 단일 positional 기본 required (`A/src/resolver.ts:169`). mext 는 Zod optional 여부를 따름
- `--no-` · kebab 변환의 opt-in, multiple 미입력 시 `undefined`
- 파서 · Zod 이중 검증. mext 는 파서가 raw object 만 만들고 Zod `safeParse` 1회
- 타입 추론에 `as const` 요구 (`A/src/resolver.ts:177`). `z.infer` 로 해결
- plugin 의존 그래프 · decorator 체인 같은 과설계
- exit code 1 하나
- agent 감지로 출력 · 권한 자동 변경

## 스키마 → CLI 플래그 (B3) 제안

```text
z.string()                         --name <v>
z.number() · .int()                --n <v>, 정수 여부는 Zod
z.boolean()                        --x · --x=true|false · --no-x (항상)
z.enum · z.literal · 리터럴 union   choices, help 에 a | b
.optional() · .default(v)          [v] · (default: v). default 적용은 Zod
z.array(primitive)                 플래그 반복. 쉼표 분리는 미결
z.object 1단                       --a.b <v> (mext 고유)
2단 이상 · union · record · tuple   --x '<json>', 전체 입력은 --input-json · stdin -
positional                         명시 지정 (positional: ['id'] 또는 .meta({positional: 0}))
메타                               .meta({short, hidden, metavar}), 설명은 .describe()
```

미확인: Zod v4 `.meta()` 가 JSON Schema 변환 결과에 섞이는지 (MCP inputSchema 오염 여부)

## principal · context (B4)

- Gunshi ctx 는 CLI 전용. signal · progress · ask · principal 없음
- 참고: 실행마다 async factory 로 ctx 확장 생성 후 freeze (`context.ts:234-244`) → mext 는 어댑터별 `createContext` 하나로 principal · signal · progress · ask 주입
- agent 감지는 principal · 권한 판단에 쓰지 않음
- exit code 제안 (Gunshi 에 없음): 0 성공 · 1 실행 오류 · 2 INVALID_ARGUMENT · UNKNOWN_COMMAND · 77 PERMISSION_DENIED · 130 SIGINT
