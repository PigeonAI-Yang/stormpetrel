import { spawn } from "node:child_process";
import { errorMessage } from "./errors";

export interface CommandExecution {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error: string | null;
}

export type CommandExecutor = (command: string, args: readonly string[]) => Promise<CommandExecution>;

export function createCommandExecutor(timeoutMs = 8000): CommandExecutor {
  return (command, args) => new Promise((resolve) => {
    const child = spawn(command, [...args], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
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
      const errors: string[] = [];
      if (timedOut) {
        errors.push(`command timed out after ${timeoutMs}ms`);
      }
      if (spawnError !== null) {
        errors.push(spawnError);
      }
      resolve({ exitCode, stdout, stderr, error: errors.length === 0 ? null : errors.join("; ") });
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
      spawnError = errorMessage(error);
      finish(null);
    });
    child.once("close", (code) => {
      finish(code);
    });
  });
}

export function requireCommandSuccess(execution: CommandExecution, action: string): void {
  if (execution.error !== null || execution.exitCode !== 0) {
    const detail = execution.error ?? (execution.stderr.trim() || execution.stdout.trim() || `exit ${execution.exitCode ?? "unknown"}`);
    throw new Error(`${action}失败：${detail}`);
  }
}
