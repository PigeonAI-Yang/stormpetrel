import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stormpetrel-webroot-test-"));
  await mkdir(path.join(directory, "assets"), { recursive: true });
  temporaryDirectories.push(directory);
  return directory;
}

async function unusedPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address !== "object" || address === null) {
        server.close();
        reject(new Error("unable to allocate a loopback test port"));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error !== undefined) {
          reject(error);
        } else {
          resolve(port);
        }
      });
    });
  });
}

async function waitForServer(port: number, processExited: Promise<number>): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      if (response.ok) {
        return;
      }
    } catch {
      // The server is still starting.
    }
    if (await Promise.race([
      processExited.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 20))
    ])) {
      throw new Error("control-plane server exited before becoming ready");
    }
  }
  throw new Error("control-plane server did not become ready in time");
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("desktop control-plane web root", () => {
  test("serves index and assets from STORMPETREL_WEB_ROOT when provided", async () => {
    const webRoot = await temporaryDirectory();
    await writeFile(path.join(webRoot, "index.html"), "<!doctype html><title>desktop web root marker</title>", "utf8");
    await writeFile(path.join(webRoot, "assets", "marker.js"), "export const marker = true;\n", "utf8");
    const port = await unusedPort();
    const root = path.resolve(import.meta.dirname, "..");
    const server = Bun.spawn([process.execPath, "src/server/index.ts"], {
      cwd: root,
      env: {
        ...process.env,
        STORMPETREL_PORT: String(port),
        STORMPETREL_WEB_ROOT: webRoot,
        STORMPETREL_DATA_PATH: path.join(webRoot, "pilot-model.json"),
        STORMPETREL_RUNTIME_SETTINGS_PATH: path.join(webRoot, "runtime-settings.json"),
        STORMPETREL_RUNTIME_DIR: path.join(webRoot, "runtime")
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe"
    });

    try {
      await waitForServer(port, server.exited);
      const indexResponse = await fetch(`http://127.0.0.1:${port}/`);
      expect(indexResponse.status).toBe(200);
      expect(await indexResponse.text()).toContain("desktop web root marker");

      const assetResponse = await fetch(`http://127.0.0.1:${port}/assets/marker.js`);
      expect(assetResponse.status).toBe(200);
      expect(await assetResponse.text()).toContain("marker");
    } finally {
      server.kill();
      await server.exited;
    }
  }, 10000);
});
