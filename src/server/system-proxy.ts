import { readFile, rm } from "node:fs/promises";
import { writeTextFileAtomic } from "./atomic-file";
import { createCommandExecutor, requireCommandSuccess, type CommandExecutor } from "./command";

const internetSettingsKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";

export interface SystemProxyController {
  readonly supported: boolean;
  isOwned(): Promise<boolean>;
  enable(port: number): Promise<void>;
  disableIfOwned(): Promise<boolean>;
}

interface ProxyOwnership {
  readonly version: 1;
  readonly previousEnable: boolean;
  readonly previousServer: string | null;
}

function parseDword(output: string, valueName: string): boolean {
  const pattern = new RegExp(`${valueName}\\s+REG_DWORD\\s+0x([0-9a-f]+)`, "i");
  const match = pattern.exec(output);
  return match !== null && Number.parseInt(match[1] ?? "0", 16) !== 0;
}

function parseStringValue(output: string, valueName: string): string | null {
  const pattern = new RegExp(`${valueName}\\s+REG_SZ\\s+([^\r\n]+)`, "i");
  const match = pattern.exec(output);
  const value = match?.[1]?.trim();
  return value === undefined || value === "" ? null : value;
}

export class WindowsSystemProxyController implements SystemProxyController {
  public readonly supported: boolean;
  private readonly ownershipPath: string;
  private readonly executor: CommandExecutor;

  public constructor(options: {
    readonly ownershipPath: string;
    readonly executor?: CommandExecutor;
    readonly platform?: NodeJS.Platform;
  }) {
    this.ownershipPath = options.ownershipPath;
    this.executor = options.executor ?? createCommandExecutor();
    this.supported = (options.platform ?? process.platform) === "win32";
  }

  public async isOwned(): Promise<boolean> {
    try {
      JSON.parse(await readFile(this.ownershipPath, "utf8")) as ProxyOwnership;
      return true;
    } catch {
      return false;
    }
  }

  private async queryCurrent(): Promise<{ enable: boolean; server: string | null }> {
    const result = await this.executor("reg.exe", ["query", internetSettingsKey]);
    if (result.error !== null || result.exitCode !== 0) {
      return { enable: false, server: null };
    }
    return {
      enable: parseDword(result.stdout, "ProxyEnable"),
      server: parseStringValue(result.stdout, "ProxyServer")
    };
  }

  public async enable(port: number): Promise<void> {
    if (!this.supported) {
      throw new Error("Windows 系统代理只在 Windows 桌面环境可用");
    }
    const current = await this.queryCurrent();
    const ownership: ProxyOwnership = {
      version: 1,
      previousEnable: current.enable,
      previousServer: current.server
    };
    await writeTextFileAtomic(this.ownershipPath, `${JSON.stringify(ownership, null, 2)}\n`);
    try {
      requireCommandSuccess(await this.executor("reg.exe", [
        "add", internetSettingsKey,
        "/v", "ProxyServer",
        "/t", "REG_SZ",
        "/d", `127.0.0.1:${port}`,
        "/f"
      ]), "写入 Windows 系统代理地址");
      requireCommandSuccess(await this.executor("reg.exe", [
        "add", internetSettingsKey,
        "/v", "ProxyEnable",
        "/t", "REG_DWORD",
        "/d", "1",
        "/f"
      ]), "启用 Windows 系统代理");
    } catch (error) {
      await rm(this.ownershipPath, { force: true });
      throw error;
    }
  }

  public async disableIfOwned(): Promise<boolean> {
    let ownership: ProxyOwnership;
    try {
      ownership = JSON.parse(await readFile(this.ownershipPath, "utf8")) as ProxyOwnership;
    } catch {
      return false;
    }
    if (ownership.previousServer === null) {
      await this.executor("reg.exe", ["delete", internetSettingsKey, "/v", "ProxyServer", "/f"]);
    } else {
      await this.executor("reg.exe", [
        "add", internetSettingsKey,
        "/v", "ProxyServer",
        "/t", "REG_SZ",
        "/d", ownership.previousServer,
        "/f"
      ]);
    }
    await this.executor("reg.exe", [
      "add", internetSettingsKey,
      "/v", "ProxyEnable",
      "/t", "REG_DWORD",
      "/d", ownership.previousEnable ? "1" : "0",
      "/f"
    ]);
    await rm(this.ownershipPath, { force: true });
    return true;
  }
}

export class UnsupportedSystemProxyController implements SystemProxyController {
  public readonly supported = false;

  public async isOwned(): Promise<boolean> {
    await Promise.resolve();
    return false;
  }

  public async enable(): Promise<void> {
    await Promise.resolve();
    throw new Error("Windows 系统代理只在 Windows 桌面环境可用");
  }

  public async disableIfOwned(): Promise<boolean> {
    await Promise.resolve();
    return false;
  }
}
