import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  simpleConnectionStateSchema,
  type SimpleConnectionState
} from "../shared/pilot";
import { writeTextFileAtomic } from "./atomic-file";
import { defaultPilotStorePath } from "./pilot-store";

export function defaultConnectionStatePath(pilotStorePath = defaultPilotStorePath()): string {
  if (process.env.STORMPETREL_CONNECTION_STATE_PATH !== undefined && process.env.STORMPETREL_CONNECTION_STATE_PATH !== "") {
    return process.env.STORMPETREL_CONNECTION_STATE_PATH;
  }
  return path.join(path.dirname(pilotStorePath), "connection-state.json");
}

export async function loadConnectionState(filePath: string): Promise<SimpleConnectionState | null> {
  let source: string;
  try {
    source = await readFile(filePath, "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw new Error("connection state is unreadable");
  }
  try {
    return simpleConnectionStateSchema.parse(JSON.parse(source));
  } catch {
    throw new Error("connection state does not match the connection schema");
  }
}

export async function saveConnectionState(
  filePath: string,
  input: Omit<SimpleConnectionState, "version" | "updatedAt"> & { readonly updatedAt?: string }
): Promise<SimpleConnectionState> {
  const parsed = simpleConnectionStateSchema.parse({
    version: 1,
    ...input,
    updatedAt: input.updatedAt ?? new Date().toISOString()
  });
  await writeTextFileAtomic(filePath, `${JSON.stringify(parsed, null, 2)}\n`);
  return parsed;
}
