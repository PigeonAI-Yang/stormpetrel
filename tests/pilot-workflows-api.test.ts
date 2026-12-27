import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  chainMutationResponseSchema,
  pilotModelMutationResponseSchema,
  pilotPreviewResponseSchema,
  rollbackPilotResponseSchema,
  type PilotConfig
} from "../src/shared/pilot";
import { pilotClientHeaderName, pilotClientHeaderValue } from "../src/shared/control-plane";
import { createApp, type AppDependencies } from "../src/server/app";
import { loadPilotStore, savePilotStore } from "../src/server/pilot-store";
import type { CoreTestRunner } from "../src/server/reload";
import { compilePilotConfig } from "../src/core/compiler";
import { parse } from "yaml";

const temporaryDirectories: string[] = [];

async function createTempDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stormpetrel-workflow-api-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function workflowConfig(): PilotConfig {
  return {
    nodes: [
      {
        id: "direct-main",
        name: "日用直连机",
        type: "ss",
        server: "direct.example.test",
        port: 1443,
        role: "direct",
        enabled: true,
        rawConfig: { cipher: "aes-128-gcm", password: "workflow-direct-secret" }
      },
      {
        id: "relay-edge",
        name: "上海中转机",
        type: "ss",
        server: "relay.example.test",
        port: 2443,
        role: "relay",
        enabled: true,
        rawConfig: { cipher: "aes-128-gcm", password: "workflow-relay-secret" }
      },
      {
        id: "landing-exit",
        name: "美国落地机",
        type: "vless",
        server: "landing.example.test",
        port: 3443,
        role: "landing",
        enabled: true,
        rawConfig: { uuid: "workflow-secret-uuid", network: "tcp" }
      }
    ],
    chains: [
      {
        id: "chain-main",
        name: "上海中转 → 美国落地",
        relayNodeId: "relay-edge",
        landingNodeId: "landing-exit",
        enabled: true
      }
    ],
    aiLock: {
      enabled: false,
      targetId: "chain-main",
      domains: ["openai.com", "chatgpt.com", "claude.ai"],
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
      backupIds: [],
      healthCheckUrl: "http://www.gstatic.com/generate_204",
      intervalSec: 60,
      toleranceMs: 100
    },
    baseConfig: {
      "mixed-port": 7897,
      secret: "workflow-controller-secret"
    }
  };
}

function successfulRunner(captured: { yaml?: string; stderr?: string } = {}): CoreTestRunner {
  return async (configPath) => {
    captured.yaml = await readFile(configPath, "utf8");
    return { exitCode: 0, stdout: "configuration test is successful", stderr: captured.stderr ?? "", error: null };
  };
}

async function createHarness(dependencies: Omit<AppDependencies, "pilotStorePath" | "now"> = {}) {
  const directory = await createTempDirectory();
  const pilotStorePath = path.join(directory, "pilot-model.json");
  await savePilotStore(pilotStorePath, {
    version: 1,
    importedAt: "2026-12-27T10:00:00.000Z",
    sourcePath: "fixture.yaml",
    config: workflowConfig(),
    unsupported: [],
    statuses: {}
  });
  const app = createApp({
    pilotStorePath,
    pilotConfigPath: path.join(directory, "config.yaml"),
    now: () => new Date("2026-12-27T10:00:00.000Z"),
    ...dependencies
  });

  async function api(pathname: string, options: { method?: string; body?: unknown } = {}): Promise<Response> {
    const headers = new Headers();
    headers.set(pilotClientHeaderName, pilotClientHeaderValue);
    const init: RequestInit = { method: options.method ?? "GET", headers };
    if (options.body !== undefined) {
      headers.set("content-type", "application/json");
      init.body = JSON.stringify(options.body);
    }
    return app.fetch(new Request(`http://127.0.0.1:8787${pathname}`, init));
  }

  return { api, directory, pilotStorePath };
}

