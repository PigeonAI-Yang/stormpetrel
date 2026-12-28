import { z } from "zod";

const identifierSchema = z.string().trim().min(1).max(128);
const jsonObjectSchema = z.record(z.string(), z.json());
const httpUrlSchema = z.url().refine((value) => {
  const protocol = new URL(value).protocol;
  return protocol === "http:" || protocol === "https:";
}, "URL must use http or https");

export const pilotNodeSchema = z.object({
  id: identifierSchema,
  name: z.string().trim().min(1).max(256),
  type: z.string().trim().min(1).max(64),
  server: z.string().trim().min(1).max(512),
  port: z.number().int().min(1).max(65535),
  role: z.enum(["direct", "relay", "landing"]),
  enabled: z.boolean().default(true),
  rawConfig: jsonObjectSchema.default({})
});
export type PilotNode = z.output<typeof pilotNodeSchema>;

export const pilotChainSchema = z.object({
  id: identifierSchema,
  name: z.string().trim().min(1).max(256),
  relayNodeId: identifierSchema.optional(),
  landingNodeId: identifierSchema,
  enabled: z.boolean().default(true)
});
export type PilotChain = z.output<typeof pilotChainSchema>;

export const defaultAiLockDomains = [
  "openai.com",
  "chatgpt.com",
  "oaistatic.com",
  "oaiusercontent.com",
  "anthropic.com",
  "claude.ai"
] as const;

export const aiServicePresets = [
  {
    id: "openai",
    label: "ChatGPT / OpenAI",
    domains: ["openai.com", "chatgpt.com", "oaistatic.com", "oaiusercontent.com"]
  },
  {
    id: "claude",
    label: "Claude",
    domains: ["anthropic.com", "claude.ai"]
  },
  {
    id: "gemini",
    label: "Gemini",
    domains: ["gemini.google.com", "aistudio.google.com", "generativelanguage.googleapis.com"]
  }
] as const;

export const aiLockPolicySchema = z.object({
  enabled: z.boolean(),
  targetId: identifierSchema,
  domains: z.array(z.string().trim().min(1).max(253)).default([...defaultAiLockDomains]),
  circuitBreaker: z.literal("REJECT").default("REJECT"),
  pinnedExitIp: z.string().min(1).nullable().default(null),
  pinnedExitCountry: z.string().min(1).nullable().default(null),
  pinnedAt: z.string().min(1).nullable().default(null),
  driftedExitIp: z.string().min(1).nullable().default(null),
  driftedExitCountry: z.string().min(1).nullable().default(null),
  driftDetectedAt: z.string().min(1).nullable().default(null)
});
export type AiLockPolicy = z.output<typeof aiLockPolicySchema>;

export const aiExitIpDriftMessage = "检测到出口 IP 漂移，已自动拦截 AI 域名防串区";

export function aiLockHasExitIpDrift(aiLock: Pick<AiLockPolicy, "pinnedExitIp" | "driftedExitIp">): boolean {
  return aiLock.pinnedExitIp !== null && aiLock.driftedExitIp !== null && aiLock.driftedExitIp !== aiLock.pinnedExitIp;
}

export const dailyFailoverPolicySchema = z.object({
  primaryId: identifierSchema,
  backupIds: z.array(identifierSchema).max(32),
  healthCheckUrl: httpUrlSchema,
  intervalSec: z.number().int().min(5).max(86400),
  toleranceMs: z.number().int().min(0).max(10000)
});
export type DailyFailoverPolicy = z.output<typeof dailyFailoverPolicySchema>;

export const pilotConfigSchema = z.object({
  nodes: z.array(pilotNodeSchema).max(500),
  chains: z.array(pilotChainSchema).max(200),
  aiLock: aiLockPolicySchema,
  dailyFailover: dailyFailoverPolicySchema,
  baseConfig: jsonObjectSchema.default({})
});
export type PilotConfig = z.output<typeof pilotConfigSchema>;
export type PilotConfigInput = z.input<typeof pilotConfigSchema>;

