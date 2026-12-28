import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type SpawnOptions } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MihomoKernelSupervisor, type SupervisorSpawn } from "../src/mihomo/supervisor";
import { createApp } from "../src/server/app";
import { PilotCutoverService, type ClashVergeCutoverSnapshot } from "../src/server/cutover";
import { savePilotStore } from "../src/server/pilot-store";
import type { CoreTestRunner } from "../src/server/reload";
import { PilotRuntimeService } from "../src/server/runtime";
import { pilotClientHeaderName, pilotClientHeaderValue } from "../src/shared/control-plane";
import { cutoverStatusSchema, type CutoverSelfCheck, type PilotConfig } from "../src/shared/pilot";

const temporaryDirectories: string[] = [];
const supervisors: MihomoKernelSupervisor[] = [];

async function createTempDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stormpetrel-cutover-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(supervisors.splice(0).map(async (supervisor) => {
    await supervisor.shutdown().catch(() => undefined);
  }));
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function cutoverConfig(): PilotConfig {
  return {
    nodes: [
      {
        id: "direct-main",
        name: "测试直连机",
        type: "ss",
        server: "direct.example.test",
        port: 1443,
        role: "direct",
        enabled: true,
        rawConfig: { cipher: "aes-128-gcm", password: "cutover-secret" }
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

function runner(valid: boolean, captured: { yaml?: string } = {}): CoreTestRunner {
  return async (configPath) => {
    captured.yaml = await readFile(configPath, "utf8");
    return valid
      ? { exitCode: 0, stdout: "configuration test is successful", stderr: "", error: null }
      : { exitCode: 1, stdout: "", stderr: "bad tun config", error: null };
  };
}

function passingSelfCheck(): CutoverSelfCheck {
  return {
    kernelHealthy: true,
    controllerReachable: true,
    exitIpProbe: true,
    detail: null
  };
}

async function createHarness(options: {
  readonly runnerValid?: boolean;
  readonly selfCheck?: CutoverSelfCheck;
  readonly clashVergeRunning?: boolean;
} = {}) {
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
  await savePilotStore(pilotStorePath, {
    version: 1,
    importedAt: "2026-12-27T10:00:00.000Z",
    sourcePath: "fixture.yaml",
    config: cutoverConfig(),
    unsupported: [],
    statuses: {}
  });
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
    clashVergeDetector: async () => await Promise.resolve({ running: false, processes: [], notice: null }),
    now: () => new Date("2026-12-27T10:00:00.000Z")
  });
  await runtimeService.updateSettings({ managedMode: true });

  const adapterCalls = { snapshot: 0 };
  const snapshot: ClashVergeCutoverSnapshot = {
    running: options.clashVergeRunning === true,
    processes: options.clashVergeRunning === true ? ["clash-verge.exe"] : [],
    capturedAt: "2026-12-27T10:00:00.000Z",
    executablePath: "C:\\Test\\Clash Verge.exe"
  };
  let timerCallback: (() => void) | null = null;
  const captured: { yaml?: string } = {};
  const cutoverService = new PilotCutoverService({
    runtimeService,
    pilotStorePath,
    backupRoot: path.join(directory, "backups"),
    testRunner: runner(options.runnerValid ?? true, captured),
    clashVergeAdapter: {
      snapshot: async () => {
        adapterCalls.snapshot += 1;
        await Promise.resolve();
        return snapshot;
      }
    },
    selfChecker: {
      check: async () => {
        await Promise.resolve();
        return options.selfCheck ?? passingSelfCheck();
      }
    },
    now: () => new Date("2026-12-27T10:00:00.000Z"),
    setTimer: (callback) => {
      timerCallback = callback;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => undefined
  });
  const app = createApp({ runtimeService, cutoverService, controlToken: "0123456789abcdef0123456789abcdef" });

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
    adapterCalls,
    captured,
    cutoverService,
    directory,
    pilotStorePath,
    runtimeDir: path.join(directory, "runtime"),
    runtimeService,
    fireTimeout: () => timerCallback?.()
  };
}

async function waitForPhase(service: PilotCutoverService, phases: string[]): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (phases.includes(service.getStatus().phase)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`cutover did not reach ${phases.join("/")}; current phase is ${service.getStatus().phase}`);
}

describe("safe TUN cutover", () => {
  test("happy path validates, backs up, never touches Clash Verge, applies TUN, confirms and commits", async () => {
    const harness = await createHarness();

    const started = await harness.api("/api/cutover/start", {
      method: "POST",
      body: { timeoutSec: 30, autoConfirm: false }
    });
    expect(started.status).toBe(200);
    const awaiting = cutoverStatusSchema.parse(await started.json());
    expect(awaiting.phase).toBe("awaiting-confirmation");
    expect(awaiting.backupDir).not.toBeNull();
    expect(awaiting.audit.map((entry) => entry.step)).toEqual(["预检", "预检", "备份", "检查 Clash Verge", "启用 TUN", "限时自检", "等待确认"]);
    expect(harness.adapterCalls).toEqual({ snapshot: 1 });
    expect(harness.captured.yaml).toContain("tun:");
    expect(harness.captured.yaml).toContain("dns-hijack:");

    const backupYaml = await readFile(path.join(awaiting.backupDir ?? "", "candidate-tun.yaml"), "utf8");
    expect(backupYaml).toContain("tun:");

    const confirmed = await harness.api("/api/cutover/confirm", { method: "POST", body: {} });
    expect(confirmed.status).toBe(200);
    const committed = cutoverStatusSchema.parse(await confirmed.json());
    expect(committed.phase).toBe("committed");
    expect(committed.running).toBe(false);
    expect((await harness.runtimeService.getSettings()).tun.enabled).toBe(true);
    const active = await readFile(path.join(harness.runtimeDir, "active.yaml"), "utf8");
    expect(active).toContain("tun:");
  });

  test("self-check failure automatically rolls back Stormpetrel without touching Clash Verge", async () => {
    const harness = await createHarness({
      selfCheck: {
        kernelHealthy: true,
        controllerReachable: true,
        exitIpProbe: false,
        detail: "出口探测没有返回结果"
      }
    });

    const response = await harness.api("/api/cutover/start", {
      method: "POST",
      body: { timeoutSec: 30, autoConfirm: false }
    });

    expect(response.status).toBe(200);
    const status = cutoverStatusSchema.parse(await response.json());
    expect(status.phase).toBe("rolled-back");
    expect(status.failureReason).toContain("出口探测没有返回结果");
    expect(harness.adapterCalls).toEqual({ snapshot: 1 });
    expect((await harness.runtimeService.getSettings()).tun.enabled).toBe(false);
    const active = await readFile(path.join(harness.runtimeDir, "active.yaml"), "utf8");
    expect(active).not.toContain("tun:");
  });

  test("confirmation timeout automatically rolls back without touching Clash Verge", async () => {
    const harness = await createHarness();
    const response = await harness.api("/api/cutover/start", {
      method: "POST",
      body: { timeoutSec: 30, autoConfirm: false }
    });
    expect(cutoverStatusSchema.parse(await response.json()).phase).toBe("awaiting-confirmation");

    harness.fireTimeout();
    await waitForPhase(harness.cutoverService, ["rolled-back", "failed"]);

    const status = harness.cutoverService.getStatus();
    expect(status.phase).toBe("rolled-back");
    expect(status.failureReason).toContain("确认时限已到");
    expect(harness.adapterCalls.snapshot).toBe(1);
    expect((await harness.runtimeService.getSettings()).tun.enabled).toBe(false);
  });

  test("bad candidate config fails pre-flight after the read-only conflict check and before any system change", async () => {
    const harness = await createHarness({ runnerValid: false });

    const response = await harness.api("/api/cutover/start", {
      method: "POST",
      body: { timeoutSec: 30, autoConfirm: false }
    });

    expect(response.status).toBe(200);
    const status = cutoverStatusSchema.parse(await response.json());
    expect(status.failureReason).toContain("候选 TUN 配置预检失败");
    expect(harness.adapterCalls).toEqual({ snapshot: 1 });
    expect((await harness.runtimeService.getSettings()).tun.enabled).toBe(false);
  });


  test("running Clash Verge stops cutover before validation or any system change", async () => {
    const harness = await createHarness({ clashVergeRunning: true });

    const response = await harness.api("/api/cutover/start", {
      method: "POST",
      body: { timeoutSec: 30, autoConfirm: false }
    });

    expect(response.status).toBe(400);
    expect(harness.adapterCalls).toEqual({ snapshot: 1 });
    expect(harness.captured.yaml).toBeUndefined();
    expect((await harness.runtimeService.getSettings()).tun.enabled).toBe(false);
    expect(harness.cutoverService.getStatus().phase).toBe("idle");
  });

});
