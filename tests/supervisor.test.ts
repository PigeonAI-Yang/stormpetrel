import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type SpawnOptions } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  MihomoKernelSupervisor,
  minimalManagedConfigYaml,
  prepareManagedConfigYaml,
  type SupervisorSpawn
} from "../src/mihomo/supervisor";

const temporaryDirectories: string[] = [];
const supervisors: MihomoKernelSupervisor[] = [];

async function createTempDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stormpetrel-supervisor-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(supervisors.splice(0).map(async (supervisor) => {
    await supervisor.shutdown().catch(() => undefined);
  }));
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const fakeCoreSource = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
function valueAfter(flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}
const configPath = valueAfter("-f");
const runtimeDir = valueAfter("-d") || process.cwd();
let yaml = "";
try {
  yaml = fs.readFileSync(configPath, "utf8");
} catch {}
if (args.includes("-t")) {
  if (yaml.includes("invalid-config")) {
    console.error("fake validation rejected config");
    process.exit(1);
  }
  console.log("fake validation ok");
  process.exit(0);
}
if (yaml.includes("crash-at-start")) {
  process.exit(3);
} else if (yaml.includes("crash-after-grace")) {
  const marker = path.join(runtimeDir, "crash-count.txt");
  let count = 0;
  try {
    count = Number.parseInt(fs.readFileSync(marker, "utf8"), 10) || 0;
  } catch {}
  fs.writeFileSync(marker, String(count + 1));
  if (count < 2) {
    setTimeout(() => process.exit(7), 320);
  }
}
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
setInterval(() => {}, 1000);
`;

interface SpawnRecord {
  readonly args: readonly string[];
}

async function createHarness(options: {
  readonly startupGraceMs?: number;
  readonly baseBackoffMs?: number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
} = {}) {
  const directory = await createTempDirectory();
  const runtimeDir = path.join(directory, "runtime");
  const fakeCorePath = path.join(directory, "fake-mihomo.js");
  await writeFile(fakeCorePath, fakeCoreSource, "utf8");
  const spawns: SpawnRecord[] = [];
  const spawnProcess: SupervisorSpawn = (command, args, spawnOptions: SpawnOptions) => {
    spawns.push({ args });
    return spawn(process.execPath, [fakeCorePath, ...args], spawnOptions);
  };
  const supervisor = new MihomoKernelSupervisor({
    runtimeDir,
    corePath: "fake-mihomo",
    startupGraceMs: options.startupGraceMs ?? 200,
    stopTimeoutMs: 300,
    validationTimeoutMs: 2000,
    baseBackoffMs: options.baseBackoffMs ?? 5,
    maxBackoffMs: 20,
    stableResetMs: 5000,
    spawnProcess,
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    now: () => new Date("2026-12-27T08:00:00.000Z")
  });
  supervisors.push(supervisor);
  return { supervisor, runtimeDir, spawns };
}

function validConfig(marker: string): string {
  return `mixed-port: 7897\nexternal-controller: 127.0.0.1:9090\nmode: rule\nx-test-marker: ${marker}\nrules:\n  - MATCH,DIRECT\n`;
}

async function waitFor(condition: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("timed out waiting for supervisor condition");
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}

describe("managed mihomo kernel supervisor", () => {
  test("validates with -t -d runtime -f candidate, starts with isolated ports, persists last-known-good, and stops cleanly", async () => {
    const harness = await createHarness();

    const result = await harness.supervisor.applyConfig(validConfig("good-config"));

    expect(result).toMatchObject({ applied: true, valid: true, reloaded: true, rolledBack: false });
    const validationCall = harness.spawns.find((entry) => entry.args.includes("-t"));
    expect(validationCall?.args.slice(0, 4)).toEqual(["-t", "-d", harness.runtimeDir, "-f"]);
    expect(validationCall?.args[4]).toBe(path.join(harness.runtimeDir, "candidate.yaml"));
    expect(harness.spawns.some((entry) => entry.args.join(" ").includes("9090"))).toBe(false);

    const active = await readFile(path.join(harness.runtimeDir, "active.yaml"), "utf8");
    expect(active).toContain("mixed-port: 17897");
    expect(active).toContain("external-controller: 127.0.0.1:19090");
    expect(active).not.toContain("mixed-port: 7897");
    expect(await readFile(path.join(harness.runtimeDir, "last-known-good.yaml"), "utf8")).toBe(active);

    const running = harness.supervisor.status();
    expect(running).toMatchObject({
      health: "running",
      running: true,
      restartCount: 0,
      rollbackActive: false,
      lastKnownGoodUpdatedAt: "2026-12-27T08:00:00.000Z"
    });
    expect(running.pid).not.toBeNull();

    await harness.supervisor.stop();
    expect(harness.supervisor.status()).toMatchObject({ health: "stopped", running: false, pid: null });
  });

  test("rolls back and restarts last-known-good when a newly applied config fails pre-flight validation", async () => {
    const harness = await createHarness();
    await harness.supervisor.applyConfig(validConfig("first-good-config"));
    const goodActive = await readFile(path.join(harness.runtimeDir, "active.yaml"), "utf8");

    const result = await harness.supervisor.applyConfig(validConfig("invalid-config"));

    expect(result).toMatchObject({ applied: false, valid: false, reloaded: false, rolledBack: true });
    expect(await readFile(path.join(harness.runtimeDir, "active.yaml"), "utf8")).toBe(goodActive);
    const status = harness.supervisor.status();
    expect(status).toMatchObject({ health: "running", running: true, rollbackActive: true });
    expect(status.restartCount).toBe(1);
    expect(status.notice).toContain("已自动回滚到最近可用配置");
    expect(status.notice).toContain("配置未通过 mihomo 预检");
  });

  test("rolls back to last-known-good when a validated config crashes inside the startup grace window", async () => {
    const harness = await createHarness();
    await harness.supervisor.applyConfig(validConfig("stable-config"));

    const result = await harness.supervisor.applyConfig(validConfig("crash-at-start"));

    expect(result).toMatchObject({ applied: false, valid: true, reloaded: false, rolledBack: true });
    const active = await readFile(path.join(harness.runtimeDir, "active.yaml"), "utf8");
    expect(active).toContain("stable-config");
    expect(active).not.toContain("crash-at-start");
    const status = harness.supervisor.status();
    expect(status).toMatchObject({ health: "running", running: true, rollbackActive: true });
    expect(status.lastExitReason).toContain("exit code 3");
    expect(status.notice).toContain("启动后崩溃");
  });

  test("watchdog restarts an unexpectedly crashed kernel with exponential backoff and records health details", async () => {
    const sleeps: number[] = [];
    const harness = await createHarness({
      baseBackoffMs: 6,
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
        await Promise.resolve();
      }
    });
    await harness.supervisor.applyConfig(validConfig("crash-after-grace"));
    expect(harness.supervisor.status().running).toBe(true);

    await waitFor(() => harness.supervisor.status().restartCount === 2 && harness.supervisor.status().notice?.includes("意外退出后已自动重启") === true);

    expect(sleeps).toEqual([6, 12]);
    const status = harness.supervisor.status();
    expect(status).toMatchObject({ health: "running", restartCount: 2, consecutiveFailureCount: 2 });
    expect(status.lastExitReason).toContain("exit code 7");
    expect(status.notice).toContain("意外退出后已自动重启");
  });

  test("explicit rollback restores last-known-good, restarts the kernel, and reports validation details", async () => {
    const harness = await createHarness();
    await harness.supervisor.applyConfig(validConfig("manual-good-config"));
    const goodActive = await readFile(path.join(harness.runtimeDir, "active.yaml"), "utf8");
    await writeFile(path.join(harness.runtimeDir, "active.yaml"), validConfig("user-candidate-config"), "utf8");

    const result = await harness.supervisor.rollbackToLastKnownGood();

    expect(result).toMatchObject({ rolledBack: true, restored: true, reloaded: true });
    expect(result.validation?.valid).toBe(true);
    expect(result.diagnostics.map((entry) => entry.message).join("\n")).toContain("已回退到最近可用配置");
    expect(await readFile(path.join(harness.runtimeDir, "active.yaml"), "utf8")).toBe(goodActive);
    expect(harness.supervisor.status()).toMatchObject({ health: "running", running: true, rollbackActive: true });
    expect(harness.supervisor.status().notice).toContain("已按你的确认回退");
  });

  test("explicit rollback reports a missing last-known-good without stopping a healthy kernel", async () => {
    const harness = await createHarness();

    const result = await harness.supervisor.rollbackToLastKnownGood();

    expect(result).toMatchObject({ rolledBack: false, restored: false, reloaded: false, backupPath: null, validation: null });
    expect(result.diagnostics[0]?.message).toContain("last-known-good.yaml");
  });

  test("start uses the isolated minimal config and shutdown terminates the child without restart", async () => {
    const harness = await createHarness();

    await harness.supervisor.start();
    const status = harness.supervisor.status();
    expect(status).toMatchObject({ health: "running", running: true });
    const active = await readFile(path.join(harness.runtimeDir, "active.yaml"), "utf8");
    expect(active).toBe(minimalManagedConfigYaml("127.0.0.1", 19090, 17897));

    await harness.supervisor.shutdown();
    await new Promise((resolve) => {
      setTimeout(resolve, 30);
    });
    expect(harness.supervisor.status()).toMatchObject({ health: "stopped", running: false, restartCount: 0 });
  });
});

describe("managed config isolation", () => {
  test("removes legacy Clash listener ports and forces loopback controller and dedicated mixed port", () => {
    const prepared = prepareManagedConfigYaml("port: 7890\nsocks-port: 7891\nmixed-port: 7897\nexternal-controller: 127.0.0.1:9090\nallow-lan: true\nrules: [MATCH,DIRECT]\n", "127.0.0.1", 19090, 17897);

    expect(prepared).toContain("mixed-port: 17897");
    expect(prepared).toContain("external-controller: 127.0.0.1:19090");
    expect(prepared).toContain("allow-lan: false");
    expect(prepared).not.toContain("socks-port");
    expect(prepared).not.toContain("port: 7890");
  });
});