export const pilotDiagnosticSchema = z.object({
  stage: z.enum(["compile", "validate", "write", "reload", "rollback", "probe"]),
  message: z.string().min(1)
});
export type PilotDiagnostic = z.infer<typeof pilotDiagnosticSchema>;

export const compileResponseSchema = z.object({
  yaml: z.string().min(1),
  diagnostics: z.array(pilotDiagnosticSchema)
});
export type CompileResponse = z.infer<typeof compileResponseSchema>;

export const validateResponseSchema = z.object({
  valid: z.boolean(),
  exitCode: z.number().int().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  diagnostics: z.array(pilotDiagnosticSchema)
});
export type ValidateResponse = z.infer<typeof validateResponseSchema>;

export const applyResponseSchema = z.object({
  applied: z.boolean(),
  valid: z.boolean(),
  reloaded: z.boolean(),
  rolledBack: z.boolean(),
  targetPath: z.string().min(1),
  backupPath: z.string().min(1).nullable(),
  validation: validateResponseSchema,
  diagnostics: z.array(pilotDiagnosticSchema)
});
export type ApplyResponse = z.infer<typeof applyResponseSchema>;

export const nodeProbeResultSchema = z.object({
  name: z.string().min(1),
  alive: z.boolean(),
  delayMs: z.number().int().nonnegative().nullable(),
  exitIp: z.string().min(1).nullable(),
  exitCountry: z.string().min(1).nullable(),
  checkedAt: z.string().min(1),
  error: z.string().min(1).nullable()
});
export type NodeProbeResult = z.infer<typeof nodeProbeResultSchema>;

export const probeNodesRequestSchema = z.object({
  names: z.array(z.string().trim().min(1).max(256)).min(1).max(200),
  url: httpUrlSchema.default("http://www.gstatic.com/generate_204"),
  timeoutMs: z.number().int().min(100).max(30000).default(5000)
});
export type ProbeNodesRequest = z.output<typeof probeNodesRequestSchema>;

export const probeNodesResponseSchema = z.object({
  results: z.array(nodeProbeResultSchema)
});
export type ProbeNodesResponse = z.infer<typeof probeNodesResponseSchema>;

export const applyPilotRequestSchema = z.preprocess(
  (value) => {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      if ("config" in value || "targetPath" in value || Object.keys(value).length === 0) {
        return value;
      }
    }
    return { config: value };
  },
  z.object({
    config: pilotConfigSchema.optional(),
    targetPath: z.string().trim().min(1).max(4096).optional()
  })
);
export type ApplyPilotRequest = z.output<typeof applyPilotRequestSchema>;

export const unsupportedClashEntrySchema = z.object({
  name: z.string().trim().min(1).max(256),
  type: z.string().trim().min(1).max(64).nullable(),
  reason: z.string().trim().min(1).max(512)
});
export type UnsupportedClashEntry = z.infer<typeof unsupportedClashEntrySchema>;

export const pilotPublicNodeSchema = pilotNodeSchema.omit({ rawConfig: true });
export type PilotPublicNode = z.output<typeof pilotPublicNodeSchema>;

export const pilotPublicConfigSchema = z.object({
  nodes: z.array(pilotPublicNodeSchema).max(500),
  chains: z.array(pilotChainSchema).max(200),
  aiLock: aiLockPolicySchema,
  aiLockExitIpDriftMessage: z.string().min(1).nullable(),
  dailyFailover: dailyFailoverPolicySchema
});
export type PilotPublicConfig = z.output<typeof pilotPublicConfigSchema>;

export const pilotStoreSchema = z.object({
  version: z.literal(1),
  importedAt: z.string().min(1),
  sourcePath: z.string().min(1).nullable(),
  config: pilotConfigSchema,
  unsupported: z.array(unsupportedClashEntrySchema).max(500).default([]),
  statuses: z.record(identifierSchema, nodeProbeResultSchema).default({})
});
export type PilotStore = z.output<typeof pilotStoreSchema>;
export type PilotStoreInput = z.input<typeof pilotStoreSchema>;

