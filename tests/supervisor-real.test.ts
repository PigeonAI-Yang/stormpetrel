import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { ensureMihomoCore } from "../scripts/install-mihomo";
import { MihomoKernelSupervisor } from "../src/mihomo/supervisor";

const temporaryDirectories: string[] = [];
const supervisors: MihomoKernelSupervisor[] = [];

async function createTempDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stormpetrel-real-supervisor-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address === "object" && address !== null) {
        const { port } = address;
        server.close(() => resolve(port));
      } else {
        server.close(() => reject(new Error("unable to allocate a loopback test port")));
      }
    });
  });
}

afterEach(async () => {
  await Promise.all(supervisors.splice(0).map(async (supervisor) => {
    await supervisor.shutdown().catch(() => undefined);
  }));
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("real managed mihomo kernel integration", () => {
  test("boots an isolated loopback kernel, exposes its own controller, persists last-known-good, and shuts down cleanly", async () => {
    const directory = await createTempDirectory();
    const controllerPort = await freePort();
    const mixedPort = await freePort();
    const corePath = process.env.MIHOMO_CORE_PATH ?? await ensureMihomoCore();
    const supervisor = new MihomoKernelSupervisor({
      runtimeDir: directory,
      corePath,
      controllerPort,
      mixedPort,
      startupGraceMs: 1600,
      validationTimeoutMs: 10000
    });
    supervisors.push(supervisor);

    await supervisor.start();

    const status = supervisor.status();
    expect(status).toMatchObject({ health: "running", running: true, rollbackActive: false, restartCount: 0 });
    const active = await readFile(path.join(directory, "active.yaml"), "utf8");
    expect(active).toContain(`external-controller: 127.0.0.1:${controllerPort}`);
    expect(active).toContain(`mixed-port: ${mixedPort}`);
    expect(await readFile(path.join(directory, "last-known-good.yaml"), "utf8")).toBe(active);

    const response = await fetch(`${status.controllerUrl}/version`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ meta: true });

    await supervisor.shutdown();
    expect(supervisor.status()).toMatchObject({ health: "stopped", running: false, pid: null });
  }, 25000);
});
