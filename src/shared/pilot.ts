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

export const aiLockPolicySchema = z.object({
  enabled: z.boolean(),
  targetId: identifierSchema,
  domains: z.array(z.string().trim().min(1).max(253)).default([...defaultAiLockDomains]),
  circuitBreaker: z.literal("REJECT").default("REJECT")
});
export type AiLockPolicy = z.output<typeof aiLockPolicySchema>;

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
    if (typeof value === "object" && value !== null && !Array.isArray(value) && "config" in value) {
      return value;
    }
    return { config: value };
  },
  z.object({
    config: pilotConfigSchema,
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

export const pilotRuntimeSettingsSchema = z.object({
  managedMode: z.boolean().default(false),
  windowsAutostart: z.boolean().default(false),
  systemProxy: z.boolean().default(false)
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
  systemProxy: z.boolean().optional()
}).refine((value) => Object.values(value).some((entry) => entry !== undefined), {
  message: "at least one runtime setting must be provided"
});
export type UpdatePilotRuntimeSettingsRequest = z.output<typeof updatePilotRuntimeSettingsRequestSchema>;

export const pilotRuntimeResponseSchema = z.object({
  generatedAt: z.string().min(1),
  settings: pilotRuntimeSettingsSchema,
  clashVerge: clashVergeDetectionSchema,
  supervisor: supervisorStatusSchema,
  systemProxyOwned: z.boolean(),
  notices: z.array(z.string().min(1)).max(16)
});
export type PilotRuntimeResponse = z.infer<typeof pilotRuntimeResponseSchema>;
