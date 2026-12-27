import { z } from "zod";

export const pilotClientHeaderName = "x-stormpetrel-client";
export const pilotClientHeaderValue = "web/1";
export const pilotControlTokenHeaderName = "x-stormpetrel-token";

export const modeSchema = z.enum(["rule", "global", "direct"]);
export type Mode = z.infer<typeof modeSchema>;

export const apiProblemSchema = z.object({
  type: z.literal("about:blank"),
  title: z.string(),
  status: z.number().int(),
  detail: z.string()
});
export type ApiProblem = z.infer<typeof apiProblemSchema>;

export const controllerHealthSchema = z.discriminatedUnion("connected", [
  z.object({
    connected: z.literal(true),
    version: z.string(),
    meta: z.boolean(),
    mode: modeSchema
  }),
  z.object({
    connected: z.literal(false),
    error: z.string().min(1)
  })
]);
export type ControllerHealth = z.infer<typeof controllerHealthSchema>;

export const healthResponseSchema = z.object({
  serverTime: z.string(),
  controller: controllerHealthSchema
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;

export const desktopPingResponseSchema = z.object({
  application: z.literal("stormpetrel"),
  protocol: z.literal(1)
});
export type DesktopPingResponse = z.infer<typeof desktopPingResponseSchema>;

export const overviewResponseSchema = z.object({
  version: z.string(),
  meta: z.boolean(),
  mode: modeSchema,
  logLevel: z.string(),
  mixedPort: z.number().int().nullable(),
  allowLan: z.boolean(),
  activeConnections: z.number().int().nonnegative(),
  uploadTotal: z.number().nonnegative(),
  downloadTotal: z.number().nonnegative(),
  memory: z.number().nonnegative()
});
export type OverviewResponse = z.infer<typeof overviewResponseSchema>;

export const proxyHistorySchema = z.object({
  time: z.string(),
  delay: z.number().int().nonnegative()
});
export type ProxyHistory = z.infer<typeof proxyHistorySchema>;

export const proxyEntrySchema = z.object({
  name: z.string().min(1),
  type: z.string().min(1),
  udp: z.boolean(),
  alive: z.boolean(),
  history: z.array(proxyHistorySchema),
  now: z.string().optional(),
  all: z.array(z.string()).optional(),
  hidden: z.boolean().optional(),
  icon: z.string().optional(),
  providerName: z.string().optional()
});
export type ProxyEntry = z.infer<typeof proxyEntrySchema>;

export const proxiesResponseSchema = z.object({
  proxies: z.array(proxyEntrySchema)
});
export type ProxiesResponse = z.infer<typeof proxiesResponseSchema>;

export const selectProxyRequestSchema = z.object({
  name: z.string().min(1).max(512)
});
export type SelectProxyRequest = z.infer<typeof selectProxyRequestSchema>;

export const delayResponseSchema = z.object({
  name: z.string(),
  delay: z.number().int().nonnegative(),
  url: z.url(),
  timeoutMs: z.number().int().positive()
});
export type DelayResponse = z.infer<typeof delayResponseSchema>;

export const ruleExtraSchema = z.object({
  disabled: z.boolean().optional(),
  hitCount: z.number().int().nonnegative().optional(),
  hitAt: z.union([z.string(), z.number()]).optional(),
  missCount: z.number().int().nonnegative().optional(),
  missAt: z.union([z.string(), z.number()]).optional()
});
export type RuleExtra = z.infer<typeof ruleExtraSchema>;

export const ruleEntrySchema = z.object({
  index: z.number().int().nonnegative(),
  type: z.string().min(1),
  payload: z.string(),
  proxy: z.string().min(1),
  size: z.number().int(),
  extra: ruleExtraSchema.optional()
});
export type RuleEntry = z.infer<typeof ruleEntrySchema>;

export const rulesResponseSchema = z.object({
  rules: z.array(ruleEntrySchema)
});
export type RulesResponse = z.infer<typeof rulesResponseSchema>;

export const setRuleStateRequestSchema = z.object({
  index: z.number().int().nonnegative(),
  disabled: z.boolean()
});
export type SetRuleStateRequest = z.infer<typeof setRuleStateRequestSchema>;

export const connectionMetadataSchema = z.object({
  network: z.string().optional(),
  type: z.string().optional(),
  sourceIP: z.string().optional(),
  sourcePort: z.string().optional(),
  destinationIP: z.string().optional(),
  destinationPort: z.string().optional(),
  host: z.string().optional(),
  process: z.string().optional(),
  processPath: z.string().optional(),
  sniffHost: z.string().optional()
});
export type ConnectionMetadata = z.infer<typeof connectionMetadataSchema>;

export const connectionEntrySchema = z.object({
  id: z.string().min(1),
  metadata: connectionMetadataSchema,
  upload: z.number().nonnegative(),
  download: z.number().nonnegative(),
  start: z.string(),
  chains: z.array(z.string()),
  providerChains: z.array(z.string()),
  rule: z.string(),
  rulePayload: z.string()
});
export type ConnectionEntry = z.infer<typeof connectionEntrySchema>;

export const connectionsResponseSchema = z.object({
  downloadTotal: z.number().nonnegative(),
  uploadTotal: z.number().nonnegative(),
  memory: z.number().nonnegative(),
  connections: z.array(connectionEntrySchema)
});
export type ConnectionsResponse = z.infer<typeof connectionsResponseSchema>;

export const updateModeRequestSchema = z.object({
  mode: modeSchema
});
export type UpdateModeRequest = z.infer<typeof updateModeRequestSchema>;

export const controllerSettingsSchema = z.object({
  baseUrl: z.string().min(1),
  secret: z.string().max(512).optional()
});
export type ControllerSettingsInput = z.input<typeof controllerSettingsSchema>;
export type ControllerSettings = z.output<typeof controllerSettingsSchema>;
