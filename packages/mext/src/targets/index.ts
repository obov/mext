import { claudeSummary, claudeTarget } from "./claude.ts"
import { ALL_TARGETS, TARGET_ALL, type TargetBundle, type TargetInput, type TargetName } from "./common.ts"
import { openAiSummary, openAiTarget } from "./openai.ts"
import { registrySummary, registryTarget } from "./registry.ts"

/** target 별 생성 · build 출력 (specs/extensions.md §5 · §5.2) */
const GENERATORS: Readonly<Record<TargetName, { bundle(input: TargetInput): TargetBundle; summary(bundle: TargetBundle, dir: string): string }>> = {
  openai: { bundle: openAiTarget, summary: openAiSummary },
  claude: { bundle: claudeTarget, summary: claudeSummary },
  registry: { bundle: registryTarget, summary: registrySummary },
}

/** --target <이름> 의 묶음 (메모리). all = ALL_TARGETS (openai · claude) */
export function targetBundles(target: TargetName | typeof TARGET_ALL, input: TargetInput): TargetBundle[] {
  const names = target === TARGET_ALL ? ALL_TARGETS : [target]
  return names.map((name) => GENERATORS[name].bundle(input))
}

/** build 출력 줄. dir = 묶음 폴더 (상대 경로) */
export function targetSummary(bundle: TargetBundle, dir: string): string {
  return GENERATORS[bundle.target].summary(bundle, dir)
}
