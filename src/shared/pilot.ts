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
