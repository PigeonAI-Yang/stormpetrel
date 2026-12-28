import path from "node:path";
import { compilePilotConfig } from "../core/compiler";
import { ensureMihomoCoreExecutable } from "../mihomo/core-installer";
import {
  defaultManagedCorePath,
  managedCorePathIsExternallyProvided,
  MihomoKernelSupervisor
} from "../mihomo/supervisor";
import {
  clashVergeConflictMessage,
  pilotRuntimeResponseSchema,
  pilotRuntimeSettingsResponseSchema,
  type PilotRuntimeResponse,
  type PilotRuntimeSettings,
  type PilotRuntimeSettingsResponse,
  type RollbackExecution,
  type UpdatePilotRuntimeSettingsRequest,
  type LayerServiceMode
} from "../shared/pilot";
import { WindowsAutostartController, type AutostartController } from "./autostart";
import { detectClashVerge, type ProcessLister } from "./clash-verge";
import { parseControllerTarget, type ControllerTarget } from "./target";
import { loadPilotStore } from "./pilot-store";
import {
  defaultRuntimeSettings,
  defaultRuntimeSettingsPath,
  loadRuntimeSettings,
  saveRuntimeSettings
} from "./runtime-settings";
import { WindowsSystemProxyController, type SystemProxyController } from "./system-proxy";

export interface PilotRuntimeServiceOptions {
  readonly settingsPath?: string;
  readonly pilotStorePath?: string;
  readonly supervisor?: MihomoKernelSupervisor;
  readonly autostart?: AutostartController;
  readonly systemProxy?: SystemProxyController;
  readonly clashVergeDetector?: () => ReturnType<typeof detectClashVerge>;
  readonly clashVergeProcessLister?: ProcessLister;
  readonly coreInstaller?: () => Promise<unknown>;
  readonly now?: () => Date;
}

