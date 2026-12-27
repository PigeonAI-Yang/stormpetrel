import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { compilePilotConfig } from "../core/compiler";
import {
  cutoverStatusSchema,
  pilotTunSettingsSchema,
  type CutoverSelfCheck,
  type CutoverStatus,
  type PilotTunSettings,
  type StartCutoverRequest
} from "../shared/pilot";
import { createCommandExecutor, type CommandExecutor } from "./command";
import { createProcessLister, detectClashVerge, type ProcessLister } from "./clash-verge";
import { errorMessage } from "./errors";
import { MihomoClient } from "./mihomo";
import { loadPilotStore } from "./pilot-store";
import { createMixedPortExitIpFetcher } from "./probe";
import { validateConfigYaml, type CoreTestRunner } from "./reload";
import type { PilotRuntimeService } from "./runtime";

export interface ClashVergeCutoverSnapshot {
  readonly running: boolean;
  readonly processes: string[];
  readonly capturedAt: string;
  readonly executablePath: string | null;
}

export interface ClashVergeCutoverAdapter {
  snapshot(): Promise<ClashVergeCutoverSnapshot>;
  stop(snapshot: ClashVergeCutoverSnapshot): Promise<void>;
  restore(snapshot: ClashVergeCutoverSnapshot): Promise<void>;
}

export interface CutoverSelfChecker {
  check(): Promise<CutoverSelfCheck>;
}

type CutoverTimer = ReturnType<typeof setTimeout>;

export interface PilotCutoverDependencies {
  readonly runtimeService: PilotRuntimeService;
  readonly pilotStorePath: string;
  readonly backupRoot?: string;
  readonly clashVergeAdapter?: ClashVergeCutoverAdapter;
  readonly selfChecker?: CutoverSelfChecker;
  readonly testRunner?: CoreTestRunner;
  readonly now?: () => Date;
  readonly setTimer?: (callback: () => void, milliseconds: number) => CutoverTimer;
  readonly clearTimer?: (timer: CutoverTimer) => void;
}

function nowIso(now: () => Date): string {
  return now().toISOString();
}

function initialStatus(now: () => Date): CutoverStatus {
  return cutoverStatusSchema.parse({
    phase: "idle",
    running: false,
    startedAt: null,
    updatedAt: nowIso(now),
    confirmationDeadlineAt: null,
    backupDir: null,
    timeoutSec: 30,
    autoConfirm: false,
    failureReason: null,
    selfCheck: null,
    audit: []
  });
}

function deadlineIso(now: () => Date, timeoutSec: number): string {
  return new Date(now().getTime() + timeoutSec * 1000).toISOString();
}

async function firstExistingPath(paths: string[]): Promise<string | null> {
  for (const candidate of paths) {
    if (candidate === "") {
      continue;
    }
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next install location.
    }
  }
  return null;
}

export function createClashVergeCutoverAdapter(options: {
  readonly lister?: ProcessLister;
  readonly executor?: CommandExecutor;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => Date;
} = {}): ClashVergeCutoverAdapter {
  const lister = options.lister ?? createProcessLister();
  const executor = options.executor ?? createCommandExecutor();
  const platform = options.platform ?? process.platform;
  const now = options.now ?? (() => new Date());

  async function executablePath(): Promise<string | null> {
    if (platform !== "win32") {
      return null;
    }
    const roots = [
      process.env.LOCALAPPDATA === undefined ? "" : path.join(process.env.LOCALAPPDATA, "Programs", "Clash Verge", "Clash Verge.exe"),
      process.env.ProgramFiles === undefined ? "" : path.join(process.env.ProgramFiles, "Clash Verge", "Clash Verge.exe"),
      process.env["ProgramFiles(x86)"] === undefined ? "" : path.join(process.env["ProgramFiles(x86)"], "Clash Verge", "Clash Verge.exe")
    ];
    return firstExistingPath(roots);
  }

  async function stillRunning(): Promise<boolean> {
    return (await detectClashVerge(lister)).running;
  }

  return {
    async snapshot() {
      const detection = await detectClashVerge(lister);
      return {
        running: detection.running,
        processes: detection.processes,
        capturedAt: now().toISOString(),
        executablePath: await executablePath()
      };
    },
    async stop(snapshot) {
      if (!snapshot.running) {
        return;
      }
      if (platform !== "win32") {
        throw new Error("当前平台不能安全停止 Clash Verge，请手动停止后重试");
      }
      for (const processName of [...new Set(snapshot.processes)].slice(0, 16)) {
        const result = await executor("taskkill.exe", ["/IM", processName, "/T"]);
        if (result.error !== null) {
          throw new Error(`停止 ${processName} 失败：${result.error}`);
        }
      }
      const deadline = now().getTime() + 8000;
      while (now().getTime() < deadline) {
        if (!(await stillRunning())) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      if (await stillRunning()) {
        throw new Error("Clash Verge 没有在限定时间内退出，已取消切换");
      }
    },
    async restore(snapshot) {
      if (!snapshot.running) {
        return;
      }
      if (platform !== "win32" || snapshot.executablePath === null) {
        throw new Error("无法自动恢复 Clash Verge：未找到可执行文件，请手动启动");
      }
      if (await stillRunning()) {
        return;
      }
      const child = spawn(snapshot.executablePath, [], {
        detached: true,
        shell: false,
        stdio: "ignore"
      });
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("spawn", () => resolve());
      });
      child.unref();
    }
  };
}

