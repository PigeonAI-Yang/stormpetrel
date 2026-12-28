import { describe, expect, test } from "bun:test";
import type { NodeProbeResult, PilotPublicNode } from "../src/shared/pilot";
import {
  buildSimpleNodeEntries,
  exitCountryLabel,
  fastestSimpleNodeId,
  isInformationalNodeName,
  simpleNodeRegion
} from "../src/shared/simple-mode";
import { loadInterfaceMode, saveInterfaceMode, type KeyValueStorage } from "../src/web/api";

function node(id: string, name: string, overrides: Partial<PilotPublicNode> = {}): PilotPublicNode {
  return {
    id,
    name,
    type: "ss",
    server: `${id}.example.test`,
    port: 443,
    role: "direct",
    enabled: true,
    ...overrides
  };
}

function probe(name: string, delayMs: number | null, alive = delayMs !== null): NodeProbeResult {
  return {
    name,
    alive,
    delayMs,
    exitIp: alive ? "203.0.113.10" : null,
    exitCountry: alive ? "JP" : null,
    checkedAt: "2026-12-28T10:00:00.000Z",
    error: alive ? null : "timeout"
  };
}

describe("simple mode node filtering", () => {
  test("removes subscription information, advertisements, disabled nodes and relay-only infrastructure", () => {
    const nodes = [
      node("hk", "香港 01"),
      node("traffic", "剩余流量：88.8 GB"),
      node("expire", "套餐到期：2027-01-01"),
      node("site", "官网地址：example.com"),
      node("ad", "新年优惠活动"),
      node("relay", "上海入口", { role: "relay" }),
      node("disabled", "日本 02", { enabled: false })
    ];

    const entries = buildSimpleNodeEntries(nodes, {});

    expect(entries.map((entry) => entry.node.id)).toEqual(["hk"]);
    expect(isInformationalNodeName("剩余流量：88.8 GB")).toBe(true);
    expect(isInformationalNodeName("香港 01")).toBe(false);
  });

  test("sorts measured nodes by latency, keeps unchecked before dead nodes, and recommends only the fastest measured node", () => {
    const nodes = [
      node("offline", "美国 01"),
      node("slow", "日本慢节点"),
      node("fast", "香港快节点"),
      node("unchecked", "新加坡 01")
    ];
    const statuses = {
      offline: probe("美国 01", null, false),
      slow: probe("日本慢节点", 180),
      fast: probe("香港快节点", 42)
    };

    const entries = buildSimpleNodeEntries(nodes, statuses);

    expect(entries.map((entry) => entry.node.id)).toEqual(["fast", "slow", "unchecked", "offline"]);
    expect(entries.find((entry) => entry.node.id === "fast")?.recommended).toBe(true);
    expect(entries.filter((entry) => entry.recommended)).toHaveLength(1);
    expect(fastestSimpleNodeId(nodes, statuses)).toBe("fast");
  });

  test("does not mark a recommendation when no measured alive node exists", () => {
    const nodes = [node("dead", "香港 01"), node("unchecked", "日本 01")];
    const entries = buildSimpleNodeEntries(nodes, { dead: probe("香港 01", null, false) });

    expect(entries.every((entry) => !entry.recommended)).toBe(true);
    expect(fastestSimpleNodeId(nodes, { dead: probe("香港 01", null, false) })).toBeNull();
  });
});

describe("simple mode plain-language region labels", () => {
  test("parses common Chinese and abbreviated node regions", () => {
    expect(simpleNodeRegion("香港 01")).toBe("香港");
    expect(simpleNodeRegion("JP-东京-03")).toBe("日本");
    expect(simpleNodeRegion("Singapore 02")).toBe("新加坡");
    expect(simpleNodeRegion("美国洛杉矶 A")).toBe("美国");
    expect(simpleNodeRegion("冷门节点")).toBeNull();
  });

  test("maps real exit country codes and preserves unknown text", () => {
    expect(exitCountryLabel("JP")).toBe("日本");
    expect(exitCountryLabel("us")).toBe("美国");
    expect(exitCountryLabel("Moonland")).toBe("Moonland");
    expect(exitCountryLabel(null)).toBeNull();
  });
});

describe("interface mode persistence", () => {
  test("defaults to simple mode, persists professional mode, and repairs unknown stored values", () => {
    const values = new Map<string, string>();
    const storage: KeyValueStorage = {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value);
      }
    };

    expect(loadInterfaceMode(storage)).toBe("simple");
    saveInterfaceMode("professional", storage);
    expect(loadInterfaceMode(storage)).toBe("professional");
    values.set("stormpetrel.interface-mode", "unexpected");
    expect(loadInterfaceMode(storage)).toBe("simple");
  });
});
