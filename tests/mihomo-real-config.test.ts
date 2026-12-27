import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { compilePilotConfig } from "../src/core/compiler";
import { createMihomoCoreTestRunner, validateConfigYaml } from "../src/server/reload";
import { defaultAiLockDomains, type PilotConfig } from "../src/shared/pilot";
import { ensureMihomoCore } from "../scripts/install-mihomo";

const temporaryDirectories: string[] = [];

async function createTempDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stormpetrel-real-core-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function realCoreConfig(): PilotConfig {
  return {
    nodes: [
      {
        id: "direct-main",
        name: "Direct Main",
        type: "ss",
        server: "direct.example.com",
        port: 1443,
        role: "direct",
        enabled: true,
        rawConfig: { cipher: "aes-128-gcm", password: "direct-password" }
      },
      {
        id: "relay-edge",
        name: "Relay Edge",
        type: "ss",
        server: "relay.example.com",
        port: 2443,
        role: "relay",
        enabled: true,
        rawConfig: { cipher: "aes-128-gcm", password: "relay-password" }
      },
      {
        id: "landing-exit",
        name: "Landing Exit",
        type: "vless",
        server: "landing.example.com",
        port: 3443,
        role: "landing",
        enabled: true,
        rawConfig: { uuid: "12345678-1234-4234-8234-123456789abc", network: "tcp" }
      }
    ],
    chains: [
      {
        id: "chain-main",
        name: "Chain Main",
        relayNodeId: "relay-edge",
        landingNodeId: "landing-exit",
        enabled: true
      }
    ],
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

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("real mihomo core validation", () => {
  test("validates compiler-generated YAML with mihomo -t -f using only a temporary file", async () => {
    const directory = await createTempDirectory();
    const yaml = compilePilotConfig(realCoreConfig()).yaml;
    const corePath = process.env.MIHOMO_CORE_PATH ?? await ensureMihomoCore();
    const runner = createMihomoCoreTestRunner({ corePath, timeoutMs: 15000 });

    const result = await validateConfigYaml(yaml, { testRunner: runner, tempDirectory: directory });

    expect(result).toMatchObject({ valid: true, exitCode: 0, diagnostics: [] });
    expect(result.stdout).toContain("test is successful");
    expect(result.stderr).toBe("");
    expect(await readdir(directory)).toEqual([]);
  }, 20000);


  test("validates TUN-enabled compiler YAML with mihomo -t without starting TUN", async () => {
    const directory = await createTempDirectory();
    const yaml = compilePilotConfig(realCoreConfig(), {
      tun: {
        enabled: true,
        stack: "system",
        autoRoute: true,
        autoDetectInterface: true,
        strictRoute: false,
        dnsHijack: ["any:53"]
      }
    }).yaml;
    expect(yaml).toContain("tun:");
    expect(yaml).toContain("dns-hijack:");
    const corePath = process.env.MIHOMO_CORE_PATH ?? await ensureMihomoCore();
    const runner = createMihomoCoreTestRunner({ corePath, timeoutMs: 15000 });

    const result = await validateConfigYaml(yaml, { testRunner: runner, tempDirectory: directory });

    expect(result).toMatchObject({ valid: true, exitCode: 0, diagnostics: [] });
    expect(result.stdout).toContain("test is successful");
    expect(await readdir(directory)).toEqual([]);
  }, 20000);
});