export const pilotPublicModelSchema = z.object({
  version: z.literal(1),
  importedAt: z.string().min(1),
  config: pilotPublicConfigSchema,
  unsupported: z.array(unsupportedClashEntrySchema).max(500),
  statuses: z.record(identifierSchema, nodeProbeResultSchema)
});
export type PilotPublicModel = z.output<typeof pilotPublicModelSchema>;

export const pilotModelResponseSchema = z.object({
  model: pilotPublicModelSchema.nullable()
});
export type PilotModelResponse = z.infer<typeof pilotModelResponseSchema>;

export const importClashRequestSchema = z.object({
  path: z.string().trim().min(1).max(4096).optional()
});
export type ImportClashRequest = z.output<typeof importClashRequestSchema>;

export const importClashResponseSchema = z.object({
  importedNodeCount: z.number().int().nonnegative(),
  importedChainCount: z.number().int().nonnegative(),
  unsupportedCount: z.number().int().nonnegative(),
  unsupported: z.array(unsupportedClashEntrySchema),
  model: pilotPublicModelSchema
});
export type ImportClashResponse = z.infer<typeof importClashResponseSchema>;

export const checkPilotNodesRequestSchema = z.object({
  nodeIds: z.array(identifierSchema).min(1).max(500).optional(),
  timeoutMs: z.number().int().min(100).max(30000).default(5000)
});
export type CheckPilotNodesRequest = z.output<typeof checkPilotNodesRequestSchema>;

export const checkPilotNodesResponseSchema = z.object({
  results: z.array(nodeProbeResultSchema),
  model: pilotPublicModelSchema
});
export type CheckPilotNodesResponse = z.infer<typeof checkPilotNodesResponseSchema>;

export const createPilotChainRequestSchema = z.object({
  name: z.string().trim().min(1).max(256).optional(),
  relayNodeId: identifierSchema.optional(),
  landingNodeId: identifierSchema,
  enabled: z.boolean().default(true)
});
export type CreatePilotChainRequest = z.output<typeof createPilotChainRequestSchema>;

export const updatePilotChainRequestSchema = z.object({
  name: z.string().trim().min(1).max(256).optional(),
  relayNodeId: z.union([identifierSchema, z.null()]).optional(),
  landingNodeId: identifierSchema.optional(),
  enabled: z.boolean().optional()
}).refine((value) => Object.values(value).some((entry) => entry !== undefined), {
  message: "at least one chain field must be provided"
});
export type UpdatePilotChainRequest = z.output<typeof updatePilotChainRequestSchema>;

export const updatePilotNodeRequestSchema = z.object({
  role: z.enum(["direct", "relay", "landing"]).optional(),
  enabled: z.boolean().optional()
}).refine((value) => Object.values(value).some((entry) => entry !== undefined), {
  message: "at least one node field must be provided"
});
export type UpdatePilotNodeRequest = z.output<typeof updatePilotNodeRequestSchema>;

export const updateAiLockRequestSchema = z.object({
  enabled: z.boolean().optional(),
  targetId: identifierSchema.optional(),
  domains: z.array(z.string().trim().min(1).max(253)).max(100).optional(),
  confirmRepin: z.boolean().optional()
}).refine((value) => Object.values(value).some((entry) => entry !== undefined), {
  message: "at least one AI lock field must be provided"
});
export type UpdateAiLockRequest = z.output<typeof updateAiLockRequestSchema>;

export const updateDailyFailoverRequestSchema = z.object({
  primaryId: identifierSchema.optional(),
  backupIds: z.array(identifierSchema).max(32).optional(),
  healthCheckUrl: httpUrlSchema.optional(),
  intervalSec: z.number().int().min(5).max(86400).optional(),
  toleranceMs: z.number().int().min(0).max(10000).optional()
}).refine((value) => Object.values(value).some((entry) => entry !== undefined), {
  message: "at least one failover field must be provided"
});
export type UpdateDailyFailoverRequest = z.output<typeof updateDailyFailoverRequestSchema>;

export const chainMutationResponseSchema = z.object({
  chain: pilotChainSchema,
  model: pilotPublicModelSchema
});
export type ChainMutationResponse = z.infer<typeof chainMutationResponseSchema>;