describe("pilot preview API", () => {
  test("previews the stored candidate with redacted secrets, Chinese-useful summary, validation, and diff", async () => {
    const captured: { yaml?: string } = {};
    const harness = await createHarness({ pilotCoreTestRunner: successfulRunner(captured) });
    const baselinePath = path.join(harness.directory, "config.yaml");
    await writeFile(baselinePath, "mixed-port: 7897\nrules:\n  - MATCH,DIRECT\n", "utf8");

    const response = await harness.api("/api/pilot/preview", {
      method: "POST",
      body: { targetPath: baselinePath }
    });

    expect(response.status).toBe(200);
    const payload = pilotPreviewResponseSchema.parse(await response.json());
    expect(payload.summary.activeChains).toEqual([
      {
        id: "chain-main",
        name: "上海中转 → 美国落地",
        relayNodeId: "relay-edge",
        relayName: "上海中转机",
        landingNodeId: "landing-exit",
        landingName: "美国落地机"
      }
    ]);
    expect(payload.summary.pinnedAiDomains).toEqual(["openai.com", "chatgpt.com", "claude.ai"]);
    expect(payload.summary.fallbackOrder).toEqual([
      { targetId: "direct-main", targetName: "日用直连机", primary: true }
    ]);
    expect(payload.summary.validationOk).toBe(true);
    expect(payload.validation.valid).toBe(true);
    expect(captured.yaml).toContain("workflow-direct-secret");
    expect(payload.redactedYaml).not.toContain("workflow-direct-secret");
    expect(payload.redactedYaml).not.toContain("workflow-relay-secret");
    expect(payload.redactedYaml).not.toContain("workflow-secret-uuid");
    expect(payload.redactedYaml).not.toContain("workflow-controller-secret");
    expect(payload.redactedYaml).toContain("<redacted>");
    expect(payload.redactedYamlPreview).toContain("name: AI-LOCK");
    expect(payload.yamlDiff.changed).toBe(true);
    expect(payload.yamlDiff.unified).toContain("--- 当前运行配置（已脱敏）");
    expect(payload.yamlDiff.unified).toContain("+++ 候选配置（已脱敏）");
  });

  test("accepts a direct candidate config and redacts secrets even when mihomo output echoes them", async () => {
    const runner: CoreTestRunner = async () => {
      await Promise.resolve();
      return { exitCode: 0, stdout: "ok workflow-direct-secret", stderr: "workflow-secret-uuid", error: null };
    };
    const harness = await createHarness({ pilotCoreTestRunner: runner });

    const response = await harness.api("/api/pilot/preview", {
      method: "POST",
      body: workflowConfig()
    });

    expect(response.status).toBe(200);
    const payload = pilotPreviewResponseSchema.parse(await response.json());
    expect(payload.validation.stdout).not.toContain("workflow-direct-secret");
    expect(payload.validation.stderr).not.toContain("workflow-secret-uuid");
    expect(payload.validation.stdout).toContain("<redacted>");
    expect(payload.redactedYaml).not.toContain("workflow-secret-uuid");
  });

  test("rejects semantically invalid candidate config before invoking mihomo", async () => {
    let runnerCalls = 0;
    const runner: CoreTestRunner = async () => {
      runnerCalls += 1;
      await Promise.resolve();
      return { exitCode: 0, stdout: "", stderr: "", error: null };
    };
    const harness = await createHarness({ pilotCoreTestRunner: runner });
    const invalid = workflowConfig();
    invalid.aiLock.targetId = "missing-target";

    const response = await harness.api("/api/pilot/preview", {
      method: "POST",
      body: invalid
    });

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("missing-target");
    expect(runnerCalls).toBe(0);
  });

  test("returns structured validation failure when mihomo rejects the candidate", async () => {
    const runner: CoreTestRunner = async () => {
      await Promise.resolve();
      return { exitCode: 1, stdout: "", stderr: "bad outbound", error: null };
    };
    const harness = await createHarness({ pilotCoreTestRunner: runner });

    const response = await harness.api("/api/pilot/preview", {
      method: "POST",
      body: {}
    });

    expect(response.status).toBe(200);
    const payload = pilotPreviewResponseSchema.parse(await response.json());
    expect(payload.validation.valid).toBe(false);
    expect(payload.summary.validationOk).toBe(false);
    expect(payload.summary.validationErrors.join("\n")).toContain("bad outbound");
  });
});

