import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type SpawnOptions } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { importClashProfile } from "../src/core/import-clash";
import { MihomoKernelSupervisor, type SupervisorSpawn } from "../src/mihomo/supervisor";
import { createApp } from "../src/server/app";
import type { FetchLike } from "../src/server/mihomo";
import { savePilotStore } from "../src/server/pilot-store";
import { layerServiceModeFromEnv, PilotRuntimeService } from "../src/server/runtime";
import { apiProblemSchema, pilotClientHeaderName, pilotClientHeaderValue } from "../src/shared/control-plane";
import {
  pilotRuntimeResponseSchema,
  pilotRuntimeSettingsResponseSchema,
  type PilotStoreInput
} from "../src/shared/pilot";

const temporaryDirectories: string[] = [];
const supervisors: MihomoKernelSupervisor[] = [];

async function createTempDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stormpetrel-runtime-api-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(supervisors.splice(0).map(async (supervisor) => {
    await supervisor.shutdown().catch(() => undefined);
  }));
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" }
  });
}

async function createHarness(options: { readonly seedStore?: PilotStoreInput; readonly clashVergeRunning?: boolean; readonly autostartSupported?: boolean } = {}) {
  const directory = await createTempDirectory();
  const fakeDaemonPath = path.join(directory, "fake-daemon.js");
  await writeFile(fakeDaemonPath, "setInterval(() => {}, 1000);\n", "utf8");
  const spawnProcess: SupervisorSpawn = (_command, args, options: SpawnOptions) => {
    if (args.includes("-t")) {
      throw new Error("test validator should replace validation spawning");
    }
    return spawn(process.execPath, [fakeDaemonPath, ...args], options);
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
  const autostartValues: boolean[] = [];
  const proxyPorts: number[] = [];
  let coreInstallCount = 0;
  let proxyOwned = false;
  const autostart = {
    supported: options.autostartSupported !== false,
    setEnabled: async (enabled: boolean) => {
      autostartValues.push(enabled);
      await Promise.resolve();
    }
  };
  const systemProxy = {
    supported: true,
    isOwned: async () => {
      await Promise.resolve();
      return proxyOwned;
    },
    enable: async (port: number) => {
      proxyPorts.push(port);
      proxyOwned = true;
      await Promise.resolve();
    },
    disableIfOwned: async () => {
      await Promise.resolve();
      const wasOwned = proxyOwned;
      proxyOwned = false;
      return wasOwned;
    }
  };
  const pilotStorePath = path.join(directory, "pilot-model.json");
  if (options.seedStore !== undefined) {
    await savePilotStore(pilotStorePath, options.seedStore);
  }
  const runtimeService = new PilotRuntimeService({
    settingsPath: path.join(directory, "runtime-settings.json"),
    pilotStorePath,
    supervisor,
    autostart,
    systemProxy,
    coreInstaller: async () => {
      coreInstallCount += 1;
      await Promise.resolve();
    },
    clashVergeDetector: async () => {
      await Promise.resolve();
      return {
        running: options.clashVergeRunning === true,
        processes: options.clashVergeRunning === true ? ["verge-mihomo.exe"] : [],
        notice: options.clashVergeRunning === true ? "检测到 Clash Verge 正在运行，请先退出它的代理后再连接" : null
      };
    },
    now: () => new Date("2026-12-27T09:00:00.000Z")
  });
  const upstreamUrls: string[] = [];
  const fetcher: FetchLike = async (input) => {
    await Promise.resolve();
    const rawUrl = input instanceof URL ? input.toString() : input instanceof Request ? input.url : input;
    const url = new URL(rawUrl);
    upstreamUrls.push(url.toString());
    if (url.pathname === "/version") {
      return json({ meta: true, version: "managed-test" });
    }
    if (url.pathname === "/configs") {
      return json({ mode: "rule", "log-level": "info", "mixed-port": 17897, "allow-lan": false });
    }
    return json({ message: "not found" }, 404);
  };
  const app = createApp({ fetcher, runtimeService });

  async function api(pathname: string, options: { method?: string; body?: unknown } = {}): Promise<Response> {
    const headers = new Headers();
    headers.set(pilotClientHeaderName, pilotClientHeaderValue);
    headers.set("x-mihomo-url", "http://127.0.0.1:9090");
    const init: RequestInit = { method: options.method ?? "GET", headers };
    if (options.body !== undefined) {
      headers.set("content-type", "application/json");
      init.body = JSON.stringify(options.body);
    }
    return app.fetch(new Request(`http://127.0.0.1:8787${pathname}`, init));
  }

  return { api, autostartValues, proxyPorts, upstreamUrls, runtimeService, runtimeDir: path.join(directory, "runtime"), coreInstallCount: () => coreInstallCount };
}


describe("layer service mode", () => {
  test("maps the explicit sidecar environment and defaults external daemons to attached service", () => {
    expect(layerServiceModeFromEnv({ STORMPETREL_LAYER_MODE: "managed-sidecar" })).toBe("managed-sidecar");
    expect(layerServiceModeFromEnv({})).toBe("attached-service");
    expect(layerServiceModeFromEnv({ STORMPETREL_LAYER_MODE: "unexpected" })).toBe("attached-service");
  });
});

describe("managed runtime API", () => {
  test("exposes startup defaults and the mocked Clash Verge conflict notice in plain Chinese", async () => {
    const harness = await createHarness({ clashVergeRunning: true });

    const settingsResponse = await harness.api("/api/pilot/settings");
    expect(settingsResponse.status).toBe(200);
    expect(pilotRuntimeSettingsResponseSchema.parse(await settingsResponse.json())).toEqual({
      settings: {
        managedMode: false,
        windowsAutostart: true,
        systemProxy: false,
        tun: {
          enabled: false,
          stack: "system",
          autoRoute: true,
          autoDetectInterface: true,
          strictRoute: false,
          dnsHijack: ["any:53"]
        }
      },
      windowsAutostartSupported: true,
      systemProxySupported: true
    });

    const runtimeResponse = await harness.api("/api/pilot/runtime");
    expect(runtimeResponse.status).toBe(200);
    const runtime = pilotRuntimeResponseSchema.parse(await runtimeResponse.json());
    expect(runtime).toMatchObject({
      generatedAt: "2026-12-27T09:00:00.000Z",
      serviceMode: "attached-service",
      settings: {
        managedMode: false,
        windowsAutostart: true,
        systemProxy: false,
        tun: {
          enabled: false,
          stack: "system",
          autoRoute: true,
          autoDetectInterface: true,
          strictRoute: false,
          dnsHijack: ["any:53"]
        }
      },
      systemProxyOwned: false
    });
    expect(runtime.clashVerge.running).toBe(true);
    expect(runtime.clashVerge.processes).toEqual(["verge-mihomo.exe"]);
    expect(runtime.clashVerge.notice).toContain("检测到 Clash Verge 正在运行");
    expect(runtime.notices.join("\n")).toContain("请先退出它的代理后再连接");
    expect(runtime.supervisor.running).toBe(false);
  });

  test("managed-mode toggle starts the isolated kernel and routes controller API traffic to it instead of Clash Verge", async () => {
    const harness = await createHarness();

    const patchResponse = await harness.api("/api/pilot/settings", {
      method: "PATCH",
      body: { managedMode: true }
    });
    expect(patchResponse.status).toBe(200);
    expect(pilotRuntimeSettingsResponseSchema.parse(await patchResponse.json()).settings.managedMode).toBe(true);
    expect(harness.coreInstallCount()).toBe(1);

    const runtime = pilotRuntimeResponseSchema.parse(await (await harness.api("/api/pilot/runtime")).json());
    expect(runtime.supervisor).toMatchObject({ health: "running", running: true, controllerUrl: "http://127.0.0.1:19090", mixedPort: 17897 });

    const healthResponse = await harness.api("/api/health");
    expect(healthResponse.status).toBe(200);
    expect(harness.upstreamUrls.length).toBeGreaterThan(0);
    expect(harness.upstreamUrls.every((url) => url.startsWith("http://127.0.0.1:19090/"))).toBe(true);
    expect(harness.upstreamUrls.join(" ")).not.toContain("127.0.0.1:9090");
  });

  test("Windows autostart defaults on, is restored at startup, and can still be turned off and on explicitly", async () => {
    const harness = await createHarness();
    const settingsResponse = await harness.api("/api/pilot/settings");
    expect(pilotRuntimeSettingsResponseSchema.parse(await settingsResponse.json()).settings.windowsAutostart).toBe(true);
    expect(harness.autostartValues).toEqual([]);
    expect(harness.proxyPorts).toEqual([]);

    await harness.runtimeService.restoreStartupBehavior();
    expect(harness.autostartValues).toEqual([true]);

    const disableResponse = await harness.api("/api/pilot/settings", {
      method: "PATCH",
      body: { windowsAutostart: false }
    });
    expect(disableResponse.status).toBe(200);
    const enableResponse = await harness.api("/api/pilot/settings", {
      method: "PATCH",
      body: { windowsAutostart: true }
    });
    expect(enableResponse.status).toBe(200);
    expect(harness.autostartValues).toEqual([true, false, true]);

    const proxyWithoutKernel = await harness.api("/api/pilot/settings", {
      method: "PATCH",
      body: { systemProxy: true }
    });
    expect(proxyWithoutKernel.status).toBe(400);
    expect(harness.proxyPorts).toEqual([]);

    await harness.api("/api/pilot/settings", { method: "PATCH", body: { managedMode: true } });
    const proxyResponse = await harness.api("/api/pilot/settings", {
      method: "PATCH",
      body: { systemProxy: true }
    });
    expect(proxyResponse.status).toBe(200);
    expect(harness.proxyPorts).toEqual([17897]);
  });

  test("Windows autostart preference is stored when the service cannot write the user startup key directly", async () => {
    const harness = await createHarness({ autostartSupported: false });

    const response = await harness.api("/api/pilot/settings", {
      method: "PATCH",
      body: { windowsAutostart: false }
    });

    expect(response.status).toBe(200);
    expect(pilotRuntimeSettingsResponseSchema.parse(await response.json()).settings.windowsAutostart).toBe(false);
    expect((await harness.runtimeService.getSettings()).windowsAutostart).toBe(false);
    expect(harness.autostartValues).toEqual([]);
  });

  test("Clash Verge conflict blocks direct system-proxy and network takeover settings", async () => {
    const harness = await createHarness({ clashVergeRunning: true });
    await harness.api("/api/pilot/settings", { method: "PATCH", body: { managedMode: true } });

    const proxyResponse = await harness.api("/api/pilot/settings", {
      method: "PATCH",
      body: { systemProxy: true }
    });
    expect(proxyResponse.status).toBe(400);
    expect(apiProblemSchema.parse(await proxyResponse.json()).detail).toBe(
      "检测到 Clash Verge 正在运行，请先退出它的代理后再连接"
    );

    const tunResponse = await harness.api("/api/pilot/settings", {
      method: "PATCH",
      body: {
        tun: {
          enabled: true,
          stack: "system",
          autoRoute: true,
          autoDetectInterface: true,
          strictRoute: false,
          dnsHijack: ["any:53"]
        }
      }
    });
    expect(tunResponse.status).toBe(400);
    expect(apiProblemSchema.parse(await tunResponse.json()).detail).toBe(
      "检测到 Clash Verge 正在运行，请先退出它的代理后再连接"
    );
    expect(harness.proxyPorts).toEqual([]);
    expect((await harness.runtimeService.getSettings()).tun.enabled).toBe(false);
  });

  test("managed startup compiles the persisted pilot model instead of booting an empty fallback config", async () => {
    const imported = importClashProfile(`
proxies:
  - name: 托管机器
    type: ss
    server: managed.example.test
    port: 1443
    cipher: aes-128-gcm
    password: managed-password
rules:
  - MATCH,托管机器
`);
    const harness = await createHarness({
      seedStore: {
        version: 1,
        importedAt: "2026-12-27T08:45:00.000Z",
        sourcePath: "fixture.yaml",
        config: imported.config,
        unsupported: imported.unsupported,
        statuses: {}
      }
    });

    const response = await harness.api("/api/pilot/settings", {
      method: "PATCH",
      body: { managedMode: true }
    });

    expect(response.status).toBe(200);
    expect(harness.coreInstallCount()).toBe(1);
    const active = await readFile(path.join(harness.runtimeDir, "active.yaml"), "utf8");
    expect(active).toContain("managed.example.test");
    expect(active).toContain("managed-password");
  });

  test("TUN settings compile into the managed kernel only after managed mode is enabled", async () => {
    const imported = importClashProfile(`
proxies:
  - name: 托管机器
    type: ss
    server: managed.example.test
    port: 1443
    cipher: aes-128-gcm
    password: managed-password
rules:
  - MATCH,托管机器
`);
    const harness = await createHarness({
      seedStore: {
        version: 1,
        importedAt: "2026-12-27T08:45:00.000Z",
        sourcePath: "fixture.yaml",
        config: imported.config,
        unsupported: imported.unsupported,
        statuses: {}
      }
    });

    const rejected = await harness.api("/api/pilot/settings", {
      method: "PATCH",
      body: {
        tun: {
          enabled: true,
          stack: "system",
          autoRoute: true,
          autoDetectInterface: true,
          strictRoute: false,
          dnsHijack: ["any:53"]
        }
      }
    });
    expect(rejected.status).toBe(400);

    await harness.api("/api/pilot/settings", { method: "PATCH", body: { managedMode: true } });
    const response = await harness.api("/api/pilot/settings", {
      method: "PATCH",
      body: {
        tun: {
          enabled: true,
          stack: "system",
          autoRoute: true,
          autoDetectInterface: true,
          strictRoute: false,
          dnsHijack: ["any:53"]
        }
      }
    });

    expect(response.status).toBe(200);
    expect(pilotRuntimeSettingsResponseSchema.parse(await response.json()).settings.tun.enabled).toBe(true);
    const active = await readFile(path.join(harness.runtimeDir, "active.yaml"), "utf8");
    expect(active).toContain("tun:");
    expect(active).toContain("dns-hijack:");
  });

  test("turning managed mode off also turns off the stored system-proxy opt-in", async () => {
    const harness = await createHarness();
    await harness.api("/api/pilot/settings", { method: "PATCH", body: { managedMode: true } });
    await harness.api("/api/pilot/settings", { method: "PATCH", body: { systemProxy: true } });

    const response = await harness.api("/api/pilot/settings", {
      method: "PATCH",
      body: { managedMode: false }
    });

    expect(response.status).toBe(200);
    const parsed = pilotRuntimeSettingsResponseSchema.parse(await response.json());
    expect(parsed.settings).toMatchObject({ managedMode: false, systemProxy: false });
  });

  test("shutdown endpoint cleans Stormpetrel-owned proxy state and stops the managed kernel", async () => {
    const harness = await createHarness();
    await harness.api("/api/pilot/settings", { method: "PATCH", body: { managedMode: true } });
    await harness.api("/api/pilot/settings", { method: "PATCH", body: { systemProxy: true } });
    expect((await harness.runtimeService.runtimeResponse()).systemProxyOwned).toBe(true);

    const response = await harness.api("/api/pilot/shutdown", { method: "POST", body: {} });

    expect(response.status).toBe(204);
    const runtime = await harness.runtimeService.runtimeResponse();
    expect(runtime.systemProxyOwned).toBe(false);
    expect(runtime.supervisor).toMatchObject({ running: false, health: "stopped" });
  });
});
