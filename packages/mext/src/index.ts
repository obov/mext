export const VERSION = "0.0.0"

export { defineCommand, isCommand } from "./command.ts"
export type {
  Ask,
  AskRequest,
  Command,
  CommandContext,
  CommandDefinition,
  ConfirmRequest,
  InputRequest,
  InputSchema,
  MextApp,
  ProgressUpdate,
} from "./command.ts"
export { ANONYMOUS, hasScope, localPrincipal } from "./principal.ts"
export type { Principal } from "./principal.ts"
export { isMextError, MextBuildError, MextError, unauthenticated } from "./errors.ts"
export type { ArgumentIssue, BuildIssue, BuildIssueCode, MextErrorCode, MextErrorDetails } from "./errors.ts"
export { authorize, createContext, findCommand, invoke, parseInput } from "./invoke.ts"
export type { AskHandler, AskHandlerRequest, InvokeOptions, InvokeResult } from "./invoke.ts"
export { createRegistry, resolveCommand } from "./registry.ts"
export type {
  JsonSchema,
  NamespaceInfo,
  RegisteredCommand,
  Registry,
  RegistryCommandInput,
  RegistryInput,
  RegistryNamespaceInput,
} from "./registry.ts"
export { loadRegistry, scanCommands, walkCommands } from "./scan.ts"
export type { ScannedFile, ScanResult } from "./scan.ts"
export { buildManifest, describeCommand, generateManifest, MANIFEST_SCHEMA_VERSION } from "./manifest.ts"
export type { Manifest, ManifestCommand, ManifestNamespace } from "./manifest.ts"
export * from "./mcp/index.ts"
