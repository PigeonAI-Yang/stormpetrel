import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WindowsAutostartController } from "../src/server/autostart";
import type { CommandExecution } from "../src/server/command";
import { WindowsSystemProxyController } from "../src/server/system-proxy";

const temporaryDirectories: string[] = [];

async function createTempDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stormpetrel-windows-control-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function success(stdout = ""): CommandExecution {
  return { exitCode: 0, stdout, stderr: "", error: null };
}

describe("opt-in Windows autostart controller", () => {
  test("writes and removes only the Stormpetrel HKCU Run value through the injected executor", async () => {
    const calls: string[][] = [];
    const controller = new WindowsAutostartController({
      executablePath: "C:\\Apps\\Stormpetrel\\Stormpetrel.exe",
      platform: "win32",
      executor: async (_command, args) => {
        calls.push([...args]);
        await Promise.resolve();
        return args[0] === "query" ? success("value exists") : success();
      }
    });

    await controller.setEnabled(true);
    await controller.setEnabled(false);

    expect(calls[0]?.slice(0, 2)).toEqual(["add", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run"]);
    expect(calls[0]).toContain("Stormpetrel");
    expect(calls[0]).toContain('"C:\\Apps\\Stormpetrel\\Stormpetrel.exe"');
    expect(calls[1]?.[0]).toBe("query");
    expect(calls[2]?.[0]).toBe("delete");
  });

  test("fails closed off Windows instead of writing autostart state", async () => {
    const controller = new WindowsAutostartController({ platform: "linux" });

    let message: string | null = null;
    try {
      await controller.setEnabled(true);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("只在 Windows");
  });
});

describe("Stormpetrel-owned Windows system proxy cleanup", () => {
  test("backs up, enables, and restores prior proxy state using only mocked registry execution", async () => {
    const directory = await createTempDirectory();
    const ownershipPath = path.join(directory, "system-proxy-owner.json");
    const calls: string[][] = [];
    const queryOutput = "\n    ProxyEnable    REG_DWORD    0x0\n    ProxyServer    REG_SZ    127.0.0.1:7897\n";
    const controller = new WindowsSystemProxyController({
      ownershipPath,
      platform: "win32",
      executor: async (_command, args) => {
        calls.push([...args]);
        await Promise.resolve();
        return args[0] === "query" ? success(queryOutput) : success();
      }
    });

    await controller.enable(17897);
    expect(await controller.isOwned()).toBe(true);
    expect(await readFile(ownershipPath, "utf8")).toContain("127.0.0.1:7897");
    expect(calls.some((args) => args.includes("127.0.0.1:17897"))).toBe(true);
    expect(calls.some((args) => args.includes("ProxyEnable") && args.includes("1"))).toBe(true);

    expect(await controller.disableIfOwned()).toBe(true);
    expect(await controller.isOwned()).toBe(false);
    const restoreServer = calls.find((args) => args[0] === "add" && args.includes("127.0.0.1:7897"));
    expect(restoreServer).toBeDefined();
    const restoreEnable = calls.filter((args) => args[0] === "add" && args.includes("ProxyEnable")).at(-1);
    expect(restoreEnable).toContain("0");
  });
});
