# Incur 분석 (mext 참고용)

대상: https://github.com/wevm/incur · commit `ed164030` (2026-11-02, v0.7.1). 소스 · README · 테스트 읽기만, 실행 없음. 경로는 저장소 기준.
"코드상" = 코드 읽기로만 확인.

## 채택할 것

- 파일 라우팅 규칙 (spec §3): `.` · `_` 접두 = private, `index.ts` = 그룹 루트 명령 + 그룹 설명, 세그먼트 kebab-case 강제, `.test` · `.d` · `.spec` 제외, ID 중복 · alias 충돌 = 오류 — `src/internal/fsCommands.ts:40-79`, `src/Cli.ts:3296-3340`
- 배포 manifest (§3): 빌드 시 라우트 + lazy `load()`, 런타임은 스캔 대신 manifest — `fsCommands.ts:14-25,85-101`, `src/internal/binaryBuild.ts:94`
- 어댑터 공통 실행기 (§4): `Command.execute(parseMode: 'argv'|'split'|'flat')` 하나로 CLI · HTTP · MCP — `src/internal/command.ts:44-101`
- 읽기 · 쓰기 gate (§6): `search_tools` · `get_tool_details` · `call_read_tool` · `call_write_tool`. 서버가 `readOnlyHint` 로 강제, 분류 없는 도구 = write — `src/Mcp.ts:388-478`. query + mutate 의 선례. 검색 페이지네이션 (nextOffset)
- 오류 구조 (§4 · §5): `{code,message,hint,retryable,exitCode,fieldErrors[{path,missing,expected,received}]}`. `missing` 은 원본 입력에 경로가 있는지로 계산 — `src/Parser.ts:265-298`, `src/Errors.ts`. MCP 는 `isError` + `_meta.error{code,exitCode,retryable}` — `src/Mcp.ts:252-270`
- 다음 명령 제안 (CTA, §4): 결과에 다음 명령 목록. 클라이언트가 `_meta` 를 버리므로 text 에도 — `src/Mcp.ts:232-233`, README:573-620. 유사 ID 제안 `suggest()` (`Cli.ts:1130`)
- 에이전트용 플래그 (§5): `--schema` (명령별 JSON Schema), `--llms` (명령 목록) — README:1157, `Cli.ts:3695-3814`
- deprecated 표기 (§4): `.meta({deprecated:true})` 가 help · JSON Schema · stderr 경고로 전파 — README:817, `Cli.ts:4142`
- 테스트 주입점 (§8): `serve(argv, {stdout, exit, env})` + 인라인 스냅샷, 타입 테스트 `*.test-d.ts` — `Cli.ts:755-764`

## 피할 것

- `args` · `options` 스키마 분리 → MCP flat 병합 시 키 충돌 — `src/Mcp.ts:145-158,360-364`, `command.ts:249-260`. 단일 `input` 유지
- 취소 없음: ctx 에 `signal` 없음 (`Cli.ts:4078-4120`), HTTP abort 후에도 핸들러 계속 실행 (`Cli.ts:2128-2155`), SIGINT 처리 없음 (코드상)
- 확인 절차 없음: `destructive` 는 문서 문구만 — `Cli.ts:46,3887-3897`
- progress 전용 API 없음: async generator chunk 마다 `notifications/progress` (total 없음) — `src/Mcp.ts:186-222`
- MCP: `@modelcontextprotocol/server@2.0.0-alpha.4`, 요청마다 McpServer 생성, initialize 흐름 유지 (README:495, `Cli.ts:2094-2156`). `server/discover` · MRTR · `ttlMs` · Origin 검사 없음. 기본 transport = stdio
- 오류를 stdout 에 출력, exit code 기본 1 하나 — `Cli.ts:787,1752,3613`
- 출력 기본값 TOON, agent 판별 = `!stdout.isTTY` (`Cli.ts:1619`)
- 명령 이름 정규식으로 HTTP method 추론 — `src/Openapi.ts:269`
- 타입 판별 불일치: Parser 는 `constructor.name === 'ZodBoolean'` (minify · zod 중복 설치에 취약, `Parser.ts:226,242`), Help 는 `instanceof` (`Help.ts:344`)

## 스키마 → CLI 플래그 (B3)

- 최상위 키만 플래그. camelCase → `--kebab-case` 도 허용. alias 는 별도 맵, `-abc` 묶음은 boolean · count 만 — `Parser.ts:57-87,165-186`
- positional: `args` 키 순서대로. 배열은 마지막에서만 가변 — `Parser.ts:94-109`
- boolean: 값 없음. `--no-x` 는 타입과 무관하게 false → 비 boolean 이면 zod 오류 — `Parser.ts:24-29,332-334`
- 배열: 플래그 반복 수집, 쉼표 분리 없음, 원소 변환 없음 (`z.array(z.number())` 실패, 코드상) — `Parser.ts:246-262,323-336`
- number: `Number(str)` → 빈 문자열 = 0 (코드상)
- enum · 리터럴 union: zod 검증만, help 에 `a|b` — `Help.ts:316-335`
- 중첩 객체 · 일반 union · JSON 입력: CLI 매핑 없음 → CLI 실패 · MCP 통과 불일치 (코드상)
- 기본값 우선순위 argv > config 파일 > zod default — README:1102, `Parser.ts:114-126`
- count: `.meta({count:true})`, `-vvv` — `Parser.ts:229-235`
- `--`: 명령 parser 에서 "Unknown flag" 오류 (코드상, `Parser.ts:30-42` vs `362`)

## principal · context (B4)

- ctx: `agent, args, options, env, globals, var, request?, ok(), error(), format, name, version` — `Cli.ts:4078-4120`. principal 없음
- 인증: middleware 에서 `c.set('user', ...)`. HTTP · MCP 는 `c.request.headers.get('authorization')` 직접 읽음, CLI · stdio 는 `request` = undefined — README:914-950, `src/middleware.ts:63-64`
- middleware 가 입력 검증 전에 실행 → 인증 오류가 검증 오류보다 먼저 (`command.ts:76-101,194-199`)
- `env` 스키마로 토큰 수령 (README:698). MCP 에서도 서버 프로세스 env 를 읽어 요청별 주체와 섞일 위험
- scopes 없음. 읽기 · 쓰기 gate 가 유일한 서버측 강제 (`src/Mcp.ts:456,473`)

미확인: SDK alpha.4 의 2026-07-28 지원 여부
