import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, chmodSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { defaultPilotStorePath } from "./pilot-store";

export const controlTokenHeaderName = "x-stormpetrel-token";

export function defaultControlPlaneTokenPath(pilotStorePath = defaultPilotStorePath()): string {
  if (process.env.STORMPETREL_CONTROL_TOKEN_PATH !== undefined && process.env.STORMPETREL_CONTROL_TOKEN_PATH !== "") {
    return process.env.STORMPETREL_CONTROL_TOKEN_PATH;
  }
  return path.join(path.dirname(pilotStorePath), "control-plane-token");
}

function writeTokenAtomic(filePath: string, token: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporaryPath, `${token}\n`, "utf8");
  try {
    renameSync(temporaryPath, filePath);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
  if (process.platform !== "win32") {
    chmodSync(filePath, 0o600);
  }
}

export function controlTokenFromEnv(): string | null {
  const token = process.env.STORMPETREL_CONTROL_TOKEN?.trim();
  return token !== undefined && token.length >= 32 ? token : null;
}

export function loadOrCreateControlToken(filePath: string): string {
  const fromEnvironment = controlTokenFromEnv();
  if (fromEnvironment !== null) {
    return fromEnvironment;
  }
  try {
    const token = readFileSync(filePath, "utf8").trim();
    if (token.length >= 32 && /^[a-z0-9]+$/i.test(token)) {
      return token;
    }
  } catch {
    // A missing or unreadable token file is replaced below.
  }
  const token = randomBytes(32).toString("hex");
  writeTokenAtomic(filePath, token);
  return token;
}

export function tokenMatches(expected: string, presented: string | undefined): boolean {
  return presented !== undefined && presented.length === expected.length && presented === expected;
}