export const nodeMutationResponseSchema = z.object({
  node: pilotPublicNodeSchema,
  model: pilotPublicModelSchema
});
export type NodeMutationResponse = z.infer<typeof nodeMutationResponseSchema>;

export const pilotModelMutationResponseSchema = z.object({
  model: pilotPublicModelSchema
});
export type PilotModelMutationResponse = z.infer<typeof pilotModelMutationResponseSchema>;

export const previewPilotRequestSchema = z.preprocess(
  (value) => {
    if (typeof value === "object" && value !== null && !Array.isArray(value) && !("config" in value)) {
      if ("nodes" in value && "aiLock" in value && "dailyFailover" in value) {
        return { config: value };
      }
    }
    return value;
  },
  z.object({
    config: pilotConfigSchema.optional(),
    chains: z.array(pilotChainSchema).max(200).optional(),
    aiLock: aiLockPolicySchema.optional(),
    dailyFailover: dailyFailoverPolicySchema.optional(),
    targetPath: z.string().trim().min(1).max(4096).optional()
  })
);
export type PreviewPilotRequest = z.output<typeof previewPilotRequestSchema>;

export const previewChainSummarySchema = z.object({
  id: identifierSchema,
  name: z.string().min(1),
  relayNodeId: identifierSchema.nullable(),
  relayName: z.string().min(1).nullable(),
  landingNodeId: identifierSchema,
  landingName: z.string().min(1)
});
export type PreviewChainSummary = z.infer<typeof previewChainSummarySchema>;

export const previewFallbackEntrySchema = z.object({
  targetId: identifierSchema,
  targetName: z.string().min(1),
  primary: z.boolean()
});
export type PreviewFallbackEntry = z.infer<typeof previewFallbackEntrySchema>;

export const pilotYamlDiffSchema = z.object({
  changed: z.boolean(),
  addedLines: z.array(z.string()).max(400),
  removedLines: z.array(z.string()).max(400),
  unified: z.string()
});
export type PilotYamlDiff = z.infer<typeof pilotYamlDiffSchema>;

export const pilotPreviewResponseSchema = z.object({
  summary: z.object({
    activeChains: z.array(previewChainSummarySchema).max(200),
    pinnedAiDomains: z.array(z.string()).max(100),
    fallbackOrder: z.array(previewFallbackEntrySchema).max(33),
    aiLock: z.object({
      enabled: z.boolean(),
      targetId: identifierSchema,
      targetName: z.string().min(1),
      circuitBreaker: z.literal("REJECT")
    }),
    validationOk: z.boolean(),
    validationErrors: z.array(z.string()).max(20)
  }),
  validation: validateResponseSchema,
  redactedYaml: z.string(),
  redactedYamlPreview: z.string(),
  yamlDiff: pilotYamlDiffSchema
});
export type PilotPreviewResponse = z.infer<typeof pilotPreviewResponseSchema>;

export const rollbackPilotRequestSchema = z.object({
  targetPath: z.string().trim().min(1).max(4096).optional()
}).default({});
export type RollbackPilotRequest = z.output<typeof rollbackPilotRequestSchema>;

export const rollbackExecutionSchema = z.object({
  rolledBack: z.boolean(),
  restored: z.boolean(),
  reloaded: z.boolean(),
  targetPath: z.string().min(1),
  backupPath: z.string().min(1).nullable(),
  validation: validateResponseSchema.nullable(),
  diagnostics: z.array(pilotDiagnosticSchema)
});
export type RollbackExecution = z.infer<typeof rollbackExecutionSchema>;

export const supervisorHealthSchema = z.enum([
  "disabled",
  "stopped",
  "starting",
  "running",
  "backing-off",
  "rolling-back",
  "degraded"
]);
export type SupervisorHealth = z.infer<typeof supervisorHealthSchema>;

