import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse, stringify } from "yaml";
import {
  applyResponseSchema,
  rollbackExecutionSchema,
  supervisorStatusSchema,
  validateResponseSchema,
  type ApplyResponse,
  type PilotDiagnostic,
  type RollbackExecution,
  type SupervisorStatus,
  type ValidateResponse
} from "../shared/pilot";
import { writeTextFileAtomic } from "../server/atomic-file";
import { errorMessage } from "../server/errors";

export type SupervisorSpawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface SupervisorValidationExecution {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error: string | null;
}

export type SupervisorValidator = (candidatePath: string) => Promise<SupervisorValidationExecution>;
export type SupervisorHealthProbe = () => Promise<boolean>;
export type NetworkFingerprintProvider = () => string | Promise<string>;

export interface MihomoSupervisorOptions {
  readonly runtimeDir?: string;
  readonly corePath?: string;
  readonly controllerHost?: string;
  readonly controllerPort?: number;
  readonly mixedPort?: number;
  readonly startupGraceMs?: number;
  readonly validationTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
  readonly maxRestarts?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly stableResetMs?: number;
  readonly spawnProcess?: SupervisorSpawn;
  readonly validator?: SupervisorValidator;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly now?: () => Date;
  readonly recoveryWatchIntervalMs?: number;
  readonly timeJumpThresholdMs?: number;
  readonly healthProbe?: SupervisorHealthProbe;
  readonly networkFingerprintProvider?: NetworkFingerprintProvider;
}

interface ChildExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error: string | null;
}

const defaultSpawn: SupervisorSpawn = (command, args, options) => spawn(command, args, options);

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

export function defaultNetworkFingerprint(): string {
  return Object.entries(os.networkInterfaces())
    .flatMap(([name, addresses]) => (addresses ?? []).map((address) => (
      `${name}/${address.family}/${address.address}/${address.internal ? "internal" : "external"}`
    )))
    .sort()
    .join("|");
}

function createControllerHealthProbe(controllerUrl: string): SupervisorHealthProbe {
  return async () => {
    try {
      const response = await fetch(`${controllerUrl}/version`, {
        signal: AbortSignal.timeout(2000)
      });
      return response.ok || response.status === 401 || response.status === 403;
    } catch {
      return false;
    }
  };
}

export function defaultManagedRuntimeDir(): string {
  if (process.env.STORMPETREL_RUNTIME_DIR !== undefined && process.env.STORMPETREL_RUNTIME_DIR !== "") {
    return process.env.STORMPETREL_RUNTIME_DIR;
  }
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData !== undefined && localAppData !== "") {
    return path.join(localAppData, "Stormpetrel", "runtime");
  }
  return path.join(os.homedir(), ".local", "share", "stormpetrel", "runtime");
}

export function managedCorePathIsExternallyProvided(): boolean {
  return (process.env.STORMPETREL_MIHOMO_CORE_PATH !== undefined && process.env.STORMPETREL_MIHOMO_CORE_PATH !== "")
    || (process.env.MIHOMO_CORE_PATH !== undefined && process.env.MIHOMO_CORE_PATH !== "");
}

export function defaultManagedCorePath(): string {
  if (process.env.STORMPETREL_MIHOMO_CORE_PATH !== undefined && process.env.STORMPETREL_MIHOMO_CORE_PATH !== "") {
    return process.env.STORMPETREL_MIHOMO_CORE_PATH;
  }
  if (process.env.MIHOMO_CORE_PATH !== undefined && process.env.MIHOMO_CORE_PATH !== "") {
    return process.env.MIHOMO_CORE_PATH;
  }
  const executableName = process.platform === "win32" ? "mihomo.exe" : "mihomo";
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData !== undefined && localAppData !== "") {
    return path.join(localAppData, "Stormpetrel", "core", executableName);
  }
  return path.join(os.homedir(), ".local", "share", "stormpetrel", "core", executableName);
}

