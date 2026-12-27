import { stringify } from "yaml";
import {
  aiExitIpDriftMessage,
  aiLockHasExitIpDrift,
  compileResponseSchema,
  pilotConfigSchema,
  type CompileResponse,
  pilotTunSettingsSchema,
  type PilotChain,
  type PilotConfig,
  type PilotNode,
  type PilotTunSettings,
  type PilotTunSettingsInput
} from "../shared/pilot";

export const aiLockGroupName = "AI-LOCK";
export const dailyAutoGroupName = "DAILY-AUTO";
export const proxyGroupName = "PROXY";
export const exitIpProbeGroupName = "STORM-PETREL-PROBE";
export const exitIpProbeHost = "ipapi.co";
export const exitIpProbeRule = `DOMAIN-SUFFIX,${exitIpProbeHost},${exitIpProbeGroupName}`;

const managedConfigKeys = new Set(["proxies", "proxy-groups", "rules", "tun"]);
const reservedProxyNames = new Set([
  aiLockGroupName,
  dailyAutoGroupName,
  proxyGroupName,
  exitIpProbeGroupName,
  "DIRECT",
  "REJECT",
  "GLOBAL"
]);

const privateRules = [
  "DOMAIN-SUFFIX,localhost,DIRECT",
  "DOMAIN-SUFFIX,local,DIRECT",
  "IP-CIDR,127.0.0.0/8,DIRECT,no-resolve",
  "IP-CIDR,10.0.0.0/8,DIRECT,no-resolve",
  "IP-CIDR,172.16.0.0/12,DIRECT,no-resolve",
  "IP-CIDR,192.168.0.0/16,DIRECT,no-resolve",
  "IP-CIDR,169.254.0.0/16,DIRECT,no-resolve",
  "IP-CIDR,224.0.0.0/4,DIRECT,no-resolve",
  "IP-CIDR6,::1/128,DIRECT,no-resolve",
  "IP-CIDR6,fc00::/7,DIRECT,no-resolve",
  "IP-CIDR6,fe80::/10,DIRECT,no-resolve"
] as const;

export class PilotConfigError extends Error {
  public readonly issues: readonly string[];

  public constructor(issues: readonly string[]) {
    super(`invalid pilot config: ${issues.join("; ")}`);
    this.name = "PilotConfigError";
    this.issues = issues;
  }
}

function recordFromUnknown(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

function stabilizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stabilizeJson(item));
  }
  if (typeof value === "object" && value !== null) {
    const input = recordFromUnknown(value);
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(input).sort()) {
      output[key] = stabilizeJson(input[key]);
    }
    return output;
  }
  return value;
}

function addDuplicateErrors(values: readonly string[], label: string, errors: string[]): void {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      duplicates.add(value);
    }
    seen.add(value);
  }
  for (const duplicate of [...duplicates].sort()) {
    errors.push(`${label} must be unique; duplicate value ${JSON.stringify(duplicate)}`);
  }
}

function validateReservedName(name: string, owner: string, errors: string[]): void {
  if (reservedProxyNames.has(name)) {
    errors.push(`${owner} name ${JSON.stringify(name)} collides with a reserved mihomo target`);
  }
}

function isValidDomain(domain: string): boolean {
  if (domain.length > 253 || domain.startsWith(".") || domain.endsWith(".")) {
    return false;
  }
  return domain.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function normalizedDomains(domains: readonly string[], errors: string[]): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const rawDomain of domains) {
    const domain = rawDomain.trim().toLowerCase();
    if (!isValidDomain(domain)) {
      errors.push(`ai lock domain ${JSON.stringify(rawDomain)} must be a plain lowercase hostname without wildcards or schemes`);
      continue;
    }
    if (!seen.has(domain)) {
      seen.add(domain);
      normalized.push(domain);
    }
  }
  return normalized;
}

