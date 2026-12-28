import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { importClashProfile } from "../src/core/import-clash";
import { loadPilotStore, savePilotStore } from "../src/server/pilot-store";
import { encryptedSecretPrefix, secretKeyPathForStore } from "../src/server/secrets";

const temporaryDirectories: string[] = [];

async function createTempDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stormpetrel-secrets-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("encrypted node credentials at rest", () => {
  test("encrypts every sensitive node field before disk write and decrypts the round trip in memory", async () => {
    const directory = await createTempDirectory();
    const storePath = path.join(directory, "pilot-model.json");
    const imported = importClashProfile(`
mixed-port: 7897
secret: fixture-controller-secret
proxies:
  - name: 密钥机器
    type: hysteria2
    server: secret.example.test
    port: 443
    password: fixture-password
    uuid: fixture-uuid
    psk: fixture-psk
    token: fixture-token
    private-key: fixture-private-key
    extra:
      secret: fixture-nested-secret
`);
    const store = {
      version: 1 as const,
      importedAt: "2026-12-27T08:30:00.000Z",
      sourcePath: "fixture.yaml",
      config: imported.config,
      unsupported: imported.unsupported,
      statuses: {}
    };

    await savePilotStore(storePath, store);
    const persisted = await readFile(storePath, "utf8");

    for (const secret of [
      "fixture-controller-secret",
      "fixture-password",
      "fixture-uuid",
      "fixture-psk",
      "fixture-token",
      "fixture-private-key",
      "fixture-nested-secret"
    ]) {
      expect(persisted).not.toContain(secret);
    }
    expect(persisted).toContain(encryptedSecretPrefix);
    expect(persisted).toContain("secret.example.test");

    const keyText = await readFile(secretKeyPathForStore(storePath), "utf8");
    expect(keyText).toContain(process.platform === "win32" ? '"dpapi-local-machine"' : '"local-file"');
    expect(keyText).not.toContain("fixture-password");

    const loaded = await loadPilotStore(storePath);
    const node = loaded?.config.nodes[0];
    expect(node?.rawConfig).toMatchObject({
      password: "fixture-password",
      uuid: "fixture-uuid",
      psk: "fixture-psk",
      token: "fixture-token",
      "private-key": "fixture-private-key",
      extra: { secret: "fixture-nested-secret" }
    });
    expect(loaded?.config.baseConfig).toMatchObject({ secret: "fixture-controller-secret" });
  });

  test("fails closed instead of overwriting a malformed protected key file", async () => {
    const directory = await createTempDirectory();
    const storePath = path.join(directory, "pilot-model.json");
    const keyPath = secretKeyPathForStore(storePath);
    await mkdir(directory, { recursive: true });
    await writeFile(keyPath, "not-json", "utf8");

    let message: string | null = null;
    try {
      await savePilotStore(storePath, {
        version: 1,
        importedAt: "2026-12-27T08:30:00.000Z",
        sourcePath: "fixture.yaml",
        config: importClashProfile(`proxies: []
rules: [MATCH,DIRECT]`).config,
        unsupported: [],
        statuses: {}
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain("malformed");
    expect(await readFile(keyPath, "utf8")).toBe("not-json");
  });
});