function diagnostic(stage: PilotDiagnostic["stage"], message: string): PilotDiagnostic {
  return { stage, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveCorePath(corePath: string): string {
  return path.isAbsolute(corePath) || !/[\/]/.test(corePath) ? corePath : path.resolve(corePath);
}

function exitReason(exit: ChildExit): string {
  if (exit.error !== null) {
    return exit.error;
  }
  if (exit.signal !== null) {
    return `signal ${exit.signal}`;
  }
  return `exit code ${exit.code ?? "unknown"}`;
}

function waitForChildExitOrTimeout(child: ChildProcess, timeoutMs: number): Promise<ChildExit | null> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode, error: null });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (exit: ChildExit | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("error", onError);
      resolve(exit);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      finish({ code, signal, error: null });
    };
    const onError = (error: Error): void => {
      finish({ code: null, signal: null, error: errorMessage(error) });
    };
    const timer = setTimeout(() => {
      finish(null);
    }, timeoutMs);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

export function minimalManagedConfigYaml(controllerHost: string, controllerPort: number, mixedPort: number): string {
  return stringify({
    mode: "rule",
    "log-level": "info",
    "allow-lan": false,
    "external-controller": `${controllerHost}:${controllerPort}`,
    "mixed-port": mixedPort,
    rules: ["MATCH,DIRECT"]
  }, { indent: 2, lineWidth: 0 });
}

export function prepareManagedConfigYaml(yaml: string, controllerHost: string, controllerPort: number, mixedPort: number): string {
  try {
    const document = parse(yaml) as unknown;
    if (!isRecord(document)) {
      return yaml;
    }
    const managed = { ...document };
    delete managed.port;
    delete managed["socks-port"];
    delete managed["redir-port"];
    delete managed["tproxy-port"];
    managed["allow-lan"] = false;
    managed["external-controller"] = `${controllerHost}:${controllerPort}`;
    managed["mixed-port"] = mixedPort;
    return stringify(managed, { indent: 2, lineWidth: 0 });
  } catch {
    return yaml;
  }
}

export class MihomoKernelSupervisor {
  private readonly runtimeDir: string;
  private readonly corePath: string;
  private readonly controllerHost: string;
  private readonly controllerPort: number;
  private readonly mixedPortValue: number;
  private readonly startupGraceMs: number;
  private readonly validationTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly maxRestarts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly stableResetMs: number;
  private readonly spawnProcess: SupervisorSpawn;
  private readonly validator: SupervisorValidator | undefined;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly now: () => Date;
  private readonly recoveryWatchIntervalMs: number;
  private readonly timeJumpThresholdMs: number;
  private readonly healthProbe: SupervisorHealthProbe;
  private readonly networkFingerprintProvider: NetworkFingerprintProvider;
  private readonly activeConfigPathValue: string;
  private readonly candidateConfigPath: string;
  private readonly lastKnownGoodPathValue: string;
  private child: ChildProcess | null = null;
  private startingChild: ChildProcess | null = null;
  private readonly expectedExits = new Set<ChildProcess>();
  private stabilityTimer: NodeJS.Timeout | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private healthValue: SupervisorStatus["health"] = "stopped";
  private restartCountValue = 0;
  private consecutiveFailures = 0;
  private recoveryCountValue = 0;
  private lastRecoveryReasonValue: "sleep-wake" | "network-change" | null = null;
  private lastRecoveryAtValue: string | null = null;
  private recoveryWatcher: NodeJS.Timeout | null = null;
  private lastRecoveryCheckMs: number | null = null;
  private networkFingerprintValue: string | null = null;
  private lastExitReasonValue: string | null = null;
  private lastErrorValue: string | null = null;
  private rollbackActiveValue = false;
  private noticeValue: string | null = null;
  private lastKnownGoodUpdatedAtValue: string | null = null;
  private shuttingDown = false;