function nodeToProxy(node: PilotNode): Record<string, unknown> {
  const proxy: Record<string, unknown> = {
    ...recordFromUnknown(stabilizeJson(node.rawConfig)),
    name: node.name,
    type: node.type,
    server: node.server,
    port: node.port
  };
  return proxy;
}

function targetName(
  targetId: string,
  label: string,
  nodesById: ReadonlyMap<string, PilotNode>,
  chainsById: ReadonlyMap<string, PilotChain>,
  errors: string[]
): string | null {
  const node = nodesById.get(targetId);
  if (node !== undefined) {
    if (node.role === "relay") {
      errors.push(`${label} ${JSON.stringify(targetId)} must reference a direct node or enabled chain, not a relay node`);
      return null;
    }
    if (!node.enabled) {
      errors.push(`${label} ${JSON.stringify(targetId)} references a disabled node`);
      return null;
    }
    return node.name;
  }

  const chain = chainsById.get(targetId);
  if (chain !== undefined) {
    if (!chain.enabled) {
      errors.push(`${label} ${JSON.stringify(targetId)} references a disabled chain`);
      return null;
    }
    return chain.name;
  }

  errors.push(`${label} ${JSON.stringify(targetId)} does not reference a direct node or enabled chain`);
  return null;
}

function requireProxy(proxiesByNodeId: ReadonlyMap<string, Record<string, unknown>>, nodeId: string): Record<string, unknown> {
  const proxy = proxiesByNodeId.get(nodeId);
  if (proxy === undefined) {
    throw new Error(`internal compiler invariant violated: missing compiled node ${nodeId}`);
  }
  return proxy;
}

function requireNode(nodesById: ReadonlyMap<string, PilotNode>, nodeId: string): PilotNode {
  const node = nodesById.get(nodeId);
  if (node === undefined) {
    throw new Error(`internal compiler invariant violated: missing node ${nodeId}`);
  }
  return node;
}

function validateReferences(config: PilotConfig): string[] {
  const errors: string[] = [];
  const nodesById = new Map(config.nodes.map((node) => [node.id, node]));
  const chainsById = new Map(config.chains.map((chain) => [chain.id, chain]));

  addDuplicateErrors(config.nodes.map((node) => node.id), "node ids", errors);
  addDuplicateErrors(config.nodes.map((node) => node.name), "node names", errors);
  addDuplicateErrors(config.chains.map((chain) => chain.id), "chain ids", errors);
  addDuplicateErrors(config.chains.map((chain) => chain.name), "chain names", errors);
  addDuplicateErrors([...config.nodes.map((node) => node.id), ...config.chains.map((chain) => chain.id)], "node and chain ids", errors);
  addDuplicateErrors([...config.nodes.map((node) => node.name), ...config.chains.map((chain) => chain.name)], "node and chain names", errors);

  for (const node of config.nodes) {
    validateReservedName(node.name, `node ${node.id}`, errors);
    if (Object.hasOwn(node.rawConfig, "dialer-proxy")) {
      errors.push(`node ${node.id} rawConfig must not contain dialer-proxy; model relay topology with PilotChain instead`);
    }
  }
  for (const chain of config.chains) {
    validateReservedName(chain.name, `chain ${chain.id}`, errors);

    if (chain.relayNodeId === chain.landingNodeId) {
      errors.push(`chain ${chain.id} cannot use the same node as relay and landing`);
    }

    const landing = nodesById.get(chain.landingNodeId);
    if (landing === undefined) {
      errors.push(`chain ${chain.id} landingNodeId ${JSON.stringify(chain.landingNodeId)} does not reference a node`);
    } else {
      if (landing.role !== "landing") {
        errors.push(`chain ${chain.id} landingNodeId ${JSON.stringify(chain.landingNodeId)} must reference a landing node`);
      }
      if (chain.enabled && !landing.enabled) {
        errors.push(`chain ${chain.id} is enabled but landing node ${JSON.stringify(chain.landingNodeId)} is disabled`);
      }
    }

    if (chain.relayNodeId !== undefined) {
      const relay = nodesById.get(chain.relayNodeId);
      if (relay === undefined) {
        errors.push(`chain ${chain.id} relayNodeId ${JSON.stringify(chain.relayNodeId)} does not reference a node`);
      } else {
        if (relay.role !== "relay") {
          errors.push(`chain ${chain.id} relayNodeId ${JSON.stringify(chain.relayNodeId)} must reference a relay node`);
        }
        if (chain.enabled && !relay.enabled) {
          errors.push(`chain ${chain.id} is enabled but relay node ${JSON.stringify(chain.relayNodeId)} is disabled`);
        }
      }
    }
  }

  targetName(config.aiLock.targetId, "ai lock target", nodesById, chainsById, errors);
  targetName(config.dailyFailover.primaryId, "daily failover primary", nodesById, chainsById, errors);

  const backupSeen = new Set<string>();
  for (const backupId of config.dailyFailover.backupIds) {
    if (backupId === config.dailyFailover.primaryId) {
      errors.push(`daily failover backup ${JSON.stringify(backupId)} duplicates the primary target`);
    }
    if (backupSeen.has(backupId)) {
      errors.push(`daily failover backup ids must be unique; duplicate value ${JSON.stringify(backupId)}`);
    }
    backupSeen.add(backupId);
    targetName(backupId, "daily failover backup", nodesById, chainsById, errors);
  }

  normalizedDomains(config.aiLock.domains, errors);
  return errors;
}

