import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  applyResponseSchema,
  validateResponseSchema,
  type ApplyResponse,
  type PilotDiagnostic,
  type ValidateResponse
} from "../shared/pilot";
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

export function createMihomoCoreTestRunner(options: { corePath?: string; timeoutMs?: number } = {}): CoreTestRunner {
  const corePath = options.corePath ?? process.env.MIHOMO_CORE_PATH ?? "mihomo";
  const timeoutMs = options.timeoutMs ?? 10000;

  return async (configPath) => new Promise<CoreTestExecution>((resolve) => {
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
  const temporaryConfigPath = path.join(directory, `.mihomo-pilot-validate-${process.pid}-${randomUUID()}.yaml`);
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

export function defaultPilotConfigPath(): string {
  return process.env.MIHOMO_CONFIG_PATH ?? path.join(os.homedir(), ".config", "mihomo", "config.yaml");
}
