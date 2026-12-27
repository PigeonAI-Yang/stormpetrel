import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";
import {
  apiProblemSchema,
  pilotClientHeaderName,
  pilotClientHeaderValue
} from "../src/shared/control-plane";
import {
  aiExitIpDriftMessage,
  applyResponseSchema,
  checkPilotNodesResponseSchema,
  compileResponseSchema,
  probeNodesResponseSchema,
  validateResponseSchema,
  type ApplyResponse,
  type PilotConfig
} from "../src/shared/pilot";
import { compilePilotConfig } from "../src/core/compiler";
import { createApp, type AppDependencies } from "../src/server/app";
import type { FetchLike } from "../src/server/mihomo";
import { loadPilotStore, savePilotStore } from "../src/server/pilot-store";
import type { CoreTestRunner } from "../src/server/reload";
import { PilotRuntimeService } from "../src/server/runtime";
import { saveRuntimeSettings } from "../src/server/runtime-settings";

const temporaryDirectories: string[] = [];

async function createTempDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stormpetrel-api-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function pilotConfig(): PilotConfig {
  return {
    nodes: [
      {
        id: "node-a",
        name: "Node A",
        type: "ss",
        server: "a.example.com",
        port: 443,
        role: "direct",
        enabled: true,
        rawConfig: { cipher: "aes-128-gcm", password: "secret" }
      },
      {
        id: "node-b",
        name: "Node B",
        type: "vless",
        server: "b.example.com",
        port: 443,
        role: "direct",
        enabled: true,
        rawConfig: { uuid: "uuid-b" }
      }
    ],
    chains: [],
    aiLock: {
      enabled: true,
      targetId: "node-a",
      domains: ["openai.com", "chatgpt.com"],
      circuitBreaker: "REJECT",
      pinnedExitIp: null,
      pinnedExitCountry: null,
      pinnedAt: null,
      driftedExitIp: null,
      driftedExitCountry: null,
      driftDetectedAt: null
    },
    dailyFailover: {
      primaryId: "node-a",
      backupIds: ["node-b"],
      healthCheckUrl: "http://www.gstatic.com/generate_204",
      intervalSec: 60,
      toleranceMs: 100
    },
    baseConfig: { "mixed-port": 7897 }
  };
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function upstreamFetcher(calls: { pathname: string; method: string; query: string; body: string | null }[]): FetchLike {
  return async (input, init) => {
    await Promise.resolve();
    const rawUrl = input instanceof URL ? input.toString() : input instanceof Request ? input.url : input;
    const url = new URL(rawUrl);
    calls.push({
      pathname: url.pathname,
      method: init?.method ?? "GET",
      query: url.search,
      body: typeof init?.body === "string" ? init.body : null
    });

    if (url.pathname.endsWith("/delay")) {
      if (decodeURIComponent(url.pathname).includes("Node B")) {
        return json({ message: "timeout" }, 500);
      }
      return json({ delay: 67 });
    }
    if (url.pathname === "/configs" && init?.method === "PUT") {
      return new Response(null, { status: 204 });
    }
    return json({ message: "not found" }, 404);
  };
}

function successfulRunner(): CoreTestRunner {
  return async () => {
    await Promise.resolve();
    return { exitCode: 0, stdout: "ok", stderr: "", error: null };
  };
}

function createHarness(dependencies: Omit<AppDependencies, "fetcher" | "now"> = {}) {
  const upstreamCalls: { pathname: string; method: string; query: string; body: string | null }[] = [];
  const app = createApp({
    fetcher: upstreamFetcher(upstreamCalls),
    now: () => new Date("2026-12-27T04:00:00Z"),
    ...dependencies
  });

  async function api(pathname: string, body: unknown, method = "POST"): Promise<Response> {
    const headers = new Headers();
    headers.set(pilotClientHeaderName, pilotClientHeaderValue);
    headers.set("content-type", "application/json");
    return app.fetch(new Request(`http://127.0.0.1:8787${pathname}`, {
      method,
      headers,
      body: JSON.stringify(body)
    }));
  }

  return { api, upstreamCalls };
}


class RecordingRuntimeService extends PilotRuntimeService {
  public readonly appliedYamls: string[] = [];

  public override async applyManagedConfig(yaml: string): Promise<ApplyResponse> {
    this.appliedYamls.push(yaml);
    await Promise.resolve();
    return {
      applied: true,
      valid: true,
      reloaded: true,
      rolledBack: false,
      targetPath: "managed://kernel",
      backupPath: null,
      validation: { valid: true, exitCode: 0, stdout: "", stderr: "", diagnostics: [] },
      diagnostics: []
    };
  }
}

async function createStoredHarness(
  dependencies: Omit<AppDependencies, "fetcher" | "now" | "pilotStorePath"> = {}
): Promise<ReturnType<typeof createHarness> & { pilotStorePath: string }> {
  const directory = await createTempDirectory();
  const pilotStorePath = path.join(directory, "pilot-store.json");
  await savePilotStore(pilotStorePath, {
    version: 1,
    importedAt: "2026-12-27T04:00:00.000Z",
    sourcePath: "fixture.yaml",
    config: pilotConfig(),
    unsupported: [],
    statuses: {}
  });
  return {
    ...createHarness({ ...dependencies, pilotStorePath }),
    pilotStorePath
  };
}

describe("pilot compile, validate, apply, and probe API", () => {
  test("compile returns deterministic mihomo YAML without touching upstream", async () => {
    const harness = createHarness();

    const response = await harness.api("/api/pilot/compile", pilotConfig());

    expect(response.status).toBe(200);
    const payload = compileResponseSchema.parse(await response.json());
    const document = parse(payload.yaml) as Record<string, unknown>;
    expect(document["mixed-port"]).toBe(7897);
    expect(payload.yaml).toContain("DOMAIN-SUFFIX,openai.com,AI-LOCK");
    expect(payload.yaml).toContain("name: DAILY-AUTO");
    expect(payload.yaml).toContain("MATCH,PROXY");
    expect(harness.upstreamCalls).toHaveLength(0);
  });

  test("compile rejects semantic reference errors before validation or upstream work", async () => {
    const harness = createHarness();
    const config = pilotConfig();
    config.aiLock.targetId = "missing-target";

    const response = await harness.api("/api/pilot/compile", config);

    expect(response.status).toBe(400);
    expect(apiProblemSchema.parse(await response.json()).detail).toContain("missing-target");
    expect(harness.upstreamCalls).toHaveLength(0);
  });

  test("validate runs the injected mihomo test against the compiled temporary YAML", async () => {
    let validatedYaml = "";
    const runner: CoreTestRunner = async (configPath) => {
      validatedYaml = await readFile(configPath, "utf8");
      return { exitCode: 0, stdout: "test ok", stderr: "", error: null };
    };
    const harness = createHarness({ pilotCoreTestRunner: runner });

    const response = await harness.api("/api/pilot/validate", pilotConfig());

    expect(response.status).toBe(200);
    const payload = validateResponseSchema.parse(await response.json());
    expect(payload).toMatchObject({ valid: true, exitCode: 0, stdout: "test ok" });
    expect(validatedYaml).toContain("name: AI-LOCK");
    expect(validatedYaml).toContain("mixed-port: 7897");
  });

  test("validate returns a structured failure instead of writing anything when mihomo rejects config", async () => {
    const runner: CoreTestRunner = async () => {
      await Promise.resolve();
      return { exitCode: 1, stdout: "", stderr: "bad proxy", error: null };
    };
    const harness = createHarness({ pilotCoreTestRunner: runner });

    const response = await harness.api("/api/pilot/validate", pilotConfig());

    expect(response.status).toBe(200);
    const payload = validateResponseSchema.parse(await response.json());
    expect(payload.valid).toBe(false);
    expect(payload.diagnostics[0]?.message).toContain("bad proxy");
  });

  test("apply validates, writes with backup, and hot-reloads through the real mihomo client by default", async () => {
    const directory = await createTempDirectory();
    const targetPath = path.join(directory, "config.yaml");
    await writeFile(targetPath, "old-config\n", "utf8");
    const harness = createHarness({ pilotCoreTestRunner: successfulRunner() });

    const response = await harness.api("/api/pilot/apply", { config: pilotConfig(), targetPath });

    expect(response.status).toBe(200);
    const payload = applyResponseSchema.parse(await response.json());
    expect(payload).toMatchObject({ applied: true, valid: true, reloaded: true, rolledBack: false });
    expect(await readFile(targetPath, "utf8")).toContain("name: AI-LOCK");
    expect(await readFile(`${targetPath}.bak`, "utf8")).toBe("old-config\n");

    const reloadCall = harness.upstreamCalls.find((call) => call.method === "PUT" && call.pathname === "/configs");
    expect(reloadCall?.query).toBe("?force=true");
    expect(reloadCall?.body).toBe(JSON.stringify({ path: path.resolve(targetPath) }));
  });

  test("apply also accepts a direct pilot config body using the server default path or explicit dependencies", async () => {
    const directory = await createTempDirectory();
    const targetPath = path.join(directory, "default-config.yaml");
    const reloads: string[] = [];
    const harness = createHarness({
      pilotCoreTestRunner: successfulRunner(),
      pilotConfigPath: targetPath,
      pilotReloader: async (configPath) => {
        await Promise.resolve();
        reloads.push(configPath);
      }
    });

    const response = await harness.api("/api/pilot/apply", pilotConfig());

    expect(response.status).toBe(200);
    const payload = applyResponseSchema.parse(await response.json());
    expect(payload).toMatchObject({ applied: true, targetPath: path.resolve(targetPath) });
    expect(reloads).toEqual([path.resolve(targetPath)]);
  });

  test("apply reports rollback state when hot reload fails", async () => {
    const directory = await createTempDirectory();
    const targetPath = path.join(directory, "config.yaml");
    await writeFile(targetPath, "old-config\n", "utf8");
    let attempts = 0;
    const harness = createHarness({
      pilotCoreTestRunner: successfulRunner(),
      pilotReloader: async () => {
        attempts += 1;
        await Promise.resolve();
        if (attempts === 1) {
          throw new Error("reload exploded");
        }
      }
    });

    const response = await harness.api("/api/pilot/apply", { config: pilotConfig(), targetPath });

    expect(response.status).toBe(200);
    const payload = applyResponseSchema.parse(await response.json());
    expect(payload).toMatchObject({ applied: false, valid: true, reloaded: false, rolledBack: true });
    expect(await readFile(targetPath, "utf8")).toBe("old-config\n");
    expect(attempts).toBe(2);
  });

  test("probe returns ordered alive and dead node results with graceful exit IP nulls", async () => {
    const harness = createHarness({
      probeExitIpFetcher: async (name) => {
        await Promise.resolve();
        return name === "Node A" ? { ip: "203.0.113.9", country: "JP" } : null;
      }
    });

    const response = await harness.api("/api/pilot/probe", {
      names: ["Node A", "Node B"],
      timeoutMs: 1500,
      url: "https://example.com/generate_204"
    });

    expect(response.status).toBe(200);
    const payload = probeNodesResponseSchema.parse(await response.json());
    expect(payload.results).toHaveLength(2);
    expect(payload.results[0]).toMatchObject({
      name: "Node A",
      alive: true,
      delayMs: 67,
      exitIp: "203.0.113.9",
      exitCountry: "JP",
      checkedAt: "2026-12-27T04:00:00.000Z",
      error: null
    });
    expect(payload.results[1]).toMatchObject({
      name: "Node B",
      alive: false,
      delayMs: null,
      exitIp: null,
      exitCountry: null
    });
    expect(payload.results[1]?.error).toContain("HTTP 500");

    const delayCalls = harness.upstreamCalls.filter((call) => call.pathname.endsWith("/delay"));
    expect(delayCalls).toHaveLength(2);
    expect(delayCalls[0]?.query).toContain("timeout=1500");
    expect(delayCalls[0]?.query).toContain("url=https%3A%2F%2Fexample.com%2Fgenerate_204");
  });

  test("status check pins matching exit IP, fail-closes on drift, and allows explicit repinning", async () => {
    let currentExit = { ip: "203.0.113.9", country: "JP" };
    const harness = await createStoredHarness({
      probeExitIpFetcher: async (name) => {
        await Promise.resolve();
        return name === "Node A" ? currentExit : null;
      }
    });

    const firstResponse = await harness.api("/api/pilot/status/check", {});
    expect(firstResponse.status).toBe(200);
    const firstPayload = checkPilotNodesResponseSchema.parse(await firstResponse.json());
    const nodeAProbe = firstPayload.results.find((result) => result.name === "Node A");
    expect(nodeAProbe).toMatchObject({
      alive: true,
      exitIp: "203.0.113.9",
      exitCountry: "JP"
    });
    expect(firstPayload.model.config.aiLock).toMatchObject({
      pinnedExitIp: "203.0.113.9",
      pinnedExitCountry: "JP",
      pinnedAt: "2026-12-27T04:00:00.000Z",
      driftedExitIp: null
    });
    expect(firstPayload.model.config.aiLockExitIpDriftMessage).toBeNull();

    const unchangedResponse = await harness.api("/api/pilot/status/check", {});
    const unchangedPayload = checkPilotNodesResponseSchema.parse(await unchangedResponse.json());
    expect(unchangedPayload.model.config.aiLock.driftedExitIp).toBeNull();
    const unchangedStore = await loadPilotStore(harness.pilotStorePath);
    expect(unchangedStore).not.toBeNull();
    if (unchangedStore === null) {
      throw new Error("stored pilot model must exist");
    }
    expect(compilePilotConfig(unchangedStore.config).yaml).toContain("DOMAIN-SUFFIX,openai.com,AI-LOCK");

    currentExit = { ip: "198.51.100.20", country: "US" };
    const driftResponse = await harness.api("/api/pilot/status/check", {});
    expect(driftResponse.status).toBe(200);
    const driftPayload = checkPilotNodesResponseSchema.parse(await driftResponse.json());
    expect(driftPayload.model.config.aiLock).toMatchObject({
      pinnedExitIp: "203.0.113.9",
      driftedExitIp: "198.51.100.20",
      driftedExitCountry: "US",
      driftDetectedAt: "2026-12-27T04:00:00.000Z"
    });
    expect(driftPayload.model.config.aiLockExitIpDriftMessage).toBe(aiExitIpDriftMessage);
    const driftedStore = await loadPilotStore(harness.pilotStorePath);
    expect(driftedStore).not.toBeNull();
    if (driftedStore === null) {
      throw new Error("stored pilot model must exist");
    }
    expect(compilePilotConfig(driftedStore.config).yaml).toContain("DOMAIN-SUFFIX,openai.com,REJECT");
    expect(compilePilotConfig(driftedStore.config).diagnostics).toEqual([
      { stage: "compile", message: aiExitIpDriftMessage }
    ]);

    const repinResponse = await harness.api("/api/pilot/ai-lock", { confirmRepin: true }, "PATCH");
    expect(repinResponse.status).toBe(200);
    const repinnedStore = await loadPilotStore(harness.pilotStorePath);
    expect(repinnedStore?.config.aiLock).toMatchObject({
      pinnedExitIp: "198.51.100.20",
      pinnedExitCountry: "US",
      driftedExitIp: null,
      driftedExitCountry: null,
      driftDetectedAt: null
    });
    expect(repinnedStore === null ? "" : compilePilotConfig(repinnedStore.config).yaml).toContain("DOMAIN-SUFFIX,openai.com,AI-LOCK");
  });

  test("status check reapplies the fail-closed config immediately in managed mode", async () => {
    let currentExit = { ip: "203.0.113.9", country: "JP" };
    const directory = await createTempDirectory();
    const pilotStorePath = path.join(directory, "pilot-store.json");
    await savePilotStore(pilotStorePath, {
      version: 1,
      importedAt: "2026-12-27T04:00:00.000Z",
      sourcePath: "fixture.yaml",
      config: pilotConfig(),
      unsupported: [],
      statuses: {}
    });
    const runtimeService = new RecordingRuntimeService({
      settingsPath: path.join(directory, "runtime-settings.json"),
      pilotStorePath
    });
    await saveRuntimeSettings(path.join(directory, "runtime-settings.json"), {
      managedMode: true,
      windowsAutostart: false,
      systemProxy: false
    });
    const harness = createHarness({
      pilotStorePath,
      runtimeService,
      probeExitIpFetcher: async (name) => {
        await Promise.resolve();
        return name === "Node A" ? currentExit : null;
      }
    });

    const firstResponse = await harness.api("/api/pilot/status/check", {});
    expect(firstResponse.status).toBe(200);
    expect(runtimeService.appliedYamls).toHaveLength(0);

    currentExit = { ip: "198.51.100.20", country: "US" };
    const driftResponse = await harness.api("/api/pilot/status/check", {});
    expect(driftResponse.status).toBe(200);
    expect(runtimeService.appliedYamls).toHaveLength(1);
    expect(runtimeService.appliedYamls[0]).toContain("DOMAIN-SUFFIX,openai.com,REJECT");
  });

  test("probe rejects malformed input before touching the upstream controller", async () => {
    const harness = createHarness();

    const response = await harness.api("/api/pilot/probe", { names: [], timeoutMs: 10 });

    expect(response.status).toBe(400);
    expect(harness.upstreamCalls).toHaveLength(0);
  });
});
