# 05-local-bin

로컬 bin (`cli.local`): 이름 붙은 CLI (`textcheck`) 가 핸들러를 사용자 PC 에서 실행한다. 사용자 PC 의 파일을 읽는 도구처럼 서버로 보낼 수 없는 작업용. 서버 · login · 토큰 없음.

```text
05-local-bin/
├── commands/
│   ├── count.ts       # 로컬 파일 줄 수 (positional 배열 · --pattern)
│   └── check.ts       # 끝 공백 · 마지막 줄바꿈 검사. 문제 = CommandError("CHECK_FAILED", …, { problems })
├── cli-errors.ts      # cli.errors: CHECK_FAILED = 문제마다 한 줄 · exit 3
├── samples/           # clean.md · messy.md (끝 공백 2줄 · 마지막 줄바꿈 없음)
├── mext.config.ts     # cli: { bin: "textcheck", local: true, errors } · mcp: { name }
└── package.json       # bin { "textcheck": ".mext/bin.js" } · files [".mext"] · dependencies @obov/mext
```

```text
                원격 고객 CLI (03)              로컬 bin (05)
산출물          .mext/cli/ (별도 npm 패키지)     .mext/bin.js (이 패키지 자체)
핸들러 실행     서버                             사용자 PC (ctx.principal.kind = local)
login · 토큰    있음                             없음
MCP             서버 URL (HTTP)                  textcheck mcp serve (stdio)
```

## 개발 중: mext run

`mext run` 과 로컬 bin 은 같은 파서 · help · 출력 · exit code · cli.errors 를 쓴다.

```bash
cd examples/05-local-bin                     # npx mext = 루트 npm run build 후. 없이: npm run mext -- …

npx mext run count samples/clean.md samples/messy.md
# path              lines
# samples/clean.md  3
# samples/messy.md  3

npx mext run check samples/clean.md samples/messy.md     # exit 3 (cli-errors.ts)
# samples/messy.md:1   trailing-space trailing whitespace
# samples/messy.md:3   trailing-space trailing whitespace
# samples/messy.md:4   final-newline  missing final newline
# 3 problem(s) in 1 file(s)
```

## 빌드 → 로컬 bin

```bash
npx mext build                               # npm run build
# Local bin: .mext/bin.js (bin textcheck@0.1.0). Run: textcheck help (after npm link · npm install -g)

node .mext/bin.js help                       # npm link 없이 바로 (= npm run textcheck -- help)
node .mext/bin.js count samples/clean.md --pattern mext --json
# [ { "path": "samples/clean.md", "lines": 1 } ]
node .mext/bin.js check samples/messy.md --json           # stderr = 오류 본문, exit 3
# { "problems": [ { "path": "samples/messy.md", "line": 1, "rule": "trailing-space", … }, … ],
#   "code": "CHECK_FAILED", "message": "3 problem(s) in 1 file(s)" }
node .mext/bin.js check                      # INVALID_ARGUMENT = mext 기본 출력 · exit 2
node .mext/bin.js --version                  # 0.1.0 (package.json version)
```

`.mext/bin.js` 는 `.mext/` 만 읽는다 (소스 스캔 · TypeScript 없음). 실행할 명령어 모듈만 import 한다. 결과 · 오류 출력 · exit code 는 `mext run` 과 같다 (`tests/examples.test.ts`).

배포 = 이 패키지를 그대로 `npm publish` (`files` 에 `.mext`). 사용자는 `npm install -g <패키지>` 후 `textcheck …`.

## cli.errors

```ts
// cli-errors.ts (요약). 입력 e = code · message · details · reasons · body · text · exitCode · json
export default ((e) => {
  if (e.code !== "CHECK_FAILED") return undefined           // 그 외 = mext 기본
  if (e.json) return { exitCode: 3 }                        // --json = 기본 본문, exit code 만
  return { exitCode: 3, stderr: /* 문제마다 한 줄 */ }
}) satisfies CliErrorFormatter
```

`mext run` 은 `mext.config.ts` 의 `cli.errors` 를 바로 쓰고, `mext build` 는 `.mext/cli-errors.js` 로 번들한다. `@obov/mext` 는 타입만 import 한다.

## MCP (stdio)

```bash
node .mext/bin.js mcp install                # 등록 안내 (설정 파일은 바꾸지 않음)
# claude mcp add textcheck -- textcheck mcp serve
```

`textcheck mcp serve` = `mext start --stdio` 와 같은 stdio MCP 서버. 핸들러는 사용자 PC 에서 실행, `CHECK_FAILED` 는 `isError` + `structuredContent.error` (= CLI `--json` 오류 본문). 종료 = stdin EOF · SIGINT · SIGTERM.
