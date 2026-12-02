import { defineConfig } from "@obov/mext"

// commands/ 없이 Skill 만 묶는 plugin 전용 프로젝트 (specs/extensions.md §5.3). evals/ · .gitignore = 기본 제외, docs/ = skills.exclude
export default defineConfig({
  skills: { exclude: ["docs/"] },
  plugin: {
    name: "demo-plugin", version: "1.0.0", description: "Skill-only plugin", author: { name: "Example" },
    extensions: {
      "com.openai": { interface: { displayName: "Demo" } },
      "com.anthropic": { displayName: "Demo", marketplace: { name: "demo-plugins" } },
    },
  },
})
