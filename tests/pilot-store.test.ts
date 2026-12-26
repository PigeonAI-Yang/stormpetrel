import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { importClashProfile } from "../src/core/import-clash";
import { loadPilotStore, savePilotStore } from "../src/server/pilot-store";

const temporaryDirectories: string[] = [];

async function createTempDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mihomo-pilot-store-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function fixtureStore() {
  const imported = importClashProfile(`
mixed-port: 7897
proxies:
  - name: 存储测试机器
    type: ss
    server: store.example.test
    port: 443
    password: fixture-store-password
`);
  return {
    version: 1 as const,
    importedAt: "2026-12-27T04:30:00.000Z",
    sourcePath: "fixture.yaml",
    config: imported.config,
    unsupported: imported.unsupported,
    statuses: {}
  };
}

async function loadError(filePath: string): Promise<string> {
  try {
    await loadPilotStore(filePath);
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : "unknown";
  }
}

describe("pilot model persistence", () => {
  test("returns null when the app-data model file does not exist yet", async () => {
    const directory = await createTempDirectory();

    expect(await loadPilotStore(path.join(directory, "missing", "pilot-model.json"))).toBeNull();
  });

  test("schema-validates, persists, reloads, and atomically replaces the local model", async () => {
    const directory = await createTempDirectory();
    const filePath = path.join(directory, "nested", "pilot-model.json");
    const store = fixtureStore();

    const saved = await savePilotStore(filePath, store);
    expect(saved.config.nodes[0]?.rawConfig).toMatchObject({ password: "fixture-store-password" });
    expect(JSON.parse(await readFile(filePath, "utf8"))).toMatchObject({ version: 1, importedAt: store.importedAt });

    const nodeId = saved.config.nodes[0]?.id;
    expect(nodeId).toBeDefined();
    if (nodeId === undefined) {
      throw new Error("fixture must contain a node");
    }
    await savePilotStore(filePath, {
      ...saved,
      importedAt: "2026-12-27T04:31:00.000Z",
      statuses: {
        [nodeId]: {
          name: "存储测试机器",
          alive: true,
          delayMs: 51,
          exitIp: null,
          exitCountry: null,
          checkedAt: "2026-12-27T04:31:00.000Z",
          error: null
        }
      }
    });

    const loaded = await loadPilotStore(filePath);
    expect(loaded?.importedAt).toBe("2026-12-27T04:31:00.000Z");
    expect(loaded?.statuses[nodeId]).toMatchObject({ alive: true, delayMs: 51, exitIp: null });
    expect((await readdir(path.dirname(filePath))).filter((entry) => entry.includes(".tmp"))).toEqual([]);
  });

  test("rejects malformed JSON instead of treating it as an empty model", async () => {
    const directory = await createTempDirectory();
    const filePath = path.join(directory, "pilot-model.json");
    await writeFile(filePath, "not json\n", "utf8");

    expect(await loadError(filePath)).toContain("not valid JSON");
  });

  test("rejects schema-invalid persisted data instead of silently using it", async () => {
    const directory = await createTempDirectory();
    const filePath = path.join(directory, "pilot-model.json");
    await writeFile(filePath, JSON.stringify({ version: 2, config: {} }), "utf8");

    expect(await loadError(filePath)).toContain("does not match the pilot schema");
  });

  test("refuses to write a model that does not satisfy the shared schema", async () => {
    const directory = await createTempDirectory();
    const filePath = path.join(directory, "pilot-model.json");
    const invalid = { ...fixtureStore(), version: 2 } as never;

    let message = "";
    try {
      await savePilotStore(filePath, invalid);
    } catch (error) {
      message = error instanceof Error ? error.message : "unknown";
    }
    expect(message).not.toBe("");
    expect(await loadPilotStore(filePath)).toBeNull();
  });
});
