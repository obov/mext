# 12-skills-plugin

MCP 명령어 없이 Agent Skill 하나를 ChatGPT · Claude plugin 으로 배포한다. `commands/` 가 없는 plugin 전용 프로젝트
(사양: [specs/extensions.md §5.3](../../specs/extensions.md) · 제외 규칙 §5.1 · §2.5).

```text
mext.config.ts                     plugin 설정 + skills.exclude
skills/release-notes/SKILL.md      Skill (본문이 references/style.md 를 가리킨다)
skills/release-notes/references/   묶음에 들어간다
skills/release-notes/evals/        기본 제외 (Skill 루트 evals/)
skills/release-notes/docs/         skills.exclude "*/docs/"
skills/release-notes/scripts/      ChatGPT 묶음에만: skills.targets.claude.exclude "*/scripts/" (Claude 디렉터리는 Verified 조직이
                                   아니면 스크립트를 받지 않는다)
skills/release-notes/.gitignore    기본 제외 (점 파일)
assets/notes.svg                   ChatGPT 목록 · 입력창 아이콘
PLUGIN_README.md · LICENSE          plugin.readme · licenseFile → 모든 묶음 루트 README.md · LICENSE (Claude 디렉터리 제출 요건)
```

## 빌드

```bash
npm run build          # mext build --target all
# warning: skills/release-notes/SKILL.md: scripts/group_changes.py is excluded from the claude bundle ("*/scripts/")
#   (의도한 경고: SKILL.md 는 스크립트가 없으면 손으로 묶으라고 안내한다)
# Plugin (openai): .mext/targets/openai/ (release-notes@0.1.0, 1 skill)
# Plugin (claude): .mext/targets/claude/ (release-notes@0.1.0, 1 skill, marketplace.json)
# Try: claude --plugin-dir .mext/targets/claude · claude plugin validate … · claude plugin marketplace add ./.mext/targets/claude

npm run build:upload   # mext build --target openai --bundle upload --archive → .mext/targets/openai-upload.zip
npm run build:portal   # mext build --target openai --bundle portal --archive → .mext/targets/openai-portal.zip
# warning: portal: OpenAI is not accepting skills-only submissions (observed 2026-12-02); use --bundle upload …
# Archive: .mext/targets/openai-portal.zip (7 files, … KB). Submit: https://platform.openai.com/plugins > Upload new or existing plugin > Submit for review (…)
```

`build:portal` = ChatGPT 공개 디렉터리 제출 (Skills only) 묶음. .app.json · mcp.json 을 넣지 않고 제출 한도
(displayName · shortDescription 30자, longDescription · category · logo · composerIcon · termsOfServiceURL 필수,
defaultPrompt 3개 · 128자 …) 를 빌드 때 검사한다 (위반 = INVALID_PLUGIN).

ChatGPT 공개 제출 현황: OpenAI 가 스킬만 있는 plugin 의 공개 제출을 받지 않는다 ("We are not accepting more skills-only
submissions at this time.", 2026-12-02 실측). 지금은 `build:upload` 로 개인 · 작업공간 설치만 된다.

`.mext/` 에는 `targets/` 만 생긴다 (manifest.json · server.js · handler.js 없음). rolldown 을 쓰지 않고, dependencies 경고도 없다.
SKILL.md 가 가리키는 파일을 제외하면 경고한다 (`SKILL_EXCLUDED_REF`). 예: `skills.exclude` 에 `"references/"` 를 넣으면
`warning: skills/release-notes/SKILL.md: references/style.md is excluded from the bundle ("references/")`.

## 문서화 전 plugin.json 키

디렉터리가 문서에 없는 필드를 안내하면 (예: Claude 디렉터리 Listing "add a classification block to plugin.json")
mext 업데이트 없이 통로로 넣는다. 형식을 모르는 값은 만들지 말고, 디렉터리가 채운 값을 확인한 뒤 적는다.

```ts
extensions: {
  "com.anthropic": { manifestExtra: { "x-listing": { tier: 1 } } },   // .claude-plugin/plugin.json 최상위
  "com.openai": { interfaceExtra: { "x-badge": "beta" } },           // plugin.json extensions["com.openai"].interface
}
// warning: com.anthropic/manifestExtra: "x-listing" is passed through unchecked (not in the Claude Fields table)
```

mext 가 그 키를 정식으로 지원하면 같은 키를 통로에 두면 빌드 오류로 알린다: 안내대로 정식 설정으로 옮긴다.

## 확인

```bash
npm run test:plugin -- --no-codex   # mext test --target all: 묶음 검사 · claude plugin validate · CI 설치 (claude plugin install ·
                                    # gh ≥ 2.90 이면 gh skill install, 임시 HOME) · 수동 체크리스트
                                    # 서버 점검 · 모의 호스트 = skip (plugin-only project)
claude --plugin-dir .mext/targets/claude     # /release-notes:release-notes
```

ChatGPT: Plugins > Upload plugin 에 `.mext/targets/openai-upload.zip`. 공개 디렉터리: https://platform.openai.com/plugins > Upload new or existing plugin 에 `.mext/targets/openai-portal.zip` (개인 · 사업자 인증 필요).
Claude 디렉터리 제출 전 확인: `claude plugin validate .mext/targets/claude --profile directory` (README_MISSING 없음). Claude Chat: Customize > Plugins > Upload plugin (`.mext/targets/claude` 폴더 zip).

`mext dev` · `mext serve` = 실행할 서버가 없어 exit 1 (안내 출력). `mext start` = `.mext/manifest.json` 이 없어 "mext build 먼저" 오류.

## CI 에서 받아 쓰기 (버전 고정)

사양: [specs/extensions.md §5.4](../../specs/extensions.md). push · 태그는 사용자 몫이다 (mext 는 묶음 생성 · 시험까지).
`.mext/targets/claude` 내용만 담은 저장소 (예 `acme/release-notes-dist`) 에 태그 `v0.1.0` 을 달았다고 하자.

claude-code-action: `plugin_marketplaces` 는 URL 에 ref 를 적을 수 없다 → 태그로 checkout 한 뒤 로컬 경로로 넘긴다.

```yaml
- uses: actions/checkout@v4
- uses: actions/checkout@v4
  with: { repository: acme/release-notes-dist, ref: v0.1.0, path: .ci/release-notes }
- uses: anthropics/claude-code-action@v1
  with:
    plugin_marketplaces: ./.ci/release-notes
    plugins: release-notes@mext-release-notes
    prompt: Use the release-notes skill to draft notes for this pull request.
```

gh-aw: 원본 `skills/` 가 아니라 묶음 저장소의 Skill 을 가리킨다 (제외 규칙이 적용된 파일).

```yaml
---
skills:
  - acme/release-notes-dist/skills/release-notes@v0.1.0
---
Use the release-notes skill to draft notes for this pull request.
```

CI 에서는 Skill 이 자동으로 불리지 않을 수 있어 지시문에 Skill 이름을 직접 적는다. 별도 checkout 한 묶음이 쓰기 권한 없는 작성자의 PR 에서도 그대로 쓰이는지 · gh-aw 엔진별 자동 호출 = 확인 필요 (§5.4).
