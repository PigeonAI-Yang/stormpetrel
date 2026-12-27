import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  applyConfigYaml,
  defaultPilotConfigPath,
  validateConfigYaml,
  type CoreTestRunner
} from "../src/server/reload";

const temporaryDirectories: string[] = [];

async function createTempDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stormpetrel-reload-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await readFile(filePath);
    return true;
  } catch {
    return false;
  }
}

function successfulRunner(): CoreTestRunner {
  return async () => {
    await Promise.resolve();
    return { exitCode: 0, stdout: "configuration test successful", stderr: "", error: null };
  };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("mihomo config validation", () => {
  test("writes yaml to a temporary file and reports a successful mihomo test", async () => {
    const directory = await createTempDirectory();
    let observedContent = "";
    let observedPath = "";
    const runner: CoreTestRunner = async (configPath) => {
      observedPath = configPath;
      observedContent = await readFile(configPath, "utf8");
      return { exitCode: 0, stdout: "ok", stderr: "", error: null };
    };

    const result = await validateConfigYaml("mixed-port: 7897\n", { testRunner: runner, tempDirectory: directory });

    expect(result).toMatchObject({ valid: true, exitCode: 0, stdout: "ok", diagnostics: [] });
    expect(observedContent).toBe("mixed-port: 7897\n");
    expect(observedPath).toContain(directory);
    expect(path.dirname(observedPath)).toBe(directory);
    expect(await fileExists(observedPath)).toBe(false);
  });

  test("fails closed with command output when mihomo rejects the config", async () => {
    const directory = await createTempDirectory();
    const runner: CoreTestRunner = async () => {
      await Promise.resolve();
      return { exitCode: 1, stdout: "", stderr: "yaml line 4: bad proxy", error: null };
    };

    const result = await validateConfigYaml("bad: config\n", { testRunner: runner, tempDirectory: directory });

    expect(result.valid).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("yaml line 4: bad proxy");
    expect(result.diagnostics[0]?.message).toContain("bad proxy");
  });

  test("fails closed when the injected validator itself throws", async () => {
    const directory = await createTempDirectory();
    const runner: CoreTestRunner = async () => {
      await Promise.resolve();
      throw new Error("validator crashed");
    };

    const result = await validateConfigYaml("mixed-port: 7897\n", { testRunner: runner, tempDirectory: directory });

    expect(result.valid).toBe(false);
    expect(result.diagnostics[0]?.message).toContain("validator crashed");
  });
});

describe("test-mode default config path guard", () => {
  test("refuses the implicit real user mihomo config path in test and explicit-path modes", () => {
    for (const environment of [
      { NODE_ENV: "test" },
      { BUN_ENV: "test" },
      { STORMPETREL_REQUIRE_EXPLICIT_PATHS: "1" }
    ]) {
      expect(() => defaultPilotConfigPath(environment)).toThrow("requires an explicit pilot config path");
    }
  });

  test("accepts an explicit environment config path even in test mode", () => {
    expect(defaultPilotConfigPath({
      NODE_ENV: "test",
      STORMPETREL_PILOT_CONFIG: "J:\\temp\\stormpetrel-test-config.yaml"
    })).toBe("J:\\temp\\stormpetrel-test-config.yaml");
  });
});

describe("atomic apply, hot reload, and rollback", () => {
  test("backs up the previous config, atomically writes the new config, and hot-reloads it", async () => {
    const directory = await createTempDirectory();
    const targetPath = path.join(directory, "config.yaml");
    await writeFile(targetPath, "old-config\n", "utf8");
    const reloads: string[] = [];

    const result = await applyConfigYaml("new-config\n", targetPath, {
      testRunner: successfulRunner(),
      reloader: async (configPath) => {
        await Promise.resolve();
        reloads.push(configPath);
      }
    });

    expect(result).toMatchObject({
      applied: true,
      valid: true,
      reloaded: true,
      rolledBack: false,
      targetPath: path.resolve(targetPath),
      backupPath: `${path.resolve(targetPath)}.bak`
    });
    expect(await readFile(targetPath, "utf8")).toBe("new-config\n");
    expect(await readFile(`${targetPath}.bak`, "utf8")).toBe("old-config\n");
    expect(reloads).toEqual([path.resolve(targetPath)]);
  });

  test("does not touch the target or backup when validation fails", async () => {
    const directory = await createTempDirectory();
    const targetPath = path.join(directory, "config.yaml");
    await writeFile(targetPath, "old-config\n", "utf8");
    let reloadAttempts = 0;
    const runner: CoreTestRunner = async () => {
      await Promise.resolve();
      return { exitCode: 2, stdout: "", stderr: "invalid config", error: null };
    };

    const result = await applyConfigYaml("new-config\n", targetPath, {
      testRunner: runner,
      reloader: async () => {
        reloadAttempts += 1;
        await Promise.resolve();
      }
    });

    expect(result).toMatchObject({ applied: false, valid: false, reloaded: false, rolledBack: false });
    expect(await readFile(targetPath, "utf8")).toBe("old-config\n");
    expect(await fileExists(`${targetPath}.bak`)).toBe(false);
    expect(reloadAttempts).toBe(0);
  });

  test("restores and reloads the .bak backup when the new config hot reload fails", async () => {
    const directory = await createTempDirectory();
    const targetPath = path.join(directory, "config.yaml");
    await writeFile(targetPath, "old-config\n", "utf8");
    const reloads: string[] = [];
    let attempts = 0;

    const result = await applyConfigYaml("new-config\n", targetPath, {
      testRunner: successfulRunner(),
      reloader: async (configPath) => {
        attempts += 1;
        reloads.push(configPath);
        await Promise.resolve();
        if (attempts === 1) {
          throw new Error("controller rejected new config");
        }
      }
    });

    expect(result).toMatchObject({ applied: false, valid: true, reloaded: false, rolledBack: true });
    expect(await readFile(targetPath, "utf8")).toBe("old-config\n");
    expect(await readFile(`${targetPath}.bak`, "utf8")).toBe("old-config\n");
    expect(reloads).toEqual([path.resolve(targetPath), path.resolve(targetPath)]);
    expect(result.diagnostics.map((entry) => entry.stage)).toEqual(["reload", "rollback", "rollback"]);
    expect(result.diagnostics[0]?.message).toContain("controller rejected new config");
  });

  test("removes a newly created target when the first-ever reload fails and no backup exists", async () => {
    const directory = await createTempDirectory();
    const targetPath = path.join(directory, "config.yaml");

    const result = await applyConfigYaml("new-config\n", targetPath, {
      testRunner: successfulRunner(),
      reloader: async () => {
        await Promise.resolve();
        throw new Error("reload unavailable");
      }
    });

    expect(result).toMatchObject({ applied: false, valid: true, reloaded: false, rolledBack: true, backupPath: null });
    expect(await fileExists(targetPath)).toBe(false);
    expect(result.diagnostics.map((entry) => entry.stage)).toEqual(["reload", "rollback"]);
  });

});