export function createManagedCutoverSelfChecker(runtimeService: PilotRuntimeService): CutoverSelfChecker {
  return {
    async check() {
      const supervisor = runtimeService.kernelSupervisor.status();
      const kernelHealthy = supervisor.running && supervisor.health !== "degraded" && !supervisor.rollbackActive;
      let controllerReachable = false;
      let exitIpProbe = false;
      const details: string[] = [];
      try {
        const target = await runtimeService.managedTarget();
        if (target !== null) {
          const client = new MihomoClient(target, {});
          await client.version();
          controllerReachable = true;
          try {
            const proxyEntries = await client.proxies();
            const groupTypes = new Set(["Selector", "URLTest", "Fallback", "LoadBalance", "Relay"]);
            const probeTarget = proxyEntries.find((proxy) => !groupTypes.has(proxy.type))?.name ?? "DIRECT";
            exitIpProbe = (await createMixedPortExitIpFetcher(client)(probeTarget)) !== null;
          } catch (error) {
            details.push(`出口探测失败：${errorMessage(error)}`);
          }
        }
      } catch (error) {
        details.push(`控制器探测失败：${errorMessage(error)}`);
      }
      if (!kernelHealthy) {
        details.push("托管内核未处于健康运行状态");
      }
      return {
        kernelHealthy,
        controllerReachable,
        exitIpProbe,
        detail: details.length === 0 ? null : details.join("；")
      };
    }
  };
}

export class PilotCutoverService {
  private readonly runtimeService: PilotRuntimeService;
  private readonly pilotStorePath: string;
  private readonly backupRoot: string;
  private readonly adapter: ClashVergeCutoverAdapter;
  private readonly selfChecker: CutoverSelfChecker;
  private readonly testRunner: CoreTestRunner | undefined;
  private readonly now: () => Date;
  private readonly setTimer: (callback: () => void, milliseconds: number) => CutoverTimer;
  private readonly clearTimer: (timer: CutoverTimer) => void;
  private status: CutoverStatus;
  private timer: CutoverTimer | null = null;
  private rollbackContext: {
    readonly originalYaml: string;
    readonly snapshot: ClashVergeCutoverSnapshot;
    readonly settingsTun: PilotTunSettings;
  } | null = null;
  private rollbackRunning: Promise<void> | null = null;

  public constructor(dependencies: PilotCutoverDependencies) {
    this.runtimeService = dependencies.runtimeService;
    this.pilotStorePath = dependencies.pilotStorePath;
    this.backupRoot = dependencies.backupRoot ?? path.join(path.dirname(dependencies.pilotStorePath), "cutover-backups");
    this.adapter = dependencies.clashVergeAdapter ?? createClashVergeCutoverAdapter();
    this.selfChecker = dependencies.selfChecker ?? createManagedCutoverSelfChecker(dependencies.runtimeService);
    this.testRunner = dependencies.testRunner;
    this.now = dependencies.now ?? (() => new Date());
    this.setTimer = dependencies.setTimer ?? ((callback, milliseconds) => setTimeout(callback, milliseconds));
    this.clearTimer = dependencies.clearTimer ?? ((timer) => clearTimeout(timer));
    this.status = initialStatus(this.now);
  }

  public getStatus(): CutoverStatus {
    return cutoverStatusSchema.parse(structuredClone(this.status));
  }