function compileChainProxy(
  chain: PilotChain,
  nodesById: ReadonlyMap<string, PilotNode>,
  proxiesByNodeId: ReadonlyMap<string, Record<string, unknown>>
): Record<string, unknown> {
  const landingProxy = requireProxy(proxiesByNodeId, chain.landingNodeId);
  const proxy: Record<string, unknown> = {
    ...recordFromUnknown(stabilizeJson(landingProxy)),
    name: chain.name
  };
  if (chain.relayNodeId !== undefined) {
    proxy["dialer-proxy"] = requireNode(nodesById, chain.relayNodeId).name;
  }
  return proxy;
}

function parsePilotConfig(input: unknown): PilotConfig {
  const parsed = pilotConfigSchema.safeParse(input);
  if (!parsed.success) {
    throw new PilotConfigError(parsed.error.issues.map((issue) => {
      const path = issue.path.map((part) => String(part)).join(".");
      return `${path === "" ? "config" : path}: ${issue.message}`;
    }));
  }
  return parsed.data;
}

export interface CompilePilotOptions {
  readonly tun?: PilotTunSettingsInput;
}

function tunConfig(tun: PilotTunSettings): Record<string, unknown> {
  return {
    "auto-detect-interface": tun.autoDetectInterface,
    "auto-route": tun.autoRoute,
    "dns-hijack": [...tun.dnsHijack],
    enable: tun.enabled,
    stack: tun.stack,
    "strict-route": tun.strictRoute
  };
}

function fallbackTunDnsConfig(): Record<string, unknown> {
  return {
    "enhanced-mode": "fake-ip",
    enable: true,
    nameserver: ["223.5.5.5", "119.29.29.29"]
  };
}

