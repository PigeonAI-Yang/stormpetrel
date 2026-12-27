import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  applyResponseSchema,
  rollbackExecutionSchema,
  validateResponseSchema,
  type ApplyResponse,
  type PilotDiagnostic,
  type RollbackExecution,
  type ValidateResponse
} from "../shared/pilot";
import { defaultManagedCorePath } from "../mihomo/supervisor";
import { errorMessage } from "./errors";

export interface CoreTestExecution {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error: string | null;
}

export type CoreTestRunner = (configPath: string) => Promise<CoreTestExecution>;
export type ConfigReloader = (configPath: string) => Promise<void>;

export interface ValidateConfigDependencies {
  readonly testRunner?: CoreTestRunner;
  readonly tempDirectory?: string;
}

export interface ApplyConfigDependencies extends ValidateConfigDependencies {
  readonly reloader: ConfigReloader;
}

function diagnostic(stage: PilotDiagnostic["stage"], message: string): PilotDiagnostic {
  return { stage, message };
}

function validationFromExecution(execution: CoreTestExecution): ValidateResponse {
  const valid = execution.error === null && execution.exitCode === 0;
  const diagnostics: PilotDiagnostic[] = [];
  if (!valid) {
    const details = [execution.error, execution.stderr.trim(), execution.stdout.trim()]
      .filter((part): part is string => typeof part === "string" && part !== "");
    const detail = details[0];
    diagnostics.push(diagnostic(
      "validate",
      detail ?? `mihomo config test failed with exit code ${execution.exitCode ?? "unknown"}`
    ));
  }
  return validateResponseSchema.parse({
    valid,
    exitCode: execution.exitCode,
    stdout: execution.stdout,
    stderr: execution.stderr,
    diagnostics
  });
}

function validationFailure(message: string): ValidateResponse {
  return validateResponseSchema.parse({
    valid: false,
    exitCode: null,
    stdout: "",
    stderr: "",
    diagnostics: [diagnostic("validate", message)]
  });
}

async function defaultTestCorePath(): Promise<string> {
  const managedCorePath = defaultManagedCorePath();
  try {
    await access(managedCorePath);
    return managedCorePath;
  } catch {
    return "mihomo";
  }
}