export const supervisorStatusSchema = z.object({
  health: supervisorHealthSchema,
  running: z.boolean(),
  pid: z.number().int().positive().nullable(),
  runtimeDir: z.string().min(1),
  activeConfigPath: z.string().min(1),
  lastKnownGoodPath: z.string().min(1),
  lastKnownGoodUpdatedAt: z.string().min(1).nullable(),
  controllerUrl: z.string().min(1),
  mixedPort: z.number().int().min(1).max(65535),
  restartCount: z.number().int().nonnegative(),
  consecutiveFailureCount: z.number().int().nonnegative(),
  recoveryCount: z.number().int().nonnegative(),
  lastRecoveryReason: z.enum(["sleep-wake", "network-change"]).nullable(),
  lastRecoveryAt: z.string().min(1).nullable(),
  lastExitReason: z.string().min(1).nullable(),
  lastError: z.string().min(1).nullable(),
  rollbackActive: z.boolean(),
  notice: z.string().min(1).nullable()
});
export type SupervisorStatus = z.infer<typeof supervisorStatusSchema>;

export const clashVergeDetectionSchema = z.object({
  running: z.boolean(),
  processes: z.array(z.string().min(1)).max(32),
  notice: z.string().min(1).nullable()
});
export type ClashVergeDetection = z.infer<typeof clashVergeDetectionSchema>;

export const pilotTunSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  stack: z.enum(["system", "gvisor", "mixed"]).default("system"),
  autoRoute: z.boolean().default(true),
  autoDetectInterface: z.boolean().default(true),
  strictRoute: z.boolean().default(false),
  dnsHijack: z.array(z.string().trim().min(1).max(128)).min(1).max(16).default(["any:53"])
});
export type PilotTunSettings = z.output<typeof pilotTunSettingsSchema>;
export type PilotTunSettingsInput = z.input<typeof pilotTunSettingsSchema>;

export function defaultPilotTunSettings(): PilotTunSettings {
  return pilotTunSettingsSchema.parse({});
}

export const pilotRuntimeSettingsSchema = z.object({
  managedMode: z.boolean().default(false),
  windowsAutostart: z.boolean().default(true),
  systemProxy: z.boolean().default(false),
  tun: pilotTunSettingsSchema.default(() => defaultPilotTunSettings())
});
export type PilotRuntimeSettings = z.output<typeof pilotRuntimeSettingsSchema>;
export type PilotRuntimeSettingsInput = z.input<typeof pilotRuntimeSettingsSchema>;

export const pilotRuntimeSettingsResponseSchema = z.object({
  settings: pilotRuntimeSettingsSchema,
  windowsAutostartSupported: z.boolean(),
  systemProxySupported: z.boolean()
});
export type PilotRuntimeSettingsResponse = z.infer<typeof pilotRuntimeSettingsResponseSchema>;

export const updatePilotRuntimeSettingsRequestSchema = z.object({
  managedMode: z.boolean().optional(),
  windowsAutostart: z.boolean().optional(),
  systemProxy: z.boolean().optional(),
  tun: pilotTunSettingsSchema.optional()
}).refine((value) => Object.values(value).some((entry) => entry !== undefined), {
  message: "at least one runtime setting must be provided"
});
export type UpdatePilotRuntimeSettingsRequest = z.output<typeof updatePilotRuntimeSettingsRequestSchema>;

export const runtimeProxyGroupSchema = z.object({
  name: z.string().min(1),
  now: z.string().min(1).nullable(),
  alive: z.boolean().nullable()
});
export type RuntimeProxyGroup = z.infer<typeof runtimeProxyGroupSchema>;

export const layerServiceModeSchema = z.enum(["attached-service", "managed-sidecar"]);
export type LayerServiceMode = z.infer<typeof layerServiceModeSchema>;

export const pilotRuntimeResponseSchema = z.object({
  generatedAt: z.string().min(1),
  serviceMode: layerServiceModeSchema,
  settings: pilotRuntimeSettingsSchema,
  clashVerge: clashVergeDetectionSchema,
  supervisor: supervisorStatusSchema,
  systemProxyOwned: z.boolean(),
  notices: z.array(z.string().min(1)).max(16),
  proxyGroups: z.array(runtimeProxyGroupSchema).max(16).default([])
});
export type PilotRuntimeResponse = z.infer<typeof pilotRuntimeResponseSchema>;