  private setPhase(phase: CutoverStatus["phase"]): void {
    this.status = { ...this.status, phase, updatedAt: nowIso(this.now) };
  }

  private audit(step: string, message: string): void {
    this.status = {
      ...this.status,
      updatedAt: nowIso(this.now),
      audit: [...this.status.audit, { at: nowIso(this.now), step, message }].slice(-200)
    };
  }

  private clearConfirmationTimer(): void {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
  }

  public async start(input: StartCutoverRequest): Promise<CutoverStatus> {
    if (this.status.running || this.status.phase === "awaiting-confirmation") {
      throw new Error("已有 TUN 接管切换正在进行，请先确认、回滚或等待超时");
    }
    this.clearConfirmationTimer();
    this.rollbackContext = null;
    this.rollbackRunning = null;
    const startedAt = nowIso(this.now);
    this.status = cutoverStatusSchema.parse({
      ...initialStatus(this.now),
      phase: "preflight",
      running: true,
      startedAt,
      timeoutSec: input.timeoutSec,
      autoConfirm: input.autoConfirm,
      audit: [{ at: startedAt, step: "预检", message: "开始 TUN 接管安全切换预检" }]
    });

    try {
      const settings = await this.runtimeService.getSettings();
      if (!settings.managedMode) {
        throw new Error("请先开启托管内核模式，再执行 TUN 接管切换");
      }
      if (settings.tun.enabled) {
        throw new Error("TUN 接管已经处于开启状态，无需重复切换");
      }
      const store = await loadPilotStore(this.pilotStorePath);
      if (store === null) {
        throw new Error("还没有导入机器，无法编译 TUN 接管配置");
      }
      const originalYaml = compilePilotConfig(store.config, { tun: settings.tun }).yaml;
      const candidateTun = pilotTunSettingsSchema.parse({ ...settings.tun, enabled: true });
      const candidateYaml = compilePilotConfig(store.config, { tun: candidateTun }).yaml;
      const validation = await validateConfigYaml(candidateYaml, {
        ...(this.testRunner === undefined ? {} : { testRunner: this.testRunner })
      });
      if (!validation.valid) {
        const detail = validation.diagnostics[0]?.message ?? "候选 TUN 配置未通过 mihomo -t 预检";
        throw new Error(`候选 TUN 配置预检失败：${detail}`);
      }
      this.audit("预检", "候选 TUN 配置已通过 mihomo -t 预检；尚未停止 Clash Verge");

      this.setPhase("backing-up");
      const snapshot = await this.adapter.snapshot();
      const backupDir = path.join(this.backupRoot, `cutover-${startedAt.replaceAll(/[:.]/g, "-")}-${randomUUID()}`);
      await mkdir(backupDir, { recursive: true });
      await Promise.all([
        writeFile(path.join(backupDir, "runtime-settings.json"), `${JSON.stringify(settings, null, 2)}\n`, "utf8"),
        writeFile(path.join(backupDir, "pilot-config.json"), `${JSON.stringify(store.config, null, 2)}\n`, "utf8"),
        writeFile(path.join(backupDir, "before.yaml"), originalYaml, "utf8"),
        writeFile(path.join(backupDir, "candidate-tun.yaml"), candidateYaml, "utf8"),
        writeFile(path.join(backupDir, "clash-verge.json"), `${JSON.stringify(snapshot, null, 2)}\n`, "utf8")
      ]);
      this.status = { ...this.status, backupDir };
      this.rollbackContext = { originalYaml, snapshot, settingsTun: settings.tun };
      this.audit("备份", `已备份 Stormpetrel 配置和 Clash Verge 状态到 ${backupDir}`);

      this.setPhase("stopping-clash-verge");
      await this.adapter.stop(snapshot);
      this.audit("停止 Clash Verge", snapshot.running ? "Clash Verge 已停止" : "未检测到运行中的 Clash Verge，继续切换");

      this.setPhase("applying-tun");
      const applied = await this.runtimeService.applyManagedConfig(candidateYaml);
      if (!applied.applied) {
        throw new Error(applied.diagnostics[0]?.message ?? "候选 TUN 配置未能应用到托管内核");
      }
      this.audit("启用 TUN", "候选 TUN 配置已应用到托管内核");

      this.setPhase("self-checking");
      const selfCheck = await this.selfChecker.check();
      this.status = { ...this.status, selfCheck };
      if (!selfCheck.kernelHealthy || !selfCheck.controllerReachable || !selfCheck.exitIpProbe) {
        throw new Error(selfCheck.detail ?? "限时自检未通过：内核、控制器或出口探测异常");
      }
      this.audit("限时自检", "自检通过：托管内核、控制器和出口探测均正常");

      if (input.autoConfirm) {
        await this.commitInternal();
      } else {
        this.setPhase("awaiting-confirmation");
        this.status = {
          ...this.status,
          confirmationDeadlineAt: deadlineIso(this.now, input.timeoutSec)
        };
        this.audit("等待确认", `请在 ${input.timeoutSec} 秒内确认保留 TUN 接管；超时将自动还原`);
        this.timer = this.setTimer(() => {
          void this.rollbackBecauseTimeout();
        }, input.timeoutSec * 1000);
      }
    } catch (error) {
      const reason = errorMessage(error);
      this.audit("失败", reason);
      await this.rollbackInternal(reason);
    }
    return this.getStatus();
  }

