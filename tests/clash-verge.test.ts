import { describe, expect, test } from "bun:test";
import { createProcessLister, detectClashVerge } from "../src/server/clash-verge";

describe("read-only Clash Verge conflict detection", () => {
  test("detects verge-mihomo, Clash Verge, and its Windows service process names without touching controllers or files", async () => {
    const result = await detectClashVerge(async () => {
      await Promise.resolve();
      return [
        { name: "verge-mihomo.exe", commandLine: "C:\\Apps\\Clash Verge\\verge-mihomo.exe -d cfg" },
        { name: "clash-verge-service.exe", commandLine: "C:\\Apps\\Clash Verge\\clash-verge-service.exe" },
        { name: "chrome.exe", commandLine: "chrome.exe" }
      ];
    });

    expect(result.running).toBe(true);
    expect(result.processes).toEqual(["verge-mihomo.exe", "clash-verge-service.exe"]);
    expect(result.notice).toContain("检测到 Clash Verge 正在运行");
  });

  test("detects Clash Verge executable paths and deduplicates process names", async () => {
    const result = await detectClashVerge(async () => {
      await Promise.resolve();
      return [
        { name: "clash-verge.exe", commandLine: "clash-verge.exe" },
        { name: "clash-verge.exe", commandLine: "clash-verge.exe" }
      ];
    });

    expect(result.running).toBe(true);
    expect(result.processes).toEqual(["clash-verge.exe"]);
  });

  test("queries the Clash Verge Windows service state without changing it", async () => {
    const commands: string[] = [];
    const lister = createProcessLister(async (command, args) => {
      await Promise.resolve();
      commands.push([command, ...args].join(" "));
      if (command === "tasklist.exe") {
        return { exitCode: 0, stdout: "", stderr: "", error: null };
      }
      return {
        exitCode: 0,
        stdout: `SERVICE_NAME: clash_verge_service
        STATE              : 4  RUNNING
`,
        stderr: "",
        error: null
      };
    }, "win32");

    const result = await detectClashVerge(lister);

    expect(result.running).toBe(true);
    expect(result.processes).toEqual(["clash-verge-service.exe"]);
    expect(commands).toEqual([
      "tasklist.exe /FO CSV /NH",
      "sc.exe query clash_verge_service"
    ]);
  });

  test("returns a quiet negative result when only unrelated processes are running", async () => {
    const result = await detectClashVerge(async () => {
      await Promise.resolve();
      return [
        { name: "mihomo.exe", commandLine: "mihomo.exe -d stormpetrel" },
        { name: "stormpetrel-server.exe", commandLine: "stormpetrel-server.exe" }
      ];
    });

    expect(result).toMatchObject({ running: false, processes: [], notice: null });
  });
});
