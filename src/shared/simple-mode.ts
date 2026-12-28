import type { NodeProbeResult, PilotPublicNode } from "./pilot";

export const interfaceModes = ["simple", "professional"] as const;
export type InterfaceMode = (typeof interfaceModes)[number];

export function isInterfaceMode(value: unknown): value is InterfaceMode {
  return typeof value === "string" && (interfaceModes as readonly string[]).includes(value);
}

const informationalNamePatterns: readonly RegExp[] = [
  /(剩余|剩下|可用|已用|使用).{0,5}流量|流量.{0,5}(剩余|剩下|总量|使用)/i,
  /(套餐|订阅|账号).{0,8}(到期|过期|有效|续费)|(到期|过期|有效|续费).{0,8}(套餐|订阅|账号)/i,
  /(官网|官方网站|官方站|网址|网站|订阅地址|邀请链接|注册地址)/i,
  /(广告|推广|优惠|折扣|活动|返利|红包|拼车)/i,
  /(客服|工单|公告|通知|教程|文档|帮助中心|用户中心)/i,
  /(qq群|微信群|电报群|tg群|telegram群|频道)/i,
  /(请勿|不要使用|不要用|禁止).{0,12}(连接|使用)/i
];

function normalizedText(value: string): string {
  return value.trim().toLowerCase();
}

export function isInformationalNodeName(name: string): boolean {
  const normalized = normalizedText(name);
  return informationalNamePatterns.some((pattern) => pattern.test(normalized));
}

function isPlaceholderServer(server: string): boolean {
  const normalized = normalizedText(server).replace(/^\[|\]$/g, "");
  return normalized === "localhost"
    || normalized === "0.0.0.0"
    || normalized === "::1"
    || normalized.startsWith("127.");
}

type SimpleNodeShape = Pick<PilotPublicNode, "id" | "name" | "server" | "role" | "enabled">;

export function isInformationalNode(node: Pick<SimpleNodeShape, "name" | "server">): boolean {
  return isInformationalNodeName(node.name) || isPlaceholderServer(node.server);
}

export function isSimpleConnectableNode(node: SimpleNodeShape): boolean {
  return node.enabled && node.role !== "relay" && !isInformationalNode(node);
}

const regionMatchers: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: "香港", pattern: /香港|hong\s*kong|\bhk\b/i },
  { label: "台湾", pattern: /台湾|台北|taiwan|\btw\b/i },
  { label: "日本", pattern: /日本|东京|大阪|japan|\bjp\b/i },
  { label: "新加坡", pattern: /新加坡|狮城|singapore|\bsg\b/i },
  { label: "美国", pattern: /美国|美西|美东|united\s+states|\busa?\b|los\s+angeles|san\s+francisco|new\s+york|silicon\s+valley|洛杉矶|旧金山|纽约|硅谷/i },
  { label: "韩国", pattern: /韩国|首尔|korea|\bkr\b/i },
  { label: "英国", pattern: /英国|伦敦|united\s+kingdom|\buk\b|\bgb\b/i },
  { label: "德国", pattern: /德国|法兰克福|germany|\bde\b|frankfurt/i },
  { label: "法国", pattern: /法国|巴黎|france|\bfr\b|paris/i },
  { label: "加拿大", pattern: /加拿大|多伦多|温哥华|canada|\bca\b|toronto|vancouver/i },
  { label: "澳大利亚", pattern: /澳大利亚|澳洲|悉尼|australia|\bau\b|sydney/i },
  { label: "荷兰", pattern: /荷兰|阿姆斯特丹|netherlands|\bnl\b|amsterdam/i },
  { label: "俄罗斯", pattern: /俄罗斯|莫斯科|russia|\bru\b|moscow/i },
  { label: "印度", pattern: /印度|孟买|india|\bin\b|mumbai/i },
  { label: "土耳其", pattern: /土耳其|伊斯坦布尔|turkey|\btr\b|istanbul/i },
  { label: "阿联酋", pattern: /阿联酋|迪拜|uae|\bae\b|dubai/i }
];

export function simpleNodeRegion(name: string): string | null {
  const normalized = name.trim();
  if (normalized === "") {
    return null;
  }
  return regionMatchers.find((matcher) => matcher.pattern.test(normalized))?.label ?? null;
}

const countryCodeLabels: Readonly<Record<string, string>> = {
  AE: "阿联酋",
  AU: "澳大利亚",
  CA: "加拿大",
  DE: "德国",
  FR: "法国",
  GB: "英国",
  HK: "香港",
  IN: "印度",
  JP: "日本",
  KR: "韩国",
  NL: "荷兰",
  RU: "俄罗斯",
  SG: "新加坡",
  TR: "土耳其",
  TW: "台湾",
  UK: "英国",
  US: "美国"
};

export function exitCountryLabel(country: string | null): string | null {
  if (country === null || country.trim() === "") {
    return null;
  }
  const normalized = country.trim();
  return countryCodeLabels[normalized.toUpperCase()] ?? simpleNodeRegion(normalized) ?? normalized;
}

export interface SimpleNodeEntry {
  readonly node: PilotPublicNode;
  readonly probe: NodeProbeResult | undefined;
  readonly latencyMs: number | null;
  readonly regionLabel: string | null;
  readonly recommended: boolean;
}

function latencyRank(probe: NodeProbeResult | undefined): number {
  if (probe?.alive === true && probe.delayMs !== null) {
    return 0;
  }
  if (probe?.alive === true) {
    return 1;
  }
  if (probe === undefined) {
    return 2;
  }
  return 3;
}

function compareNodes(left: SimpleNodeEntry, right: SimpleNodeEntry): number {
  const rankDifference = latencyRank(left.probe) - latencyRank(right.probe);
  if (rankDifference !== 0) {
    return rankDifference;
  }
  if (left.latencyMs !== null && right.latencyMs !== null && left.latencyMs !== right.latencyMs) {
    return left.latencyMs - right.latencyMs;
  }
  return left.node.name.localeCompare(right.node.name, "zh-Hans-CN");
}

export function buildSimpleNodeEntries(
  nodes: readonly PilotPublicNode[],
  statuses: Readonly<Record<string, NodeProbeResult>>
): SimpleNodeEntry[] {
  const entries = nodes
    .filter((node) => isSimpleConnectableNode(node))
    .map((node) => {
      const probe = statuses[node.id];
      return {
        node,
        probe,
        latencyMs: probe?.alive === true ? probe.delayMs : null,
        regionLabel: simpleNodeRegion(node.name),
        recommended: false
      };
    })
    .sort(compareNodes);
  const fastest = entries.find((entry) => entry.probe?.alive === true && entry.probe.delayMs !== null);
  if (fastest === undefined) {
    return entries;
  }
  return entries.map((entry) => entry.node.id === fastest.node.id ? { ...entry, recommended: true } : entry);
}

export function fastestSimpleNodeId(
  nodes: readonly PilotPublicNode[],
  statuses: Readonly<Record<string, NodeProbeResult>>
): string | null {
  return buildSimpleNodeEntries(nodes, statuses).find((entry) => entry.recommended)?.node.id ?? null;
}
