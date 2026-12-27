import { describe, expect, test } from "bun:test";
import { detectClashVerge } from "../src/server/clash-verge";

describe("read-only Clash Verge conflict detection", () => {
  test("detects verge-mihomo and Clash Verge process names without touching controllers or files", async () => {
    const result = await detectClashVerge(async () => {
      await Promise.resolve();
      return [
        { name: "verge-mihomo.exe", commandLine: "C:\\Apps\\Clash Verge\\verge-mihomo.exe -d cfg" },
        { name: "chrome.exe", commandLine: "chrome.exe" }
      ];
    });

    expect(result.running).toBe(true);
    expect(result.processes).toEqual(["verge-mihomo.exe"]);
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
