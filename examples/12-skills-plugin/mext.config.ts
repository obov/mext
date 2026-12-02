import { defineConfig } from "@obov/mext"

// commands/ 없이 Skill 만 묶는 plugin 전용 프로젝트 (specs/extensions.md §5.3).
// mext build --target all → .mext/targets/openai/ · claude/ (서버 산출물 없음)
export default defineConfig({
  // 기본 제외 (점 파일 · node_modules · __pycache__ · *.pyc · Skill 루트 evals/) 에 더한다. skills/ 기준 패턴 (specs/extensions.md §2.5)
  // targets.claude = Claude 묶음에서만 더 뺀다: Claude 디렉터리는 Verified 조직이 아니면 스크립트를 받지 않는다 (§5.2 제한 파일).
  // ChatGPT 묶음 (기본 · upload · portal) 에는 scripts/ 가 남는다
  skills: { exclude: ["*/docs/"], targets: { claude: { exclude: ["*/scripts/"] } } },
  plugin: {
    name: "release-notes",
    version: "0.1.0",
    description: "Write release notes from a list of merged changes",
    author: { name: "mext examples" },
    license: "MIT",
    // 묶음 루트 README.md · LICENSE (모든 target). Claude 디렉터리 = README 40 단어 이상 (specs/extensions.md §2.2)
    readme: "./PLUGIN_README.md",
    licenseFile: "./LICENSE",
    extensions: {
      "com.openai": {
        interface: {
          // --bundle portal (공개 디렉터리 제출) 한도: displayName · shortDescription 30자, longDescription 필수 (specs/extensions.md §5 P1)
          displayName: "Release Notes",
          shortDescription: "Notes from merged changes",
          longDescription: "Turns a list of merged pull requests or commits into grouped, user-facing release notes in a consistent style.",
          category: "Productivity",
          defaultPrompt: ["Write release notes for these merged changes"],
          // --bundle portal 필수 (포털 실측 2026-12-02 "Terms of service URL is required.")
          termsOfServiceURL: "https://example.com/release-notes/terms",
          logo: "./assets/notes.svg",
          composerIcon: "./assets/notes.svg",
        },
      },
      // termsOfServiceUrl = Claude 디렉터리 Listing "Terms of service" (없으면 "Not set. Add termsOfServiceUrl to plugin.json.")
      "com.anthropic": { displayName: "Release Notes", termsOfServiceUrl: "https://example.com/release-notes/terms", marketplace: { name: "mext-release-notes" } },
    },
  },
})
