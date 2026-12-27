import { describe, expect, test } from "bun:test";
import { parse } from "yaml";
import { z } from "zod";
import {
  aiLockGroupName,
  compilePilotConfig,
  dailyAutoGroupName,
  exitIpProbeGroupName,
  exitIpProbeRule,
  PilotConfigError,
  proxyGroupName
} from "../src/core/compiler";
import { aiExitIpDriftMessage, defaultAiLockDomains, type PilotChain, type PilotConfig, type PilotNode } from "../src/shared/pilot";

const compiledDocSchema = z.object({
  "mixed-port": z.number().optional(),
  "external-controller": z.string().optional(),
  proxies: z.array(z.record(z.string(), z.unknown())),
  "proxy-groups": z.array(z.record(z.string(), z.unknown())),
  rules: z.array(z.string())
});

function first<T>(values: readonly T[]): T {
  const value = values[0];
  if (value === undefined) {
    throw new Error("test fixture expected a first item");
  }
  return value;
}

function directNode(overrides: Partial<PilotNode> = {}): PilotNode {
  return {
    id: "direct-main",
    name: "Direct Main",
    type: "ss",
    server: "direct.example.com",
    port: 1443,
    role: "direct",
    enabled: true,
    rawConfig: { cipher: "aes-128-gcm", password: "direct-password" },
    ...overrides
  };
}

function relayNode(overrides: Partial<PilotNode> = {}): PilotNode {
  return {
    id: "relay-edge",
    name: "Relay Edge",
    type: "ss",
    server: "relay.example.com",
    port: 2443,
    role: "relay",
    enabled: true,
    rawConfig: { cipher: "aes-128-gcm", password: "relay-password" },
    ...overrides
  };
}

function landingNode(overrides: Partial<PilotNode> = {}): PilotNode {
  return {
    id: "landing-exit",
    name: "Landing Exit",
    type: "vless",
    server: "landing.example.com",
    port: 3443,
    role: "landing",
    enabled: true,
    rawConfig: { uuid: "12345678-1234-4234-8234-123456789abc", network: "tcp" },
    ...overrides
  };
}

function mainChain(overrides: Partial<PilotChain> = {}): PilotChain {
  return {
    id: "chain-main",
    name: "Chain Main",
    relayNodeId: "relay-edge",
    landingNodeId: "landing-exit",
    enabled: true,
    ...overrides
  };
}

function validConfig(): PilotConfig {
  return {
    nodes: [directNode(), relayNode(), landingNode()],
    chains: [mainChain()],
    aiLock: {
      enabled: true,
      targetId: "chain-main",
      domains: [...defaultAiLockDomains],
      circuitBreaker: "REJECT",
      pinnedExitIp: null,
      pinnedExitCountry: null,
      pinnedAt: null,
      driftedExitIp: null,
      driftedExitCountry: null,
      driftDetectedAt: null
    },
    dailyFailover: {
      primaryId: "direct-main",
      backupIds: ["chain-main"],
      healthCheckUrl: "http://www.gstatic.com/generate_204",
      intervalSec: 60,
      toleranceMs: 120
    },
    baseConfig: {}
  };
}

function compileDocument(config: unknown): z.infer<typeof compiledDocSchema> {
  return compiledDocSchema.parse(parse(compilePilotConfig(config).yaml));
}

function expectPilotError(config: unknown, pattern: RegExp): void {
  try {
    compilePilotConfig(config);
  } catch (error) {
    expect(error).toBeInstanceOf(PilotConfigError);
    expect((error as PilotConfigError).issues.join("\n")).toMatch(pattern);
    return;
  }
  throw new Error("expected compilePilotConfig to reject the config");
}