export const rollbackPilotResponseSchema = rollbackExecutionSchema.extend({
  runtime: pilotRuntimeResponseSchema
});
export type RollbackPilotResponse = z.infer<typeof rollbackPilotResponseSchema>;

export const cutoverPhaseSchema = z.enum([
  "idle",
  "preflight",
  "backing-up",
  "stopping-clash-verge",
  "applying-tun",
  "self-checking",
  "awaiting-confirmation",
  "committing",
  "committed",
  "rolling-back",
  "rolled-back",
  "failed"
]);
export type CutoverPhase = z.infer<typeof cutoverPhaseSchema>;

export const cutoverAuditEntrySchema = z.object({
  at: z.string().min(1),
  step: z.string().min(1),
  message: z.string().min(1)
});
export type CutoverAuditEntry = z.infer<typeof cutoverAuditEntrySchema>;

export const cutoverSelfCheckSchema = z.object({
  kernelHealthy: z.boolean(),
  controllerReachable: z.boolean(),
  exitIpProbe: z.boolean(),
  detail: z.string().min(1).nullable()
});
export type CutoverSelfCheck = z.infer<typeof cutoverSelfCheckSchema>;

export const cutoverStatusSchema = z.object({
  phase: cutoverPhaseSchema,
  running: z.boolean(),
  startedAt: z.string().min(1).nullable(),
  updatedAt: z.string().min(1),
  confirmationDeadlineAt: z.string().min(1).nullable(),
  backupDir: z.string().min(1).nullable(),
  timeoutSec: z.number().int().positive(),
  autoConfirm: z.boolean(),
  failureReason: z.string().min(1).nullable(),
  selfCheck: cutoverSelfCheckSchema.nullable(),
  audit: z.array(cutoverAuditEntrySchema).max(200)
});
export type CutoverStatus = z.infer<typeof cutoverStatusSchema>;

export const startCutoverRequestSchema = z.object({
  timeoutSec: z.number().int().min(5).max(300).default(30),
  autoConfirm: z.boolean().default(false)
});
export type StartCutoverRequest = z.output<typeof startCutoverRequestSchema>;
export type StartCutoverRequestInput = z.input<typeof startCutoverRequestSchema>;

export const rollbackAvailabilityResponseSchema = z.object({
  available: z.boolean(),
  managedMode: z.boolean(),
  backupPath: z.string().min(1).nullable(),
  updatedAt: z.string().min(1).nullable()
});
export type RollbackAvailabilityResponse = z.infer<typeof rollbackAvailabilityResponseSchema>;


export const simpleConnectionStateSchema = z.object({
  version: z.literal(1),
  state: z.enum(["connected", "disconnected"]),
  selectedNodeId: identifierSchema.nullable().default(null),
  updatedAt: z.string().min(1)
});
export type SimpleConnectionState = z.infer<typeof simpleConnectionStateSchema>;

export const clashVergeConflictMessage = "检测到 Clash Verge 正在运行，请先退出它的代理后再连接";

export const simpleConnectRequestSchema = z.object({
  nodeId: identifierSchema.optional()
});
export type SimpleConnectRequest = z.output<typeof simpleConnectRequestSchema>;
export type SimpleConnectRequestInput = z.input<typeof simpleConnectRequestSchema>;

export const simpleSelectNodeRequestSchema = z.object({
  nodeId: identifierSchema
});
export type SimpleSelectNodeRequest = z.output<typeof simpleSelectNodeRequestSchema>;

export const simpleConnectionResponseSchema = z.object({
  connected: z.boolean(),
  selectedNodeId: identifierSchema.nullable(),
  selectedNodeName: z.string().min(1).nullable(),
  model: pilotPublicModelSchema,
  runtime: pilotRuntimeResponseSchema,
  cutover: cutoverStatusSchema
});
export type SimpleConnectionResponse = z.infer<typeof simpleConnectionResponseSchema>;