describe("pilot rollback API", () => {
  test("restores an unmanaged .bak backup only after validation and reloads it", async () => {
    const reloads: string[] = [];
    const harness = await createHarness({
      pilotCoreTestRunner: successfulRunner(),
      pilotReloader: async (configPath) => {
        reloads.push(configPath);
        await Promise.resolve();
      }
    });
    const targetPath = path.join(harness.directory, "config.yaml");
    await writeFile(targetPath, "new-bad-config\n", "utf8");
    await writeFile(`${targetPath}.bak`, "mixed-port: 7897\nrules:\n  - MATCH,DIRECT\n", "utf8");

    const response = await harness.api("/api/pilot/rollback", {
      method: "POST",
      body: { targetPath }
    });

    expect(response.status).toBe(200);
    const payload = rollbackPilotResponseSchema.parse(await response.json());
    expect(payload).toMatchObject({
      rolledBack: true,
      restored: true,
      reloaded: true,
      targetPath: path.resolve(targetPath),
      backupPath: `${path.resolve(targetPath)}.bak`
    });
    expect(payload.runtime.settings.managedMode).toBe(false);
    expect(await readFile(targetPath, "utf8")).toContain("MATCH,DIRECT");
    expect(reloads).toEqual([path.resolve(targetPath)]);
  });

  test("reports no available backup without touching the current target", async () => {
    let reloads = 0;
    const harness = await createHarness({
      pilotCoreTestRunner: successfulRunner(),
      pilotReloader: async () => {
        reloads += 1;
        await Promise.resolve();
      }
    });
    const targetPath = path.join(harness.directory, "config.yaml");
    await writeFile(targetPath, "current-config\n", "utf8");

    const response = await harness.api("/api/pilot/rollback", {
      method: "POST",
      body: { targetPath }
    });

    expect(response.status).toBe(200);
    const payload = rollbackPilotResponseSchema.parse(await response.json());
    expect(payload).toMatchObject({ rolledBack: false, restored: false, reloaded: false, backupPath: null });
    expect(payload.diagnostics[0]?.message).toContain("没有找到可回退");
    expect(await readFile(targetPath, "utf8")).toBe("current-config\n");
    expect(reloads).toBe(0);
  });
});