describe("pure pilot compiler", () => {
  test("compiles relay-to-landing chains with dialer-proxy and strict safety groups", () => {
    const document = compileDocument(validConfig());

    const chainProxy = document.proxies.find((proxy) => proxy.name === "Chain Main");
    expect(chainProxy).toMatchObject({
      name: "Chain Main",
      type: "vless",
      server: "landing.example.com",
      port: 3443,
      uuid: "12345678-1234-4234-8234-123456789abc",
      "dialer-proxy": "Relay Edge"
    });
    expect(document.proxies.map((proxy) => proxy.name)).toEqual([
      "Direct Main",
      "Relay Edge",
      "Landing Exit",
      "Chain Main"
    ]);

    const groups = document["proxy-groups"];
    expect(groups.map((group) => group.name)).toEqual([aiLockGroupName, dailyAutoGroupName, proxyGroupName, exitIpProbeGroupName]);
    expect(groups[0]).toMatchObject({
      type: "fallback",
      proxies: ["Chain Main", "REJECT"]
    });
    expect(groups[0]?.proxies).not.toContain("DIRECT");
    expect(groups[0]?.proxies).not.toContain("Direct Main");
    expect(groups[1]).toMatchObject({
      type: "fallback",
      proxies: ["Direct Main", "Chain Main"],
      url: "http://www.gstatic.com/generate_204",
      interval: 60,
      tolerance: 120
    });
    expect(groups[2]).toMatchObject({ type: "select" });
    expect(groups[2]?.proxies).toEqual(["DAILY-AUTO", "Direct Main", "Chain Main", "DIRECT"]);
    expect(groups[3]).toMatchObject({
      type: "select",
      hidden: true,
      proxies: ["Direct Main", "Relay Edge", "Landing Exit", "Chain Main"]
    });
    expect(document.rules).toContain(exitIpProbeRule);
  });

  test("puts AI lock rules before private direct rules and MATCH last", () => {
    const document = compileDocument(validConfig());

    expect(document.rules.slice(1, defaultAiLockDomains.length + 1)).toEqual(
      [...defaultAiLockDomains].map((domain) => `DOMAIN-SUFFIX,${domain},AI-LOCK`)
    );
    expect(document.rules).toContain("IP-CIDR,192.168.0.0/16,DIRECT,no-resolve");
    expect(document.rules).toContain("IP-CIDR6,fc00::/7,DIRECT,no-resolve");
    expect(document.rules.at(-1)).toBe("MATCH,PROXY");
    expect(document.rules.indexOf("IP-CIDR,192.168.0.0/16,DIRECT,no-resolve")).toBeLessThan(document.rules.length - 1);
  });

  test("compiles AI domains directly to REJECT and emits a Chinese diagnostic when the pinned exit IP drifts", () => {
    const config = validConfig();
    config.aiLock = {
      ...config.aiLock,
      pinnedExitIp: "203.0.113.10",
      pinnedExitCountry: "JP",
      pinnedAt: "2026-12-27T03:00:00.000Z",
      driftedExitIp: "198.51.100.20",
      driftedExitCountry: "US",
      driftDetectedAt: "2026-12-27T03:05:00.000Z"
    };

    const compiled = compilePilotConfig(config);
    const document = compiledDocSchema.parse(parse(compiled.yaml));
    expect(document.rules.slice(1, defaultAiLockDomains.length + 1)).toEqual(
      [...defaultAiLockDomains].map((domain) => `DOMAIN-SUFFIX,${domain},REJECT`)
    );
    expect(compiled.diagnostics).toEqual([{ stage: "compile", message: aiExitIpDriftMessage }]);
  });

  test("keeps AI traffic pinned to the AI-LOCK target while the probed exit IP still matches", () => {
    const config = validConfig();
    config.aiLock = {
      ...config.aiLock,
      pinnedExitIp: "203.0.113.10",
      pinnedExitCountry: "JP",
      pinnedAt: "2026-12-27T03:00:00.000Z"
    };

    const compiled = compilePilotConfig(config);
    expect(compiled.yaml).toContain("DOMAIN-SUFFIX,openai.com,AI-LOCK");
    expect(compiled.yaml).not.toContain("DOMAIN-SUFFIX,openai.com,REJECT");
    expect(compiled.diagnostics).toEqual([]);
  });

  test("produces byte-identical deterministic YAML for repeated compiles", () => {
    const config = validConfig();
    const firstCompile = compilePilotConfig(config).yaml;
    const secondCompile = compilePilotConfig(structuredClone(config)).yaml;

    expect(firstCompile).toBe(secondCompile);
    expect(firstCompile).toEndWith("MATCH,PROXY\n");
  });

  test("preserves scalar base config while replacing managed proxy, group, and rule sections", () => {
    const config = validConfig();
    config.baseConfig = {
      "mixed-port": 7897,
      "external-controller": "127.0.0.1:9090",
      dns: { enable: true, nameserver: ["https://dns.google/dns-query", "system"] },
      proxies: [{ name: "stale" }],
      "proxy-groups": [{ name: "stale" }],
      rules: ["MATCH,REJECT"]
    };

    const document = compileDocument(config);
    expect(document["mixed-port"]).toBe(7897);
    expect(document["external-controller"]).toBe("127.0.0.1:9090");
    expect(document.proxies.some((proxy) => proxy.name === "stale")).toBe(false);
    expect(document.rules).not.toContain("MATCH,REJECT");
  });

  test("canonical node identity fields override conflicting rawConfig keys", () => {
    const config = validConfig();
    config.nodes = [
      directNode({
        rawConfig: {
          name: "raw-name",
          type: "trojan",
          server: "raw.example.com",
          port: 1,
          cipher: "aes-128-gcm",
          password: "direct-password"
        }
      }),
      relayNode(),
      landingNode()
    ];

    const document = compileDocument(config);
    expect(first(document.proxies)).toMatchObject({
      name: "Direct Main",
      type: "ss",
      server: "direct.example.com",
      port: 1443
    });
  });

  test("compiles a chain without a relay as a named landing-only egress", () => {
    const config = validConfig();
    config.chains = [mainChain({ relayNodeId: undefined })];

    const document = compileDocument(config);
    const chainProxy = document.proxies.find((proxy) => proxy.name === "Chain Main");
    expect(chainProxy).toMatchObject({ name: "Chain Main", server: "landing.example.com" });
    expect(chainProxy).not.toHaveProperty("dialer-proxy");
  });

  test("omits AI rules when the lock policy is disabled but never adds DIRECT to AI-LOCK", () => {
    const config = validConfig();
    config.aiLock.enabled = false;

    const document = compileDocument(config);
    expect(document.rules.some((rule) => rule.endsWith(",AI-LOCK"))).toBe(false);
    expect(first(document["proxy-groups"]).proxies).toEqual(["Chain Main", "REJECT"]);
  });

  test("applies the required default AI domain list when domains are omitted", () => {
    const config = validConfig() as unknown as Record<string, unknown>;
    const aiLock = config.aiLock as Record<string, unknown>;
    delete aiLock.domains;
    delete aiLock.circuitBreaker;

    const document = compileDocument(config);
    expect(document.rules.slice(1, defaultAiLockDomains.length + 1)).toEqual(
      [...defaultAiLockDomains].map((domain) => `DOMAIN-SUFFIX,${domain},AI-LOCK`)
    );
    expect(first(document["proxy-groups"]).proxies).toEqual(["Chain Main", "REJECT"]);
  });

  test("rejects duplicate node and chain identifiers or names across the policy target namespace", () => {
    const config = validConfig();
    config.nodes.push(directNode({ id: "direct-main", name: "Different Name" }));
    expectPilotError(config, /unique/);

    const chainCollision = validConfig();
    chainCollision.chains = [mainChain({ id: "direct-main" })];
    expectPilotError(chainCollision, /node and chain ids/);
  });

  test("rejects reserved mihomo target names on nodes and chains", () => {
    const config = validConfig();
    config.nodes = [directNode({ name: "DIRECT" }), relayNode(), landingNode()];
    expectPilotError(config, /reserved mihomo target/);

    const chainConfig = validConfig();
    chainConfig.chains = [mainChain({ name: "PROXY" })];
    expectPilotError(chainConfig, /reserved mihomo target/);

    const probeCollision = validConfig();
    probeCollision.nodes = [directNode({ name: exitIpProbeGroupName }), relayNode(), landingNode()];
    expectPilotError(probeCollision, /reserved mihomo target/);
  });

  test("rejects missing, wrong-role, or disabled relay and landing references", () => {
    const missingLanding = validConfig();
    missingLanding.chains = [mainChain({ landingNodeId: "missing" })];
    expectPilotError(missingLanding, /landingNodeId.*does not reference/);

    const wrongLandingRole = validConfig();
    wrongLandingRole.chains = [mainChain({ landingNodeId: "direct-main" })];
    expectPilotError(wrongLandingRole, /must reference a landing node/);

    const wrongRelayRole = validConfig();
    wrongRelayRole.chains = [mainChain({ relayNodeId: "direct-main" })];
    expectPilotError(wrongRelayRole, /must reference a relay node/);

    const disabledRelay = validConfig();
    disabledRelay.nodes = [directNode(), relayNode({ enabled: false }), landingNode()];
    expectPilotError(disabledRelay, /relay node.*disabled/);
  });

  test("rejects self-relay loops and rawConfig topology that could bypass chain validation", () => {
    const selfRelay = validConfig();
    selfRelay.chains = [mainChain({ relayNodeId: "landing-exit" })];
    expectPilotError(selfRelay, /same node as relay and landing/);

    const rawLoop = validConfig();
    rawLoop.nodes = [directNode(), relayNode({ rawConfig: { "dialer-proxy": "Landing Exit" } }), landingNode()];
    expectPilotError(rawLoop, /must not contain dialer-proxy/);
  });

  test("accepts a landing node as a direct AI pinning or failover egress while still rejecting relays", () => {
    const config = validConfig();
    config.aiLock.targetId = "landing-exit";
    config.dailyFailover.primaryId = "landing-exit";
    config.dailyFailover.backupIds = ["chain-main"];

    const document = compileDocument(config);
    expect(first(document["proxy-groups"]).proxies).toEqual(["Landing Exit", "REJECT"]);
    expect(document["proxy-groups"][1]?.proxies).toEqual(["Landing Exit", "Chain Main"]);
  });

  test("rejects invalid policy targets, duplicate failovers, and disabled targets", () => {
    const relayTarget = validConfig();
    relayTarget.aiLock.targetId = "relay-edge";
    expectPilotError(relayTarget, /must reference a direct node or enabled chain/);

    const disabledTarget = validConfig();
    disabledTarget.nodes = [directNode({ enabled: false }), relayNode(), landingNode()];
    expectPilotError(disabledTarget, /daily failover primary.*disabled node/);

    const duplicateBackup = validConfig();
    duplicateBackup.dailyFailover.backupIds = ["chain-main", "chain-main"];
    expectPilotError(duplicateBackup, /backup ids must be unique/);

    const primaryBackup = validConfig();
    primaryBackup.dailyFailover.backupIds = ["direct-main"];
    expectPilotError(primaryBackup, /duplicates the primary/);
  });

  test("rejects unsafe AI domain entries and malformed schema input", () => {
    const badDomain = validConfig();
    badDomain.aiLock.domains = ["https://openai.com"];
    expectPilotError(badDomain, /plain lowercase hostname/);

    const badPort = validConfig();
    badPort.nodes = [directNode({ port: 70000 }), relayNode(), landingNode()];
    expectPilotError(badPort, /port/);
  });
});
