import { defineConfig } from "@obov/mext"

// commands/ 없이 Skill 만 묶는 plugin 전용 프로젝트 (specs/extensions.md §5.3).
// mext build --target all → .mext/targets/openai/ · claude/ (서버 산출물 없음)
export default defineConfig({
  // 기본 제외 (점 파일 · node_modules · __pycache__ · *.pyc · Skill 루트 evals/) 에 더한다. skills/ 기준 패턴 (specs/extensions.md §2.5)
  skills: { exclude: ["*/docs/"] },
  plugin: {
    name: "release-notes",
    version: "0.1.0",
    description: "Write release notes from a list of merged changes",
    author: { name: "mext examples" },
    license: "MIT",
    extensions: {
      "com.openai": {
        interface: {
          displayName: "Release Notes",
          shortDescription: "Release notes from merged changes",
          category: "Productivity",
          logo: "./assets/notes.svg",
          composerIcon: "./assets/notes.svg",
        },
      },
      "com.anthropic": { displayName: "Release Notes", marketplace: { name: "mext-release-notes" } },
    },
  },
})