  private async commitInternal(): Promise<void> {
    this.clearConfirmationTimer();
    this.setPhase("committing");
    const settings = await this.runtimeService.getSettings();
    await this.runtimeService.updateSettings({
      tun: pilotTunSettingsSchema.parse({ ...settings.tun, enabled: true })
    });
    this.status = {
      ...this.status,
      phase: "committed",
      running: false,
      confirmationDeadlineAt: null,
      updatedAt: nowIso(this.now)
    };
    this.audit("提交", "TUN 接管已确认并写入运行设置");
  }

  public async confirm(): Promise<CutoverStatus> {
    if (this.status.phase !== "awaiting-confirmation") {
      throw new Error("当前没有等待确认的 TUN 接管切换");
    }
    if (this.status.confirmationDeadlineAt !== null && this.now().toISOString() > this.status.confirmationDeadlineAt) {
      await this.rollbackInternal("确认时限已过期，已自动还原");
      return this.getStatus();
    }
    try {
      await this.commitInternal();
    } catch (error) {
      await this.rollbackInternal(`确认提交失败：${errorMessage(error)}`);
    }
    return this.getStatus();
  }

  private async rollbackBecauseTimeout(): Promise<void> {
    if (this.status.phase === "awaiting-confirmation") {
      await this.rollbackInternal("确认时限已到，系统已自动还原 TUN 接管");
    }
  }

  private async rollbackInternal(reason: string): Promise<void> {
    if (this.rollbackRunning !== null) {
      return this.rollbackRunning;
    }
    this.rollbackRunning = (async () => {
      const wasCommitted = this.status.phase === "committed" || this.status.phase === "committing";
      this.clearConfirmationTimer();
      this.setPhase("rolling-back");
      const context = this.rollbackContext;
      const errors: string[] = [];
      if (context !== null) {
        try {
          const committed = wasCommitted;
          if (committed) {
            await this.runtimeService.updateSettings({ tun: { ...context.settingsTun, enabled: false } });
          } else {
            const applied = await this.runtimeService.applyManagedConfig(context.originalYaml);
            if (!applied.applied) {
              errors.push(applied.diagnostics[0]?.message ?? "还原配置未能应用");
            }
          }
        } catch (error) {
          errors.push(`还原 Stormpetrel 配置失败：${errorMessage(error)}`);
        }
        try {
          await this.adapter.restore(context.snapshot);
          this.audit("恢复 Clash Verge", context.snapshot.running ? "Clash Verge 已恢复" : "切换前 Clash Verge 未运行，无需恢复");
        } catch (error) {
          errors.push(errorMessage(error));
        }
      }
      const failure = [reason, ...errors].filter((entry) => entry !== "").join("；");
      this.status = {
        ...this.status,
        phase: errors.length === 0 ? "rolled-back" : "failed",
        running: false,
        confirmationDeadlineAt: null,
        failureReason: failure,
        updatedAt: nowIso(this.now)
      };
      this.audit("回滚", errors.length === 0 ? "已自动还原到切换前状态" : `回滚完成但存在残留风险：${errors.join("；")}`);
    })();
    return this.rollbackRunning;
  }

  public async rollback(): Promise<CutoverStatus> {
    if (this.status.phase === "idle") {
      throw new Error("当前没有可回滚的 TUN 接管切换");
    }
    if (this.status.phase === "rolled-back" || this.status.phase === "failed") {
      return this.getStatus();
    }
    await this.rollbackInternal("用户手动触发一键回滚");
    return this.getStatus();
  }
}
