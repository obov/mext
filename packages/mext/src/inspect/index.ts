/**
 * @obov/mext/inspect — inspector 의 프로그램 API (specs/inspector.md). Node.js · Bun 전용 (파일 · 환경변수를 읽는다).
 * mext inspect CLI 가 쓰는 것과 같은 객체: 호출자 프로필 · Inspector (프로필별 호출 · 호출 기록) · 시나리오.
 * @obov/mext (.) 와 mext start · 고객 CLI 는 이 entry 를 import 하지 않는다
 */
export { AGENT_SETTLE_MS, AGENT_TIMEOUT_MS, checkAudit, connectAgent, instructAgent, isAgentClient, summarizeAudit } from "./agent.ts"
export type {
  AgentClient,
  AgentEvent,
  AgentExpect,
  AgentMessage,
  AgentObservation,
  AgentPlugin,
  AgentPluginContext,
  AgentToolCall,
  InstructOptions,
} from "./agent.ts"
export { checkApps, compareApps, createAppsClient, isViewTool, readViewResource, resourceWarnings, UI_EXTENSIONS } from "./app.ts"
export type { AppReport, AppsClient, AppsClientOptions, AppsComparison, AppsSide, AppView, CheckAppsOptions, ViewResource } from "./app.ts"
export { APPS_SCRIPT_FILE, AppsUnavailableError, bundleAppsScript, prepareApps, viewCsp } from "./apps.ts"
export type { PrepareAppsOptions, UiApps } from "./apps.ts"
export { permissionsAllow } from "./apps-sandbox.ts"
export { auditChannel, devAuditSource, resolveAudit } from "./audit.ts"
export { devEventsSource, eventsChannel, resolveEvents } from "./events.ts"
export type { EventsAvailability, EventsChannel, EventsSource } from "./events.ts"
export type { EventObservation } from "../events/observe.ts"
export type { AuditAvailability, AuditChannel, AuditSource, DevAuditCredentials, DevAuditSourceOptions } from "./audit.ts"
export { startUiServer, UI_DEFAULT_PORT, UI_TOKEN_HEADER } from "./ui-server.ts"
export { isUiDriver, VIEW_FRAMES, VIEW_STATUS } from "./ui-driver.ts"
export type { UiDriver, UiOpenOptions, UiPage, UiPlugin, UiPluginContext } from "./ui-driver.ts"
export type { UiServer, UiServerOptions } from "./ui-server.ts"
export { createInspector, InspectUsageError, outcomeOf, redactValue, resolveTarget, toolResultOf } from "./inspector.ts"
export type {
  Answers,
  CallOutcome,
  CallRecord,
  ErrorBody,
  Exchange,
  InputRecord,
  InspectCallOptions,
  Inspector,
  InspectorEvent,
  InspectorOptions,
  InspectTarget,
  ViewCallOptions,
  ViewCallResult,
  ViewOrigin,
  SettingsOrigin,
} from "./inspector.ts"
export {
  DEFAULT_PROFILE,
  DEFAULT_TOKEN_ENV,
  describeProfiles,
  findProfile,
  INSPECT_DIR,
  loadProfiles,
  parseProfiles,
  ProfileFileError,
  PROFILES_FILE,
  profilesPath,
  ProfileUnavailableError,
  redact,
  REDACTED,
  resolveProfile,
} from "./profiles.ts"
export type { EnvRef, Profile, ProfileSet, ProfileView, ResolvedProfile } from "./profiles.ts"
export {
  appendStep,
  compare,
  loadScenario,
  parseScenario,
  runScenario,
  ScenarioFileError,
  scenarioFiles,
  SCENARIOS_DIR,
  stepFromRecord,
} from "./scenario.ts"
export type {
  AgentStep,
  CallStep,
  CommandsStep,
  Expect,
  Failure,
  RunScenarioOptions,
  Scenario,
  ScenarioResult,
  ScenarioStep,
  StepResult,
  UiAction,
  UiExpect,
  UiOutcome,
  UiRunOptions,
  UiStep,
  ViewCallExpect,
} from "./scenario.ts"
