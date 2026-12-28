import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type SpawnOptions } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";
import { MihomoKernelSupervisor, type SupervisorSpawn } from "../src/mihomo/supervisor";
import { createApp } from "../src/server/app";
import { PilotCutoverService, type ClashVergeCutoverSnapshot } from "../src/server/cutover";
import { loadPilotStore, savePilotStore } from "../src/server/pilot-store";
import { PilotRuntimeService } from "../src/server/runtime";
import { SimpleConnectionService } from "../src/server/simple-connection";
import { saveConnectionState } from "../src/server/connection-state";
import {
  apiProblemSchema,
  pilotClientHeaderName,
  pilotClientHeaderValue
} from "../src/shared/control-plane";
import {
  simpleConnectionResponseSchema,
  type NodeProbeResult,
  type PilotConfig
} from "../src/shared/pilot";

const temporaryDirectories: string[] = [];
const supervisors: MihomoKernelSupervisor[] = [];

async function createTempDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stormpetrel-simple-connect-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(supervisors.splice(0).map(async (supervisor) => {
    await supervisor.shutdown().catch(() => undefined);
  }));
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function simpleConfig(): PilotConfig {
  return {
    nodes: [
      {
        id: "direct-main",
        name: "香港 01",
        type: "ss",
        server: "main.example.test",
        port: 1443,
        role: "direct",
        enabled: true,
        rawConfig: { cipher: "aes-128-gcm", password: "main-secret" }
      },
      {
        id: "direct-fast",
        name: "日本 02",
        type: "ss",
        server: "fast.example.test",
        port: 2443,
        role: "direct",
        enabled: true,
        rawConfig: { cipher: "aes-128-gcm", password: "fast-secret" }
      },
      {
        id: "info-traffic",
        name: "剩余流量：99 GB",
        type: "ss",
        server: "info.example.test",
        port: 3443,
        role: "direct",
        enabled: true,
        rawConfig: { cipher: "aes-128-gcm", password: "info-secret" }
      }
    ],
    chains: [],
    aiLock: {
      enabled: false,
      targetId: "direct-main",
      domains: ["openai.com"],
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
    baseConfig: {}
  };
}

function status(name: string, delayMs: number): NodeProbeResult {
  return {
    name,
    alive: true,
    delayMs,
    exitIp: "203.0.113.20",
    exitCountry: "JP",
    checkedAt: "2026-12-28T10:00:00.000Z",
    error: null
  };
}

function dailyPrimaryName(yaml: string): string | undefined {
  const document = parse(yaml) as Record<string, unknown>;
  const groups = document["proxy-groups"] as Record<string, unknown>[];
  const daily = groups.find((group) => group.name === "DAILY-AUTO");
  return (daily?.proxies as string[] | undefined)?.[0];
}

async function createHarness(options: { readonly seedStatuses?: boolean; readonly clashVergeRunning?: boolean } = {}) {
  const directory = await createTempDirectory();
  const fakeDaemonPath = path.join(directory, "fake-daemon.js");
  await writeFile(fakeDaemonPath, "setInterval(() => {}, 1000);\n", "utf8");
  const spawnProcess: SupervisorSpawn = (_command, args, spawnOptions: SpawnOptions) => {
    if (args.includes("-t")) {
      throw new Error("test validator should replace validation spawning");
    }
    return spawn(process.execPath, [fakeDaemonPath, ...args], spawnOptions);
  };
  const supervisor = new MihomoKernelSupervisor({
    runtimeDir: path.join(directory, "runtime"),
    startupGraceMs: 20,
    stopTimeoutMs: 300,
    spawnProcess,
    validator: async () => {
      await Promise.resolve();
      return { exitCode: 0, stdout: "ok", stderr: "", error: null };
    }
  });
  supervisors.push(supervisor);

  const pilotStorePath = path.join(directory, "pilot-model.json");
  const config = simpleConfig();
  await savePilotStore(pilotStorePath, {
    version: 1,
    importedAt: "2026-12-28T10:00:00.000Z",
    sourcePath: "fixture.yaml",
    config,
    unsupported: [],
    statuses: options.seedStatuses === false ? {} : {
      "direct-main": status("香港 01", 95),
      "direct-fast": status("日本 02", 38),
      "info-traffic": status("剩余流量：99 GB", 1)
    }
  });

  let clashVergeRunning = options.clashVergeRunning === true;
  const runtimeService = new PilotRuntimeService({
    settingsPath: path.join(directory, "runtime-settings.json"),
    pilotStorePath,
    supervisor,
    autostart: { supported: false, setEnabled: async () => await Promise.resolve() },
    systemProxy: {
      supported: false,
      isOwned: async () => await Promise.resolve(false),
      enable: async () => await Promise.resolve(),
      disableIfOwned: async () => await Promise.resolve(false)
    },
    coreInstaller: async () => await Promise.resolve(),
    clashVergeDetector: async () => await Promise.resolve({
      running: clashVergeRunning,
      processes: clashVergeRunning ? ["verge-mihomo.exe"] : [],
      notice: clashVergeRunning ? "检测到 Clash Verge 正在运行，请先退出它的代理后再连接" : null
    }),
    now: () => new Date("2026-12-28T10:00:00.000Z")
  });

  const snapshot: ClashVergeCutoverSnapshot = {
    running: false,
    processes: [],
    capturedAt: "2026-12-28T10:00:00.000Z",
    executablePath: null
  };
  const cutoverService = new PilotCutoverService({
    runtimeService,
    pilotStorePath,
    backupRoot: path.join(directory, "backups"),
    testRunner: async () => {
      await Promise.resolve();
      return { exitCode: 0, stdout: "ok", stderr: "", error: null };
    },
    clashVergeAdapter: {
      snapshot: async () => await Promise.resolve(snapshot)
    },
    selfChecker: {
      check: async () => await Promise.resolve({
        kernelHealthy: true,
        controllerReachable: true,
        exitIpProbe: true,
        detail: null
      })
    },
    now: () => new Date("2026-12-28T10:00:00.000Z")
  });
  const simpleConnectionService = new SimpleConnectionService({
    runtimeService,
    cutoverService,
    pilotStorePath
  });
  const app = createApp({
    runtimeService,
    cutoverService,
    simpleConnectionService,
    pilotStorePath,
    controlToken: "0123456789abcdef0123456789abcdef"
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

  return {
    api,
    pilotStorePath,
    connectionStatePath: path.join(directory, "connection-state.json"),
    runtimeDir: path.join(directory, "runtime"),
    runtimeService,
    simpleConnectionService,
    setClashVergeRunning(running: boolean) {
      clashVergeRunning = running;
    }
  };
}

describe("simple connection API", () => {
  test("connect picks the fastest real node, applies it, and finishes one-click network takeover", async () => {
    const harness = await createHarness();

    const response = await harness.api("/api/pilot/simple/connect", { method: "POST", body: {} });

    expect(response.status).toBe(200);
    const payload = simpleConnectionResponseSchema.parse(await response.json());
    expect(payload.connected).toBe(true);
    expect(payload.selectedNodeId).toBe("direct-fast");
    expect(payload.selectedNodeName).toBe("日本 02");
    expect(payload.runtime.settings).toMatchObject({ managedMode: true, tun: { enabled: true } });

    const store = await loadPilotStore(harness.pilotStorePath);
    expect(store?.config.dailyFailover.primaryId).toBe("direct-fast");
    const active = await readFile(path.join(harness.runtimeDir, "active.yaml"), "utf8");
    expect(active).toContain("tun:");
    expect(dailyPrimaryName(active)).toBe("日本 02");
  });

  test("selecting a node while connected immediately reapplies it without dropping the connection", async () => {
    const harness = await createHarness();
    await harness.api("/api/pilot/simple/connect", { method: "POST", body: {} });

    const response = await harness.api("/api/pilot/simple/select", {
      method: "POST",
      body: { nodeId: "direct-main" }
    });

    expect(response.status).toBe(200);
    const payload = simpleConnectionResponseSchema.parse(await response.json());
    expect(payload.connected).toBe(true);
    expect(payload.selectedNodeId).toBe("direct-main");
    const active = await readFile(path.join(harness.runtimeDir, "active.yaml"), "utf8");
    expect(active).toContain("tun:");
    expect(dailyPrimaryName(active)).toBe("香港 01");
  });

  test("disconnect turns off network takeover while leaving the managed app state intact", async () => {
    const harness = await createHarness();
    await harness.api("/api/pilot/simple/connect", { method: "POST", body: {} });

    const response = await harness.api("/api/pilot/simple/disconnect", { method: "POST", body: {} });

    expect(response.status).toBe(200);
    const payload = simpleConnectionResponseSchema.parse(await response.json());
    expect(payload.connected).toBe(false);
    expect(payload.runtime.settings).toMatchObject({ managedMode: true, tun: { enabled: false } });
    const active = await readFile(path.join(harness.runtimeDir, "active.yaml"), "utf8");
    expect(active).not.toContain("tun:");
  });

  test("connect fails closed with a plain message when no usable measured node exists", async () => {
    const harness = await createHarness({ seedStatuses: false });

    const response = await harness.api("/api/pilot/simple/connect", { method: "POST", body: {} });

    expect(response.status).toBe(400);
    expect(apiProblemSchema.parse(await response.json()).detail).toContain("请先点“刷新”");
    expect((await harness.runtimeService.getSettings()).managedMode).toBe(false);
  });


  test("connect and disconnect persist the last connection state outside memory", async () => {
    const harness = await createHarness();

    await harness.api("/api/pilot/simple/connect", { method: "POST", body: {} });
    const connected = JSON.parse(await readFile(harness.connectionStatePath, "utf8")) as {
      state: string;
      selectedNodeId: string;
    };
    expect(connected).toMatchObject({ state: "connected", selectedNodeId: "direct-fast" });

    await harness.api("/api/pilot/simple/disconnect", { method: "POST", body: {} });
    const disconnected = JSON.parse(await readFile(harness.connectionStatePath, "utf8")) as {
      state: string;
      selectedNodeId: string;
    };
    expect(disconnected).toMatchObject({ state: "disconnected", selectedNodeId: "direct-fast" });
  });

  test("restoreLastConnection connects only when the persisted state was connected", async () => {
    const disconnectedHarness = await createHarness();
    expect(await disconnectedHarness.simpleConnectionService.restoreLastConnection()).toBe(false);
    expect((await disconnectedHarness.runtimeService.getSettings()).managedMode).toBe(false);

    await saveConnectionState(disconnectedHarness.connectionStatePath, {
      state: "disconnected",
      selectedNodeId: "direct-fast"
    });
    expect(await disconnectedHarness.simpleConnectionService.restoreLastConnection()).toBe(false);
    expect((await disconnectedHarness.runtimeService.getSettings()).managedMode).toBe(false);

    const connectedHarness = await createHarness();
    await saveConnectionState(connectedHarness.connectionStatePath, {
      state: "connected",
      selectedNodeId: "direct-fast"
    });
    expect(await connectedHarness.simpleConnectionService.restoreLastConnection()).toBe(true);
    const settings = await connectedHarness.runtimeService.getSettings();
    expect(settings.managedMode).toBe(true);
    expect(settings.tun.enabled).toBe(true);
    const store = await loadPilotStore(connectedHarness.pilotStorePath);
    expect(store?.config.dailyFailover.primaryId).toBe("direct-fast");
  });



  test("startup restore clears a legacy persisted takeover when there is no connected-state record", async () => {
    const harness = await createHarness();
    await harness.runtimeService.updateSettings({ managedMode: true });
    const settings = await harness.runtimeService.getSettings();
    await harness.runtimeService.updateSettings({ tun: { ...settings.tun, enabled: true } });
    expect((await harness.runtimeService.getSettings()).tun.enabled).toBe(true);

    expect(await harness.simpleConnectionService.restoreLastConnection()).toBe(false);
    expect((await harness.runtimeService.getSettings()).tun.enabled).toBe(false);
  });

  test("Clash Verge conflict blocks connect, select, and automatic restore without touching it", async () => {
    const harness = await createHarness({ clashVergeRunning: true });

    const connectResponse = await harness.api("/api/pilot/simple/connect", { method: "POST", body: {} });
    expect(connectResponse.status).toBe(400);
    expect(apiProblemSchema.parse(await connectResponse.json()).detail).toBe(
      "检测到 Clash Verge 正在运行，请先退出它的代理后再连接"
    );
    expect((await harness.runtimeService.getSettings()).managedMode).toBe(false);

    const selectResponse = await harness.api("/api/pilot/simple/select", {
      method: "POST",
      body: { nodeId: "direct-fast" }
    });
    expect(selectResponse.status).toBe(400);
    expect(apiProblemSchema.parse(await selectResponse.json()).detail).toBe(
      "检测到 Clash Verge 正在运行，请先退出它的代理后再连接"
    );

    harness.setClashVergeRunning(false);
    await harness.runtimeService.updateSettings({ managedMode: true });
    const settings = await harness.runtimeService.getSettings();
    await harness.runtimeService.updateSettings({ tun: { ...settings.tun, enabled: true } });
    harness.setClashVergeRunning(true);
    await saveConnectionState(harness.connectionStatePath, {
      state: "connected",
      selectedNodeId: "direct-fast"
    });
    let restoreError: unknown = null;
    try {
      await harness.simpleConnectionService.restoreLastConnection();
    } catch (error) {
      restoreError = error;
    }
    expect(restoreError).toBeInstanceOf(Error);
    expect((restoreError as Error).message).toBe(
      "检测到 Clash Verge 正在运行，请先退出它的代理后再连接"
    );
    expect((await harness.runtimeService.getSettings()).tun.enabled).toBe(false);
  });

});