export function createMihomoCoreTestRunner(options: { corePath?: string; timeoutMs?: number } = {}): CoreTestRunner {
  const explicitCorePath = options.corePath
    ?? process.env.STORMPETREL_MIHOMO_CORE_PATH
    ?? process.env.MIHOMO_CORE_PATH;
  const timeoutMs = options.timeoutMs ?? 10000;

  return async (configPath) => new Promise<CoreTestExecution>((resolve) => {
    void (explicitCorePath === undefined ? defaultTestCorePath() : Promise.resolve(explicitCorePath)).then((corePath) => {
    const child = spawn(corePath, ["-t", "-f", configPath], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let spawnError: string | null = null;
    let timedOut = false;
    let settled = false;

    const finish = (exitCode: number | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      const errors = [];
      if (timedOut) {
        errors.push(`mihomo config test timed out after ${timeoutMs}ms`);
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
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      spawnError = `unable to start mihomo core test: ${errorMessage(error)}`;
      finish(null);
    });
    child.once("close", (code) => {
      finish(code);
    });
    }).catch((error: unknown) => {
      resolve({
        exitCode: null,
        stdout: "",
        stderr: "",
        error: `unable to resolve mihomo core test executable: ${errorMessage(error)}`
      });
    });
  });
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, content, "utf8");
  try {
    await rename(temporaryPath, filePath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function withTemporaryConfig<T>(
  yaml: string,
  directory: string,
  callback: (configPath: string) => Promise<T>
): Promise<T> {
  await mkdir(directory, { recursive: true });
  const temporaryConfigPath = path.join(directory, `.stormpetrel-validate-${process.pid}-${randomUUID()}.yaml`);
  await writeFile(temporaryConfigPath, yaml, "utf8");
  try {
    return await callback(temporaryConfigPath);
  } finally {
    await rm(temporaryConfigPath, { force: true });
  }
}

export async function validateConfigYaml(
  yaml: string,
  dependencies: ValidateConfigDependencies = {}
): Promise<ValidateResponse> {
  const testRunner = dependencies.testRunner ?? createMihomoCoreTestRunner();
  const directory = dependencies.tempDirectory ?? os.tmpdir();

  try {
    return await withTemporaryConfig(yaml, directory, async (configPath) => {
      try {
        return validationFromExecution(await testRunner(configPath));
      } catch (error) {
        return validationFailure(`mihomo config test could not complete: ${errorMessage(error)}`);
      }
    });
  } catch (error) {
    return validationFailure(`unable to create temporary config for validation: ${errorMessage(error)}`);
  }
}

function applyResponse(input: {
  readonly applied: boolean;
  readonly valid: boolean;
  readonly reloaded: boolean;
  readonly rolledBack: boolean;
  readonly targetPath: string;
  readonly backupPath: string | null;
  readonly validation: ValidateResponse;
  readonly diagnostics: readonly PilotDiagnostic[];
}): ApplyResponse {
  return applyResponseSchema.parse({
    applied: input.applied,
    valid: input.valid,
    reloaded: input.reloaded,
    rolledBack: input.rolledBack,
    targetPath: input.targetPath,
    backupPath: input.backupPath,
    validation: input.validation,
    diagnostics: [...input.diagnostics]
  });
}

export async function applyConfigYaml(
  yaml: string,
  targetPathInput: string,
  dependencies: ApplyConfigDependencies
): Promise<ApplyResponse> {
  const targetPath = path.resolve(targetPathInput);
  const targetDirectory = path.dirname(targetPath);
  const backupPath = `${targetPath}.bak`;
  const validation = await validateConfigYaml(yaml, {
    ...(dependencies.testRunner === undefined ? {} : { testRunner: dependencies.testRunner }),
    tempDirectory: targetDirectory
  });
  const diagnostics: PilotDiagnostic[] = [];

  if (!validation.valid) {
    return applyResponse({
      applied: false,
      valid: false,
      reloaded: false,
      rolledBack: false,
      targetPath,
      backupPath: null,
      validation,
      diagnostics
    });
  }

  let hadExistingConfig = false;
  let backupCreated = false;
  try {
    await mkdir(targetDirectory, { recursive: true });
    hadExistingConfig = await pathExists(targetPath);
    if (hadExistingConfig) {
      await writeFileAtomic(backupPath, await readFile(targetPath, "utf8"));
      backupCreated = true;
    }
    await writeFileAtomic(targetPath, yaml);
  } catch (error) {
    diagnostics.push(diagnostic("write", `unable to atomically write config with backup: ${errorMessage(error)}`));
    return applyResponse({
      applied: false,
      valid: true,
      reloaded: false,
      rolledBack: false,
      targetPath,
      backupPath: backupCreated ? backupPath : null,
      validation,
      diagnostics
    });
  }

  try {
    await dependencies.reloader(targetPath);
    return applyResponse({
      applied: true,
      valid: true,
      reloaded: true,
      rolledBack: false,
      targetPath,
      backupPath: backupCreated ? backupPath : null,
      validation,
      diagnostics
    });
  } catch (reloadError) {
    diagnostics.push(diagnostic("reload", `mihomo hot reload failed: ${errorMessage(reloadError)}`));
  }

  let rolledBack = false;
  if (hadExistingConfig && backupCreated) {
    try {
      await writeFileAtomic(targetPath, await readFile(backupPath, "utf8"));
      rolledBack = true;
      diagnostics.push(diagnostic("rollback", "restored the previous config from the .bak backup"));
      try {
        await dependencies.reloader(targetPath);
        diagnostics.push(diagnostic("rollback", "reloaded the restored previous config"));
      } catch (rollbackReloadError) {
        diagnostics.push(diagnostic("rollback", `previous config was restored but could not be reloaded: ${errorMessage(rollbackReloadError)}`));
      }
    } catch (rollbackError) {
      diagnostics.push(diagnostic("rollback", `unable to restore the .bak backup: ${errorMessage(rollbackError)}`));
    }
  } else {
    try {
      await rm(targetPath, { force: true });
      rolledBack = true;
      diagnostics.push(diagnostic("rollback", "removed the newly written config because there was no previous config to restore"));
    } catch (rollbackError) {
      diagnostics.push(diagnostic("rollback", `unable to remove the newly written config: ${errorMessage(rollbackError)}`));
    }
  }

  return applyResponse({
    applied: false,
    valid: true,
    reloaded: false,
    rolledBack,
    targetPath,
    backupPath: backupCreated ? backupPath : null,
    validation,
    diagnostics
  });
}

function rollbackResult(input: {
  readonly rolledBack: boolean;
  readonly restored: boolean;
  readonly reloaded: boolean;
  readonly targetPath: string;
  readonly backupPath: string | null;
  readonly validation: ValidateResponse | null;
  readonly diagnostics: readonly PilotDiagnostic[];
}): RollbackExecution {
  return rollbackExecutionSchema.parse({
    rolledBack: input.rolledBack,
    restored: input.restored,
    reloaded: input.reloaded,
    targetPath: input.targetPath,
    backupPath: input.backupPath,
    validation: input.validation,
    diagnostics: [...input.diagnostics]
  });
}

export async function rollbackConfigFile(
  targetPathInput: string,
  dependencies: ApplyConfigDependencies
): Promise<RollbackExecution> {
  const targetPath = path.resolve(targetPathInput);
  const targetDirectory = path.dirname(targetPath);
  const backupPath = `${targetPath}.bak`;
  const diagnostics: PilotDiagnostic[] = [];

  if (!(await pathExists(backupPath))) {
    diagnostics.push(diagnostic("rollback", "没有找到可回退的 .bak 安全备份"));
    return rollbackResult({
      rolledBack: false,
      restored: false,
      reloaded: false,
      targetPath,
      backupPath: null,
      validation: null,
      diagnostics
    });
  }

  let backupYaml: string;
  try {
    backupYaml = await readFile(backupPath, "utf8");
  } catch (error) {
    diagnostics.push(diagnostic("rollback", `无法读取安全备份：${errorMessage(error)}`));
    return rollbackResult({
      rolledBack: false,
      restored: false,
      reloaded: false,
      targetPath,
      backupPath,
      validation: null,
      diagnostics
    });
  }

  const validation = await validateConfigYaml(backupYaml, {
    ...(dependencies.testRunner === undefined ? {} : { testRunner: dependencies.testRunner }),
    tempDirectory: targetDirectory
  });
  if (!validation.valid) {
    diagnostics.push(diagnostic("rollback", "安全备份本身没有通过 mihomo 预检，已拒绝写入"));
    return rollbackResult({
      rolledBack: false,
      restored: false,
      reloaded: false,
      targetPath,
      backupPath,
      validation,
      diagnostics
    });
  }

  try {
    await mkdir(targetDirectory, { recursive: true });
    await writeFileAtomic(targetPath, backupYaml);
  } catch (error) {
    diagnostics.push(diagnostic("rollback", `无法恢复安全备份：${errorMessage(error)}`));
    return rollbackResult({
      rolledBack: false,
      restored: false,
      reloaded: false,
      targetPath,
      backupPath,
      validation,
      diagnostics
    });
  }

  try {
    await dependencies.reloader(targetPath);
    diagnostics.push(diagnostic("rollback", "已恢复 .bak 安全备份并重新加载"));
    return rollbackResult({
      rolledBack: true,
      restored: true,
      reloaded: true,
      targetPath,
      backupPath,
      validation,
      diagnostics
    });
  } catch (error) {
    diagnostics.push(diagnostic("rollback", `备份文件已恢复，但热重载失败：${errorMessage(error)}`));
    return rollbackResult({
      rolledBack: false,
      restored: true,
      reloaded: false,
      targetPath,
      backupPath,
      validation,
      diagnostics
    });
  }
}

export function defaultPilotConfigPath(environment: NodeJS.ProcessEnv = process.env): string {
  const explicitPath = environment.STORMPETREL_PILOT_CONFIG ?? environment.MIHOMO_CONFIG_PATH;
  const explicitPathsRequired = environment.BUN_ENV === "test"
    || environment.NODE_ENV === "test"
    || environment.STORMPETREL_REQUIRE_EXPLICIT_PATHS === "1";
  if (explicitPathsRequired && explicitPath === undefined) {
    throw new Error("test/smoke mode requires an explicit pilot config path; refusing to use the real default mihomo config path");
  }
  return explicitPath ?? path.join(os.homedir(), ".config", "mihomo", "config.yaml");
}
