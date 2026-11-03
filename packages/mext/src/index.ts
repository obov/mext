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
export type { Principal } from "./principal.ts"
export { MextBuildError } from "./errors.ts"
export type { BuildIssue, BuildIssueCode } from "./errors.ts"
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
