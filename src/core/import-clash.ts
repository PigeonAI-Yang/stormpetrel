import { parse } from "yaml";
import {
  pilotConfigSchema,
  unsupportedClashEntrySchema,
  type PilotConfig,
  type UnsupportedClashEntry
} from "../shared/pilot";

export interface ClashImportResult {
  readonly config: PilotConfig;
  readonly unsupported: UnsupportedClashEntry[];
}

export class ClashImportFormatError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ClashImportFormatError";
  }
}

interface ProxyCandidate {
  readonly index: number;
  readonly name: string;
  readonly type: string;
  readonly server: string;
  readonly port: number;
  readonly dialerProxy: string | null;
  readonly invalidDialerProxy: boolean;
  readonly rawConfig: Record<string, unknown>;
}

interface SupportedChainSource {
  readonly landing: ProxyCandidate;
  readonly relay: ProxyCandidate;
}

const managedBaseConfigKeys = new Set(["proxies", "proxy-groups", "rules"]);
const nonMachineTypes = new Set(["direct", "reject", "select", "selector", "url-test", "fallback", "load-balance", "relay"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function yamlToJsonValue(value: unknown): unknown {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => yamlToJsonValue(item));
  }
  if (isRecord(value)) {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) {
        output[key] = yamlToJsonValue(item);
      }
    }
    return output;
  }
  if (typeof value === "string" || typeof value === "boolean" || value === null) {
    return value;
  }
  return undefined;
}

function yamlToJsonObject(value: Record<string, unknown>): Record<string, unknown> {
  const converted = yamlToJsonValue(value);
  return isRecord(converted) ? converted : {};
}

function cleanText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const text = value.trim();
  return text === "" || text.length > maxLength ? null : text;
}

function parsePort(value: unknown): number | null {
  const port = typeof value === "number" ? value : typeof value === "string" ? Number.parseInt(value, 10) : Number.NaN;
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function stableHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function unsupported(name: string, type: string | null, reason: string): UnsupportedClashEntry {
  return unsupportedClashEntrySchema.parse({ name, type, reason });
}

function candidateFromEntry(entry: unknown, index: number): { candidate?: ProxyCandidate; problems: UnsupportedClashEntry[] } {
  const label = `第 ${index + 1} 项`;
  if (!isRecord(entry)) {
    return { problems: [unsupported(label, null, "不是有效的机器配置")] };
  }

  const name = cleanText(entry.name, 256);
  const type = cleanText(entry.type, 64);
  const server = cleanText(entry.server, 512);
  const port = parsePort(entry.port);
  if (name === null || type === null || server === null || port === null) {
    const missing: string[] = [];
    if (name === null) {
      missing.push("名称");
    }
    if (type === null) {
      missing.push("类型");
    }
    if (server === null) {
      missing.push("服务器");
    }
    if (port === null) {
      missing.push("端口");
    }
    return { problems: [unsupported(name ?? label, type, `缺少或无法识别${missing.join("、")}，没有导入`)] };
  }
  if (nonMachineTypes.has(type.toLowerCase())) {
    return { problems: [unsupported(name, type, "这是路由组或内置目标，不是可导入的机器")] };
  }

  const rawConfig = yamlToJsonObject(entry);
  delete rawConfig.name;
  delete rawConfig.type;
  delete rawConfig.server;
  delete rawConfig.port;
  delete rawConfig["dialer-proxy"];

  const dialerValue = entry["dialer-proxy"];
  let dialerProxy: string | null = null;
  let invalidDialerProxy = false;
  if (typeof dialerValue === "string" && dialerValue.trim() !== "") {
    dialerProxy = dialerValue.trim();
  } else if (dialerValue !== undefined && dialerValue !== null && dialerValue !== "") {
    invalidDialerProxy = true;
  }

  return {
    candidate: { index, name, type, server, port, dialerProxy, invalidDialerProxy, rawConfig },
    problems: []
  };
}

function uniqueId(prefix: string, seed: string, used: ReadonlySet<string>): string {
  const base = `${prefix}-${stableHash(seed)}`;
  if (!used.has(base)) {
    return base;
  }
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!used.has(candidate)) {
      return candidate;
    }
  }
  throw new ClashImportFormatError("unable to allocate stable pilot identifiers");
}