  public constructor(options: MihomoSupervisorOptions = {}) {
    this.runtimeDir = path.resolve(options.runtimeDir ?? defaultManagedRuntimeDir());
    this.corePath = resolveCorePath(options.corePath ?? defaultManagedCorePath());
    this.controllerHost = options.controllerHost ?? "127.0.0.1";
    this.controllerPort = options.controllerPort ?? 19090;
    this.mixedPortValue = options.mixedPort ?? 17897;
    this.startupGraceMs = options.startupGraceMs ?? 2500;
    this.validationTimeoutMs = options.validationTimeoutMs ?? 10000;
    this.stopTimeoutMs = options.stopTimeoutMs ?? 3000;
    this.maxRestarts = options.maxRestarts ?? 5;
    this.baseBackoffMs = options.baseBackoffMs ?? 500;
    this.maxBackoffMs = options.maxBackoffMs ?? 8000;
    this.stableResetMs = options.stableResetMs ?? 10000;
    this.spawnProcess = options.spawnProcess ?? defaultSpawn;
    this.validator = options.validator;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => new Date());
    this.recoveryWatchIntervalMs = options.recoveryWatchIntervalMs ?? 5000;
    this.timeJumpThresholdMs = options.timeJumpThresholdMs ?? 10000;
    this.healthProbe = options.healthProbe ?? createControllerHealthProbe(this.controllerUrl);
    this.networkFingerprintProvider = options.networkFingerprintProvider ?? defaultNetworkFingerprint;
    this.activeConfigPathValue = path.join(this.runtimeDir, "active.yaml");
    this.candidateConfigPath = path.join(this.runtimeDir, "candidate.yaml");
    this.lastKnownGoodPathValue = path.join(this.runtimeDir, "last-known-good.yaml");
  }

  public get controllerUrl(): string {
    return `http://${this.controllerHost}:${this.controllerPort}`;
  }

  public get mixedPort(): number {
    return this.mixedPortValue;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  public async start(): Promise<void> {
    await this.enqueue(async () => this.startLocked());
  }

  public async applyConfig(yaml: string): Promise<ApplyResponse> {
    return this.enqueue(async () => this.applyConfigLocked(yaml));
  }

  public async rollbackToLastKnownGood(): Promise<RollbackExecution> {
    return this.enqueue(async () => this.explicitRollbackLocked());
  }

  public async checkRecoveryNow(): Promise<void> {
    await this.enqueue(async () => this.checkRecoveryLocked());
  }

  public async stop(): Promise<void> {
    await this.enqueue(async () => {
      await this.stopChildLocked();
      this.healthValue = "stopped";
      this.noticeValue = null;
    });
  }

  public async shutdown(): Promise<void> {
    await this.enqueue(async () => {
      this.shuttingDown = true;
      await this.stopChildLocked();
      this.healthValue = "stopped";
    });
  }

  public status(): SupervisorStatus {
    const running = this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
    return supervisorStatusSchema.parse({
      health: this.healthValue,
      running,
      pid: running ? this.child?.pid ?? null : null,
      runtimeDir: this.runtimeDir,
      activeConfigPath: this.activeConfigPathValue,
      lastKnownGoodPath: this.lastKnownGoodPathValue,
      lastKnownGoodUpdatedAt: this.lastKnownGoodUpdatedAtValue,
      controllerUrl: this.controllerUrl,
      mixedPort: this.mixedPortValue,
      restartCount: this.restartCountValue,
      consecutiveFailureCount: this.consecutiveFailures,
      recoveryCount: this.recoveryCountValue,
      lastRecoveryReason: this.lastRecoveryReasonValue,
      lastRecoveryAt: this.lastRecoveryAtValue,
      lastExitReason: this.lastExitReasonValue,
      lastError: this.lastErrorValue,
      rollbackActive: this.rollbackActiveValue,
      notice: this.noticeValue
    });
  }

  private async readIfExists(filePath: string): Promise<string | null> {
    try {
      return await readFile(filePath, "utf8");
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
        return null;
      }
      throw error;
    }
  }

  private async pathExists(filePath: string): Promise<boolean> {
    return await this.readIfExists(filePath) !== null;
  }

  private runCoreValidation(candidatePath: string): Promise<SupervisorValidationExecution> {
    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let spawnError: string | null = null;
      let timedOut = false;
      let settled = false;
      const child = this.spawnProcess(this.corePath, ["-t", "-d", this.runtimeDir, "-f", candidatePath], {
        cwd: this.runtimeDir,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      const finish = (exitCode: number | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        const errors: string[] = [];
        if (timedOut) {
          errors.push(`mihomo config validation timed out after ${this.validationTimeoutMs}ms`);
        }
        if (spawnError !== null) {
          errors.push(spawnError);
        }
        resolve({
          exitCode,
          stdout,
          stderr,
          error: errors.length === 0 ? null : errors.join("; ")
        });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, this.validationTimeoutMs);
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.once("error", (error) => {
        spawnError = `unable to start mihomo validation: ${errorMessage(error)}`;
        finish(null);
      });
      child.once("close", (code) => {
        finish(code);
      });
    });
  }

  private validationFromExecution(execution: SupervisorValidationExecution): ValidateResponse {
    const valid = execution.error === null && execution.exitCode === 0;
    const diagnostics: PilotDiagnostic[] = [];
    if (!valid) {
      const detail = [execution.error, execution.stderr.trim(), execution.stdout.trim()]
        .find((part) => part !== "");
      diagnostics.push(diagnostic("validate", detail ?? "mihomo 配置预检失败"));
    }
    return validateResponseSchema.parse({
      valid,
      exitCode: execution.exitCode,
      stdout: execution.stdout,
      stderr: execution.stderr,
      diagnostics
    });
  }

  private async validateYaml(yaml: string): Promise<ValidateResponse> {
    await mkdir(this.runtimeDir, { recursive: true });
    await writeTextFileAtomic(this.candidateConfigPath, yaml);
    try {
      const validator = this.validator ?? ((candidatePath: string) => this.runCoreValidation(candidatePath));
      return this.validationFromExecution(await validator(this.candidateConfigPath));
    } catch (error) {
      return validateResponseSchema.parse({
        valid: false,
        exitCode: null,
        stdout: "",
        stderr: "",
        diagnostics: [diagnostic("validate", `mihomo 配置预检无法完成：${errorMessage(error)}`)]
      });
    }
  }

  private clearStabilityTimer(): void {
    if (this.stabilityTimer !== null) {
      clearTimeout(this.stabilityTimer);
      this.stabilityTimer = null;
    }
  }

  private armStabilityReset(): void {
    this.clearStabilityTimer();
    const timer = setTimeout(() => {
      if (this.stabilityTimer === timer) {
        this.stabilityTimer = null;
      }
      this.consecutiveFailures = 0;
    }, this.stableResetMs);
    timer.unref();
    this.stabilityTimer = timer;
  }

  private startRecoveryWatcher(): void {
    if (this.recoveryWatcher !== null) {
      return;
    }
    this.lastRecoveryCheckMs = this.now().getTime();
    this.networkFingerprintValue = null;
    const timer = setInterval(() => {
      void this.checkRecoveryNow().catch(() => undefined);
    }, this.recoveryWatchIntervalMs);
    timer.unref();
    this.recoveryWatcher = timer;
  }

  private stopRecoveryWatcher(): void {
    if (this.recoveryWatcher !== null) {
      clearInterval(this.recoveryWatcher);
      this.recoveryWatcher = null;
    }
    this.lastRecoveryCheckMs = null;
    this.networkFingerprintValue = null;
  }

  private async recoverAfterEnvironmentChangeLocked(reason: "sleep-wake" | "network-change"): Promise<void> {
    this.recoveryCountValue += 1;
    this.restartCountValue += 1;
    this.lastRecoveryReasonValue = reason;
    this.lastRecoveryAtValue = this.now().toISOString();
    const reasonText = reason === "sleep-wake" ? "检测到系统休眠/唤醒时间跳变" : "检测到网络接口变化";
    this.noticeValue = `${reasonText}，托管内核控制器健康检查失败，正在使用最近可用配置恢复。`;

    const yaml = await this.readIfExists(this.lastKnownGoodPathValue) ?? await this.preferredConfigYaml();
    const validation = await this.validateYaml(yaml);
    if (!validation.valid) {
      this.healthValue = "degraded";
      this.noticeValue = `${reasonText}，但最近可用配置未通过预检，托管内核恢复失败。`;
      this.lastErrorValue = this.noticeValue;
      return;
    }

    const booted = await this.bootValidatedYaml(yaml, true);
    if (!booted) {
      this.healthValue = "degraded";
      this.noticeValue = `${reasonText}，托管内核使用最近可用配置重启失败。`;
      this.lastErrorValue = this.noticeValue;
      return;
    }

    this.healthValue = "running";
    this.noticeValue = `${reasonText}，托管内核已使用最近可用配置自动恢复。`;
    this.lastErrorValue = null;
  }

  private async checkRecoveryLocked(): Promise<void> {
    const childRunning = this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
    if (this.shuttingDown || !childRunning) {
      return;
    }

    const currentMs = this.now().getTime();
    let reason: "sleep-wake" | "network-change" | null = null;
    if (this.lastRecoveryCheckMs !== null) {
      const elapsedMs = currentMs - this.lastRecoveryCheckMs;
      if (elapsedMs > this.recoveryWatchIntervalMs + this.timeJumpThresholdMs || elapsedMs < -this.timeJumpThresholdMs) {
        reason = "sleep-wake";
      }
    }
    this.lastRecoveryCheckMs = currentMs;

    let fingerprint: string | null = null;
    try {
      fingerprint = await this.networkFingerprintProvider();
    } catch {
      fingerprint = null;
    }
    if (fingerprint !== null) {
      if (this.networkFingerprintValue === null) {
        this.networkFingerprintValue = fingerprint;
      } else if (this.networkFingerprintValue !== fingerprint) {
        reason ??= "network-change";
        this.networkFingerprintValue = fingerprint;
      }
    }

    if (reason === null) {
      return;
    }

    let healthy = false;
    try {
      healthy = await this.healthProbe();
    } catch {
      healthy = false;
    }
    if (!healthy) {
      await this.recoverAfterEnvironmentChangeLocked(reason);
    }
  }

  private async stopChildLocked(): Promise<void> {
    this.stopRecoveryWatcher();
    const child = this.child;
    if (child === null) {
      return;
    }
    this.clearStabilityTimer();
    this.expectedExits.add(child);
    child.kill();
    let exit = await waitForChildExitOrTimeout(child, this.stopTimeoutMs);
    if (exit === null) {
      child.kill("SIGKILL");
      exit = await waitForChildExitOrTimeout(child, 1000);
    }
    this.expectedExits.delete(child);
    if (this.child === child) {
      this.child = null;
    }
    if (this.startingChild === child) {
      this.startingChild = null;
    }
    if (exit !== null) {
      this.lastExitReasonValue = exitReason(exit);
    }
  }

  private watchChild(child: ChildProcess, output: { stderr: string }): void {
    child.once("exit", (code, signal) => {
      if (this.expectedExits.has(child)) {
        this.expectedExits.delete(child);
        if (this.child === child) {
          this.child = null;
        }
        return;
      }
      if (this.startingChild === child || this.child !== child) {
        return;
      }
      this.child = null;
      const suffix = output.stderr.trim() === "" ? "" : `; ${output.stderr.trim()}`;
      const reason = `${exitReason({ code, signal, error: null })}${suffix}`;
      this.lastExitReasonValue = reason;
      if (this.shuttingDown) {
        return;
      }
      void this.enqueue(async () => this.handleCrashLocked(reason));
    });
  }

  private spawnKernel(): { child: ChildProcess; output: { stderr: string } } {
    const output = { stderr: "" };
    const child = this.spawnProcess(this.corePath, ["-d", this.runtimeDir, "-f", this.activeConfigPathValue], {
      cwd: this.runtimeDir,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output.stderr = `${output.stderr}${chunk.toString("utf8")}`.slice(-4096);
    });
    child.once("error", (error) => {
      output.stderr = `${output.stderr}${errorMessage(error)}`.slice(-4096);
    });
    return { child, output };
  }

  private async bootValidatedYaml(yaml: string, preserveRollbackNotice: boolean): Promise<boolean> {
    await mkdir(this.runtimeDir, { recursive: true });
    await this.stopChildLocked();
    await writeTextFileAtomic(this.activeConfigPathValue, yaml);
    this.healthValue = "starting";
    const { child, output } = this.spawnKernel();
    this.child = child;
    this.startingChild = child;
    this.watchChild(child, output);
    let exit = await waitForChildExitOrTimeout(child, this.startupGraceMs);
    if (exit === null && (child.exitCode !== null || child.signalCode !== null)) {
      exit = { code: child.exitCode, signal: child.signalCode, error: null };
    }
    if (exit !== null) {
      if (this.child === child) {
        this.child = null;
      }
      if (this.startingChild === child) {
        this.startingChild = null;
      }
      const suffix = output.stderr.trim() === "" ? "" : `; ${output.stderr.trim()}`;
      const reason = `${exitReason(exit)}${suffix}`;
      this.lastExitReasonValue = reason;
      this.lastErrorValue = `托管内核在启动宽限期内退出：${reason}`;
      return false;
    }

    this.startingChild = null;
    this.healthValue = "running";
    this.armStabilityReset();
    this.startRecoveryWatcher();
    this.lastErrorValue = null;
    await writeTextFileAtomic(this.lastKnownGoodPathValue, yaml);
    this.lastKnownGoodUpdatedAtValue = this.now().toISOString();
    if (!preserveRollbackNotice) {
      this.rollbackActiveValue = false;
      this.noticeValue = null;
    }
    return true;
  }

  private async preferredConfigYaml(): Promise<string> {
    const active = await this.readIfExists(this.activeConfigPathValue);
    if (active !== null) {
      return active;
    }
    const lastKnownGood = await this.readIfExists(this.lastKnownGoodPathValue);
    if (lastKnownGood !== null) {
      return lastKnownGood;
    }
    return minimalManagedConfigYaml(this.controllerHost, this.controllerPort, this.mixedPortValue);
  }

  private rollbackExecution(input: {
    readonly rolledBack: boolean;
    readonly restored: boolean;
    readonly reloaded: boolean;
    readonly backupPath: string | null;
    readonly validation: ValidateResponse | null;
    readonly diagnostics: readonly PilotDiagnostic[];
  }): RollbackExecution {
    return rollbackExecutionSchema.parse({
      rolledBack: input.rolledBack,
      restored: input.restored,
      reloaded: input.reloaded,
      targetPath: this.activeConfigPathValue,
      backupPath: input.backupPath,
      validation: input.validation,
      diagnostics: [...input.diagnostics]
    });
  }

  private async explicitRollbackLocked(): Promise<RollbackExecution> {
    const lastKnownGood = await this.readIfExists(this.lastKnownGoodPathValue);
    if (lastKnownGood === null) {
      return this.rollbackExecution({
        rolledBack: false,
        restored: false,
        reloaded: false,
        backupPath: null,
        validation: null,
        diagnostics: [diagnostic("rollback", "没有找到最近可用配置 last-known-good.yaml")]
      });
    }

    this.rollbackActiveValue = true;
    this.healthValue = "rolling-back";
    const validation = await this.validateYaml(lastKnownGood);
    if (!validation.valid) {
      this.healthValue = "degraded";
      this.noticeValue = "最近可用配置本身无法通过 mihomo 预检，已拒绝手动回滚。请重新导入或修正节点配置。";
      this.lastErrorValue = this.noticeValue;
      return this.rollbackExecution({
        rolledBack: false,
        restored: false,
        reloaded: false,
        backupPath: this.lastKnownGoodPathValue,
        validation,
        diagnostics: [diagnostic("rollback", "最近可用配置未通过 mihomo 预检，已拒绝回滚")]
      });
    }

    const booted = await this.bootValidatedYaml(lastKnownGood, true);
    if (!booted) {
      this.healthValue = "degraded";
      this.noticeValue = "手动回滚到最近可用配置时内核仍然崩溃，托管内核已停止。请检查 mihomo 内核和节点配置。";
      this.lastErrorValue = this.noticeValue;
      return this.rollbackExecution({
        rolledBack: false,
        restored: true,
        reloaded: false,
        backupPath: this.lastKnownGoodPathValue,
        validation,
        diagnostics: [diagnostic("rollback", "最近可用配置已写回，但托管内核启动失败")]
      });
    }

    this.healthValue = "running";
    this.rollbackActiveValue = true;
    this.noticeValue = "已按你的确认回退到最近可用配置，并重启托管内核。";
    return this.rollbackExecution({
      rolledBack: true,
      restored: true,
      reloaded: true,
      backupPath: this.lastKnownGoodPathValue,
      validation,
      diagnostics: [diagnostic("rollback", "已回退到最近可用配置并重启托管内核")]
    });
  }

  private async rollbackLocked(reason: string): Promise<boolean> {
    this.rollbackActiveValue = true;
    this.healthValue = "rolling-back";
    const lastKnownGood = await this.readIfExists(this.lastKnownGoodPathValue);
    if (lastKnownGood === null) {
      this.healthValue = "degraded";
      this.noticeValue = `新配置不可用（${reason}），但还没有可回滚的最近可用配置。请检查节点配置。`;
      this.lastErrorValue = this.noticeValue;
      return false;
    }

    const validation = await this.validateYaml(lastKnownGood);
    if (!validation.valid) {
      this.healthValue = "degraded";
      this.noticeValue = "最近可用配置本身也无法通过 mihomo 预检，托管内核已停止。请重新导入或修正节点配置。";
      this.lastErrorValue = this.noticeValue;
      return false;
    }

    this.restartCountValue += 1;
    const booted = await this.bootValidatedYaml(lastKnownGood, true);
    if (!booted) {
      this.healthValue = "degraded";
      this.noticeValue = "回滚到最近可用配置时内核仍然崩溃，托管内核已停止。请检查 mihomo 内核和节点配置。";
      this.lastErrorValue = this.noticeValue;
      return false;
    }

    this.healthValue = "running";
    this.rollbackActiveValue = true;
    this.noticeValue = `新配置无效或在启动后崩溃，已自动回滚到最近可用配置并重启托管内核。原因：${reason}`;
    return true;
  }

  private async makeApplyResponse(input: {
    readonly applied: boolean;
    readonly valid: boolean;
    readonly reloaded: boolean;
    readonly rolledBack: boolean;
    readonly validation: ValidateResponse;
    readonly diagnostics: readonly PilotDiagnostic[];
  }): Promise<ApplyResponse> {
    const hasLastKnownGood = await this.pathExists(this.lastKnownGoodPathValue);
    return applyResponseSchema.parse({
      applied: input.applied,
      valid: input.valid,
      reloaded: input.reloaded,
      rolledBack: input.rolledBack,
      targetPath: this.activeConfigPathValue,
      backupPath: hasLastKnownGood ? this.lastKnownGoodPathValue : null,
      validation: input.validation,
      diagnostics: [...input.diagnostics]
    });
  }

  private async applyConfigLocked(inputYaml: string): Promise<ApplyResponse> {
    const yaml = prepareManagedConfigYaml(inputYaml, this.controllerHost, this.controllerPort, this.mixedPortValue);
    const validation = await this.validateYaml(yaml);
    if (!validation.valid) {
      const reason = validation.diagnostics[0]?.message ?? "配置未通过 mihomo 预检";
      this.lastErrorValue = reason;
      const rolledBack = await this.rollbackLocked("配置未通过 mihomo 预检");
      return this.makeApplyResponse({
        applied: false,
        valid: false,
        reloaded: false,
        rolledBack,
        validation,
        diagnostics: [
          ...validation.diagnostics,
          diagnostic("rollback", rolledBack ? "已回滚到最近可用配置并重启托管内核" : "没有可用回滚配置或回滚失败")
        ]
      });
    }

    const booted = await this.bootValidatedYaml(yaml, false);
    if (booted) {
      return this.makeApplyResponse({
        applied: true,
        valid: true,
        reloaded: true,
        rolledBack: false,
        validation,
        diagnostics: []
      });
    }

    const crashMessage = this.lastErrorValue ?? "托管内核在启动宽限期内退出";
    const rolledBack = await this.rollbackLocked("新配置在启动宽限期内导致内核崩溃");
    return this.makeApplyResponse({
      applied: false,
      valid: true,
      reloaded: false,
      rolledBack,
      validation,
      diagnostics: [
        diagnostic("reload", crashMessage),
        diagnostic("rollback", rolledBack ? "已回滚到最近可用配置并重启托管内核" : "没有可用回滚配置或回滚失败")
      ]
    });
  }

  private async startLocked(): Promise<void> {
    if (this.child !== null && this.child.exitCode === null && this.child.signalCode === null) {
      return;
    }
    this.shuttingDown = false;
    this.consecutiveFailures = 0;
    const yaml = await this.preferredConfigYaml();
    const validation = await this.validateYaml(yaml);
    if (!validation.valid) {
      await this.rollbackLocked("现有配置未通过启动前预检");
      return;
    }
    const booted = await this.bootValidatedYaml(yaml, false);
    if (!booted) {
      await this.rollbackLocked("启动时内核在宽限期内退出");
    }
  }

  private shutdownRequested(): boolean {
    return this.shuttingDown;
  }

  private async handleCrashLocked(reason: string): Promise<void> {
    if (this.shuttingDown || (this.child !== null && this.child.exitCode === null)) {
      return;
    }
    if (this.consecutiveFailures >= this.maxRestarts) {
      this.healthValue = "degraded";
      this.noticeValue = `托管内核连续异常退出，已达到自动重启上限。最后退出原因：${reason}`;
      this.lastErrorValue = this.noticeValue;
      return;
    }

    this.consecutiveFailures += 1;
    this.restartCountValue += 1;
    const backoffMs = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** (this.consecutiveFailures - 1));
    this.healthValue = "backing-off";
    this.noticeValue = `托管内核意外退出（${reason}），将在 ${(backoffMs / 1000).toFixed(1)} 秒后自动重启。`;
    await this.sleep(backoffMs);
    if (this.shutdownRequested()) {
      return;
    }

    const yaml = await this.preferredConfigYaml();
    const validation = await this.validateYaml(yaml);
    if (!validation.valid) {
      await this.rollbackLocked("重启前配置未通过 mihomo 预检");
      return;
    }
    const booted = await this.bootValidatedYaml(yaml, false);
    if (booted) {
      this.noticeValue = "托管内核意外退出后已自动重启。";
      return;
    }
    await this.rollbackLocked("自动重启后内核仍在启动宽限期内退出");
  }
}