export function compilePilotConfig(input: unknown, options: CompilePilotOptions = {}): CompileResponse {
  const config = parsePilotConfig(input);
  const tun = pilotTunSettingsSchema.parse(options.tun ?? {});
  const errors = validateReferences(config);
  if (errors.length > 0) {
    throw new PilotConfigError(errors);
  }

  const nodesById = new Map(config.nodes.map((node) => [node.id, node]));
  const chainsById = new Map(config.chains.map((chain) => [chain.id, chain]));
  const enabledNodes = config.nodes.filter((node) => node.enabled);
  const enabledChains = config.chains.filter((chain) => chain.enabled);
  const proxiesByNodeId = new Map(enabledNodes.map((node) => [node.id, nodeToProxy(node)]));

  const nodeProxies = enabledNodes.map((node) => requireProxy(proxiesByNodeId, node.id));
  const chainProxies = enabledChains.map((chain) => compileChainProxy(chain, nodesById, proxiesByNodeId));
  const proxies = [...nodeProxies, ...chainProxies];

  const policyErrors: string[] = [];
  const aiTargetName = targetName(config.aiLock.targetId, "ai lock target", nodesById, chainsById, policyErrors);
  const dailyPrimaryName = targetName(config.dailyFailover.primaryId, "daily failover primary", nodesById, chainsById, policyErrors);
  const dailyBackupNames = config.dailyFailover.backupIds.map((backupId) => targetName(
    backupId,
    "daily failover backup",
    nodesById,
    chainsById,
    policyErrors
  ));
  if (policyErrors.length > 0 || aiTargetName === null || dailyPrimaryName === null || dailyBackupNames.some((name) => name === null)) {
    throw new Error("internal compiler invariant violated: policy validation passed but target resolution failed");
  }

  const directNames = enabledNodes.filter((node) => node.role === "direct").map((node) => node.name);
  const chainNames = enabledChains.map((chain) => chain.name);
  const proxyGroupMembers = [
    dailyAutoGroupName,
    ...directNames,
    ...chainNames,
    "DIRECT"
  ];

  const proxyGroups = [
    {
      name: aiLockGroupName,
      type: "fallback",
      proxies: [aiTargetName, config.aiLock.circuitBreaker],
      "empty-fallback": config.aiLock.circuitBreaker
    },
    {
      name: dailyAutoGroupName,
      type: "fallback",
      proxies: [dailyPrimaryName, ...dailyBackupNames],
      url: config.dailyFailover.healthCheckUrl,
      interval: config.dailyFailover.intervalSec,
      tolerance: config.dailyFailover.toleranceMs
    },
    {
      name: proxyGroupName,
      type: "select",
      proxies: proxyGroupMembers
    },
    {
      name: exitIpProbeGroupName,
      type: "select",
      hidden: true,
      proxies: [...enabledNodes.map((node) => node.name), ...chainNames]
    }
  ];

  const domainErrors: string[] = [];
  const aiDomains = normalizedDomains(config.aiLock.domains, domainErrors);
  if (domainErrors.length > 0) {
    throw new Error("internal compiler invariant violated: domain validation passed but normalization failed");
  }
  const exitIpDrifted = aiLockHasExitIpDrift(config.aiLock);
  const aiRuleTarget = exitIpDrifted ? config.aiLock.circuitBreaker : aiLockGroupName;
  const aiRules = config.aiLock.enabled
    ? aiDomains.map((domain) => `DOMAIN-SUFFIX,${domain},${aiRuleTarget}`)
    : [];
  const rules = [exitIpProbeRule, ...aiRules, ...privateRules, `MATCH,${proxyGroupName}`];

  const compiledConfig: Record<string, unknown> = {};
  for (const key of Object.keys(config.baseConfig).sort()) {
    if (!managedConfigKeys.has(key)) {
      compiledConfig[key] = stabilizeJson(config.baseConfig[key]);
    }
  }
  if (tun.enabled) {
    if (compiledConfig.dns === undefined) {
      compiledConfig.dns = fallbackTunDnsConfig();
    }
    compiledConfig.tun = tunConfig(tun);
  }
  compiledConfig.proxies = proxies.map((proxy) => stabilizeJson(proxy));
  compiledConfig["proxy-groups"] = proxyGroups.map((group) => stabilizeJson(group));
  compiledConfig.rules = rules;

  return compileResponseSchema.parse({
    yaml: stringify(compiledConfig, { indent: 2, lineWidth: 0 }),
    diagnostics: exitIpDrifted ? [{ stage: "compile", message: aiExitIpDriftMessage }] : []
  });
}