function uniqueChainName(baseName: string, usedNames: ReadonlySet<string>): string {
  const base = `${baseName}（原链路）`.slice(0, 240);
  if (!usedNames.has(base)) {
    return base;
  }
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${baseName.slice(0, 220)}（原链路 ${suffix}）`;
    if (!usedNames.has(candidate)) {
      return candidate;
    }
  }
  throw new ClashImportFormatError("unable to allocate unique chain names");
}

export function importClashProfile(yamlText: string): ClashImportResult {
  let document: unknown;
  try {
    document = parse(yamlText);
  } catch {
    throw new ClashImportFormatError("配置文件不是有效的 YAML");
  }
  if (!isRecord(document)) {
    throw new ClashImportFormatError("配置文件顶层必须是 Clash 配置对象");
  }

  const problems: UnsupportedClashEntry[] = [];
  const candidates: ProxyCandidate[] = [];
  const proxiesValue = document.proxies;
  if (Array.isArray(proxiesValue)) {
    const seenNames = new Set<string>();
    for (const [index, entry] of proxiesValue.entries()) {
      const parsed = candidateFromEntry(entry, index);
      problems.push(...parsed.problems);
      if (parsed.candidate === undefined) {
        continue;
      }
      if (seenNames.has(parsed.candidate.name)) {
        problems.push(unsupported(parsed.candidate.name, parsed.candidate.type, "机器名称重复，后出现的条目没有导入"));
        continue;
      }
      seenNames.add(parsed.candidate.name);
      candidates.push(parsed.candidate);
    }
  } else if (proxiesValue !== undefined) {
    problems.push(unsupported("proxies", null, "proxies 不是列表，无法读取其中的机器"));
  }

  const providersValue = document["proxy-providers"];
  if (isRecord(providersValue)) {
    for (const providerName of Object.keys(providersValue).sort()) {
      const cleanProviderName = cleanText(providerName, 256) ?? "未命名订阅";
      problems.push(unsupported(cleanProviderName, "proxy-provider", "订阅形式的机器暂不展开导入"));
    }
  }

  const candidatesByName = new Map(candidates.map((candidate) => [candidate.name, candidate]));
  const chainSources: SupportedChainSource[] = [];
  for (const candidate of candidates) {
    if (candidate.invalidDialerProxy) {
      problems.push(unsupported(candidate.name, candidate.type, "dialer-proxy 不是有效的机器名，原链路没有导入"));
      continue;
    }
    if (candidate.dialerProxy === null) {
      continue;
    }
    if (candidate.dialerProxy === candidate.name) {
      problems.push(unsupported(candidate.name, candidate.type, "原链路指向机器自身，没有导入"));
      continue;
    }
    const relay = candidatesByName.get(candidate.dialerProxy);
    if (relay === undefined) {
      problems.push(unsupported(candidate.name, candidate.type, "原链路指向的中转机器不存在，链路没有导入"));
      continue;
    }
    if (relay.dialerProxy !== null || relay.invalidDialerProxy) {
      problems.push(unsupported(candidate.name, candidate.type, "原链路超过两跳，当前模型无法完整表示，链路没有导入"));
      continue;
    }
    chainSources.push({ landing: candidate, relay });
  }

  const landingNames = new Set(chainSources.map((chain) => chain.landing.name));
  const relayNames = new Set(chainSources.map((chain) => chain.relay.name));
  const usedNodeIds = new Set<string>();
  const nodes = candidates.map((candidate) => {
    const id = uniqueId("node", `${candidate.name}\n${candidate.type}\n${candidate.server}\n${candidate.port}`, usedNodeIds);
    usedNodeIds.add(id);
    return {
      id,
      name: candidate.name,
      type: candidate.type,
      server: candidate.server,
      port: candidate.port,
      role: landingNames.has(candidate.name) ? "landing" : relayNames.has(candidate.name) ? "relay" : "direct",
      enabled: true,
      rawConfig: candidate.rawConfig
    };
  });

  const nodeIdByName = new Map(nodes.map((node) => [node.name, node.id]));
  const usedNames = new Set(nodes.map((node) => node.name));
  const usedChainIds = new Set<string>();
  const chains = chainSources.map((chainSource) => {
    const chainName = uniqueChainName(chainSource.landing.name, usedNames);
    usedNames.add(chainName);
    const relayNodeId = nodeIdByName.get(chainSource.relay.name);
    const landingNodeId = nodeIdByName.get(chainSource.landing.name);
    if (relayNodeId === undefined || landingNodeId === undefined) {
      throw new ClashImportFormatError("internal import invariant violated while mapping chain nodes");
    }
    const id = uniqueId("chain", `${chainSource.landing.name}\n${chainSource.relay.name}`, usedChainIds);
    usedChainIds.add(id);
    return {
      id,
      name: chainName,
      relayNodeId,
      landingNodeId,
      enabled: true
    };
  });

  const baseConfig: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(document)) {
    if (!managedBaseConfigKeys.has(key) && value !== undefined) {
      baseConfig[key] = yamlToJsonValue(value);
    }
  }

  const firstDirectNode = nodes.find((node) => node.role === "direct");
  const defaultTargetId = firstDirectNode?.id ?? chains[0]?.id ?? nodes[0]?.id ?? "unassigned";
  const config = pilotConfigSchema.parse({
    nodes,
    chains,
    aiLock: {
      enabled: false,
      targetId: defaultTargetId
    },
    dailyFailover: {
      primaryId: defaultTargetId,
      backupIds: [],
      healthCheckUrl: "http://www.gstatic.com/generate_204",
      intervalSec: 60,
      toleranceMs: 100
    },
    baseConfig
  });

  return { config, unsupported: problems };
}