export class PilotRuntimeService {
  private readonly settingsPath: string;
  private readonly pilotStorePath: string | undefined;
  private readonly supervisor: MihomoKernelSupervisor;
  private readonly autostart: AutostartController;
  private readonly systemProxy: SystemProxyController;
  private readonly detector: () => ReturnType<typeof detectClashVerge>;
  private readonly coreInstaller: () => Promise<unknown>;
  private readonly now: () => Date;
  private settingsCache: Promise<PilotRuntimeSettings> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  public constructor(options: PilotRuntimeServiceOptions = {}) {
    this.settingsPath = options.settingsPath ?? defaultRuntimeSettingsPath(options.pilotStorePath);
    this.pilotStorePath = options.pilotStorePath;
    this.supervisor = options.supervisor ?? new MihomoKernelSupervisor();
    this.autostart = options.autostart ?? new WindowsAutostartController();
    this.systemProxy = options.systemProxy ?? new WindowsSystemProxyController({
      ownershipPath: path.join(path.dirname(this.settingsPath), "system-proxy-owner.json")
    });
    this.detector = options.clashVergeDetector ?? (() => detectClashVerge(options.clashVergeProcessLister));
    this.coreInstaller = options.coreInstaller ?? (options.supervisor !== undefined || managedCorePathIsExternallyProvided()
      ? async () => {
        await Promise.resolve();
      }
      : async () => ensureMihomoCoreExecutable(defaultManagedCorePath()));
    this.now = options.now ?? (() => new Date());
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  public get kernelSupervisor(): MihomoKernelSupervisor {
    return this.supervisor;
  }

  public getSettings(): Promise<PilotRuntimeSettings> {
    this.settingsCache ??= loadRuntimeSettings(this.settingsPath).catch((error: unknown) => {
      this.settingsCache = null;
      throw error;
    });
    return this.settingsCache;
  }

  public settingsResponse(): Promise<PilotRuntimeSettingsResponse> {
    return this.getSettings().then((settings) => pilotRuntimeSettingsResponseSchema.parse({
      settings,
      windowsAutostartSupported: this.autostart.supported,
      systemProxySupported: this.systemProxy.supported
    }));
  }

  private async startManagedKernel(): Promise<void> {
    await this.coreInstaller();
    if (this.pilotStorePath !== undefined) {
      const store = await loadPilotStore(this.pilotStorePath);
      if (store !== null) {
        const settings = await this.getSettings();
        await this.supervisor.applyConfig(compilePilotConfig(store.config, { tun: settings.tun }).yaml);
        return;
      }
    }
    await this.supervisor.start();
  }

  public async updateSettings(input: UpdatePilotRuntimeSettingsRequest): Promise<PilotRuntimeSettingsResponse> {
    return this.enqueue(async () => {
      const current = await this.getSettings();
      const next: PilotRuntimeSettings = {
        managedMode: input.managedMode ?? current.managedMode,
        windowsAutostart: input.windowsAutostart ?? current.windowsAutostart,
        systemProxy: input.systemProxy ?? current.systemProxy,
        tun: input.tun ?? current.tun
      };

      if (current.managedMode && !next.managedMode) {
        next.systemProxy = false;
        next.tun = { ...next.tun, enabled: false };
      }
      if (next.systemProxy && !next.managedMode) {
        throw new Error("请先开启托管内核模式，再启用 Windows 系统代理");
      }
      if (next.tun.enabled && !next.managedMode) {
        throw new Error("请先开启托管内核模式，再启用 TUN 接管");
      }
      if ((input.systemProxy === true || input.tun?.enabled === true) && (await this.detector()).running) {
        throw new Error(clashVergeConflictMessage);
      }

      if (next.managedMode !== current.managedMode) {
        if (next.managedMode) {
          await this.startManagedKernel();
        } else {
          await this.systemProxy.disableIfOwned();
          await this.supervisor.stop();
        }
      }

      if (next.systemProxy !== current.systemProxy) {
        if (next.systemProxy) {
          if (!this.supervisor.status().running) {
            throw new Error("请先开启并等待托管内核运行，再启用 Windows 系统代理");
          }
          await this.systemProxy.enable(this.supervisor.mixedPort);
        } else {
          await this.systemProxy.disableIfOwned();
        }
      }

      if (next.windowsAutostart !== current.windowsAutostart && this.autostart.supported) {
        await this.autostart.setEnabled(next.windowsAutostart);
      }

      const tunChanged = JSON.stringify(next.tun) !== JSON.stringify(current.tun);
      if (tunChanged && next.managedMode && this.pilotStorePath !== undefined) {
        const store = await loadPilotStore(this.pilotStorePath);
        if (store !== null) {
          await this.supervisor.applyConfig(compilePilotConfig(store.config, { tun: next.tun }).yaml);
        }
      }

      this.settingsCache = Promise.resolve(await saveRuntimeSettings(this.settingsPath, next));
      return this.settingsResponse();
    });
  }

  public async managedTarget(): Promise<ControllerTarget | null> {
    const settings = await this.getSettings();
    return settings.managedMode ? parseControllerTarget({ baseUrl: this.supervisor.controllerUrl }) : null;
  }

  public async applyManagedConfig(yaml: string) {
    return this.enqueue(async () => this.supervisor.applyConfig(yaml));
  }

  public async rollbackManagedConfig(): Promise<RollbackExecution> {
    return this.enqueue(async () => this.supervisor.rollbackToLastKnownGood());
  }

  public async runtimeResponse(): Promise<PilotRuntimeResponse> {
    const [settings, clashVerge, systemProxyOwned] = await Promise.all([
      this.getSettings(),
      this.detector(),
      this.systemProxy.isOwned()
    ]);
    const supervisor = this.supervisor.status();
    const notices: string[] = [];
    if (clashVerge.notice !== null) {
      notices.push(clashVerge.notice);
    }
    if (supervisor.notice !== null) {
      notices.push(supervisor.notice);
    }
    if (settings.managedMode && !supervisor.running && supervisor.health !== "starting" && supervisor.health !== "backing-off") {
      notices.push("托管内核模式已开启，但内核当前未运行。请查看下方错误信息或重新应用配置。");
    }
    return pilotRuntimeResponseSchema.parse({
      generatedAt: this.now().toISOString(),
      serviceMode: layerServiceModeFromEnv(),
      settings,
      clashVerge,
      supervisor,
      systemProxyOwned,
      notices
    });
  }


  public async restoreStartupBehavior(): Promise<void> {
    const settings = await this.getSettings();
    if (settings.windowsAutostart && this.autostart.supported) {
      await this.autostart.setEnabled(true);
    }
    await this.restoreManagedMode();
  }

  public async restoreManagedMode(): Promise<void> {
    const settings = await this.getSettings();
    if (!settings.managedMode) {
      return;
    }
    await this.startManagedKernel();
    if (settings.systemProxy && this.supervisor.status().running) {
      await this.systemProxy.enable(this.supervisor.mixedPort);
    }
  }

  public async shutdown(): Promise<void> {
    const errors: string[] = [];
    try {
      await this.systemProxy.disableIfOwned();
    } catch (error) {
      errors.push(error instanceof Error ? error.message : "system proxy cleanup failed");
    }
    try {
      await this.supervisor.shutdown();
    } catch (error) {
      errors.push(error instanceof Error ? error.message : "managed kernel shutdown failed");
    }
    if (errors.length > 0) {
      throw new Error(errors.join("; "));
    }
  }
}


export function layerServiceModeFromEnv(environment: NodeJS.ProcessEnv = process.env): LayerServiceMode {
  return environment.STORMPETREL_LAYER_MODE === "managed-sidecar" ? "managed-sidecar" : "attached-service";
}

export function createDefaultRuntimeService(options: PilotRuntimeServiceOptions = {}): PilotRuntimeService {
  return new PilotRuntimeService({
    ...options,
    settingsPath: options.settingsPath ?? defaultRuntimeSettingsPath(options.pilotStorePath)
  });
}

export function defaultSettingsForTests(): PilotRuntimeSettings {
  return defaultRuntimeSettings();
}