describe("chain and policy mutation API", () => {
  test("creates, updates, and deletes a relay-to-landing chain with clean compiler validation", async () => {
    const harness = await createHarness();

    const createResponse = await harness.api("/api/pilot/chains", {
      method: "POST",
      body: { relayNodeId: "relay-edge", landingNodeId: "landing-exit" }
    });
    expect(createResponse.status).toBe(200);
    const created = chainMutationResponseSchema.parse(await createResponse.json());
    expect(created.chain.name).toBe("上海中转机 → 美国落地机");
    expect(created.chain.relayNodeId).toBe("relay-edge");
    expect(created.model.config.chains.some((chain) => chain.id === created.chain.id)).toBe(true);

    const patchResponse = await harness.api(`/api/pilot/chains/${created.chain.id}`, {
      method: "PATCH",
      body: { name: "香港中转 → 美国落地", enabled: false }
    });
    expect(patchResponse.status).toBe(200);
    const patched = chainMutationResponseSchema.parse(await patchResponse.json());
    expect(patched.chain).toMatchObject({ name: "香港中转 → 美国落地", enabled: false });

    const deleteResponse = await harness.api(`/api/pilot/chains/${created.chain.id}`, { method: "DELETE" });
    expect(deleteResponse.status).toBe(200);
    const deleted = pilotModelMutationResponseSchema.parse(await deleteResponse.json());
    expect(deleted.model.config.chains.some((chain) => chain.id === created.chain.id)).toBe(false);
  });

  test("creating a chain from a current direct target migrates policies to the new enabled chain", async () => {
    const harness = await createHarness();
    const store = await loadPilotStore(harness.pilotStorePath);
    expect(store).not.toBeNull();
    if (store === null) {
      throw new Error("fixture store must exist");
    }
    store.config.chains = [];
    store.config.nodes = store.config.nodes.map((node) => ({ ...node, role: "direct" }));
    store.config.aiLock.targetId = "relay-edge";
    store.config.dailyFailover.primaryId = "relay-edge";
    store.config.dailyFailover.backupIds = [];
    await savePilotStore(harness.pilotStorePath, store);

    const response = await harness.api("/api/pilot/chains", {
      method: "POST",
      body: { relayNodeId: "relay-edge", landingNodeId: "landing-exit", enabled: true }
    });

    expect(response.status).toBe(200);
    const created = chainMutationResponseSchema.parse(await response.json());
    expect(created.model.config.aiLock.targetId).toBe(created.chain.id);
    expect(created.model.config.dailyFailover.primaryId).toBe(created.chain.id);
    expect(created.model.config.nodes.find((node) => node.id === "relay-edge")?.role).toBe("relay");
    expect(created.model.config.nodes.find((node) => node.id === "landing-exit")?.role).toBe("landing");
  });

  test("refuses to delete a chain still referenced by AI pinning or failover", async () => {
    const harness = await createHarness();
    await harness.api("/api/pilot/ai-lock", {
      method: "PATCH",
      body: { enabled: true, targetId: "chain-main" }
    });

    const response = await harness.api("/api/pilot/chains/chain-main", { method: "DELETE" });

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("ai lock target");
    const store = await loadPilotStore(harness.pilotStorePath);
    expect(store?.config.chains.some((chain) => chain.id === "chain-main")).toBe(true);
  });

  test("updates fail-closed AI pinning and compiles pinned domains to the AI-LOCK group", async () => {
    const harness = await createHarness();

    const response = await harness.api("/api/pilot/ai-lock", {
      method: "PATCH",
      body: {
        enabled: true,
        targetId: "chain-main",
        domains: ["openai.com", "chatgpt.com", "claude.ai", "gemini.google.com"]
      }
    });

    expect(response.status).toBe(200);
    const payload = pilotModelMutationResponseSchema.parse(await response.json());
    expect(payload.model.config.aiLock).toMatchObject({ enabled: true, targetId: "chain-main" });
    expect(payload.model.config.aiLock.domains).toContain("gemini.google.com");
    const store = await loadPilotStore(harness.pilotStorePath);
    expect(store).not.toBeNull();
    if (store === null) {
      throw new Error("fixture store must exist");
    }
    const compiled = compilePilotConfig(store.config).yaml;
    expect(compiled).toContain("DOMAIN-SUFFIX,gemini.google.com,AI-LOCK");
    expect(compiled).toContain("- 上海中转 → 美国落地");
    expect(compiled).toContain("- REJECT");
  });

  test("updates daily auto-fallback order and compiles the fallback group in that exact order", async () => {
    const harness = await createHarness();

    const response = await harness.api("/api/pilot/daily-failover", {
      method: "PATCH",
      body: {
        primaryId: "chain-main",
        backupIds: ["direct-main", "landing-exit"],
        intervalSec: 45,
        toleranceMs: 80
      }
    });

    expect(response.status).toBe(200);
    const payload = pilotModelMutationResponseSchema.parse(await response.json());
    expect(payload.model.config.dailyFailover.primaryId).toBe("chain-main");
    expect(payload.model.config.dailyFailover.backupIds).toEqual(["direct-main", "landing-exit"]);
    const store = await loadPilotStore(harness.pilotStorePath);
    expect(store).not.toBeNull();
    if (store === null) {
      throw new Error("fixture store must exist");
    }
    const document = parse(compilePilotConfig(store.config).yaml) as Record<string, unknown>;
    const groups = document["proxy-groups"] as Record<string, unknown>[];
    const daily = groups.find((group) => group.name === "DAILY-AUTO");
    expect(daily).toMatchObject({
      type: "fallback",
      proxies: ["上海中转 → 美国落地", "日用直连机", "美国落地机"],
      interval: 45,
      tolerance: 80
    });
  });

  test("rejects invalid AI target changes without persisting them", async () => {
    const harness = await createHarness();

    const response = await harness.api("/api/pilot/ai-lock", {
      method: "PATCH",
      body: { targetId: "missing-target" }
    });

    expect(response.status).toBe(400);
    const store = await loadPilotStore(harness.pilotStorePath);
    expect(store?.config.aiLock.targetId).toBe("chain-main");
  });
});
