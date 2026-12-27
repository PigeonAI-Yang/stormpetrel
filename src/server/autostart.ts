import { createCommandExecutor, requireCommandSuccess, type CommandExecutor } from "./command";

const runKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

export interface AutostartController {
  readonly supported: boolean;
  setEnabled(enabled: boolean): Promise<void>;
}

export class WindowsAutostartController implements AutostartController {
  public readonly supported: boolean;
  private readonly executablePath: string;
  private readonly valueName: string;
  private readonly executor: CommandExecutor;

  public constructor(options: {
    readonly executablePath?: string;
    readonly valueName?: string;
    readonly executor?: CommandExecutor;
    readonly platform?: NodeJS.Platform;
  } = {}) {
    this.executablePath = options.executablePath
      ?? process.env.STORMPETREL_DESKTOP_EXECUTABLE
      ?? "";
    this.valueName = options.valueName ?? "Stormpetrel";
    this.executor = options.executor ?? createCommandExecutor();
    this.supported = (options.platform ?? process.platform) === "win32" && this.executablePath.trim() !== "";
  }

  public async setEnabled(enabled: boolean): Promise<void> {
    if (!this.supported) {
      throw new Error("Windows 开机自启只在 Windows 桌面环境可用");
    }
    if (enabled) {
      const command = `"${this.executablePath}"`;
      requireCommandSuccess(await this.executor("reg.exe", [
        "add", runKey,
        "/v", this.valueName,
        "/t", "REG_SZ",
        "/d", command,
        "/f"
      ]), "写入 Windows 开机自启");
      return;
    }

    const existing = await this.executor("reg.exe", ["query", runKey, "/v", this.valueName]);
    if (existing.error === null && existing.exitCode === 0) {
      requireCommandSuccess(await this.executor("reg.exe", ["delete", runKey, "/v", this.valueName, "/f"]), "移除 Windows 开机自启");
    }
  }
}

export class UnsupportedAutostartController implements AutostartController {
  public readonly supported = false;

  public async setEnabled(): Promise<void> {
    await Promise.resolve();
    throw new Error("Windows 开机自启只在 Windows 桌面环境可用");
  }
}
