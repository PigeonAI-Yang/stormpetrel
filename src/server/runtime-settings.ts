import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  pilotRuntimeSettingsSchema,
  type PilotRuntimeSettings,
  type PilotRuntimeSettingsInput
} from "../shared/pilot";
import { writeTextFileAtomic } from "./atomic-file";
import { defaultPilotStorePath } from "./pilot-store";

export function defaultRuntimeSettingsPath(pilotStorePath = defaultPilotStorePath()): string {
  if (process.env.STORMPETREL_RUNTIME_SETTINGS_PATH !== undefined && process.env.STORMPETREL_RUNTIME_SETTINGS_PATH !== "") {
    return process.env.STORMPETREL_RUNTIME_SETTINGS_PATH;
  }
  return path.join(path.dirname(pilotStorePath), "runtime-settings.json");
}

export function defaultRuntimeSettings(): PilotRuntimeSettings {
  return pilotRuntimeSettingsSchema.parse({});
}

export async function loadRuntimeSettings(filePath: string): Promise<PilotRuntimeSettings> {
  let source: string;
  try {
    source = await readFile(filePath, "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return defaultRuntimeSettings();
    }
    throw new Error("runtime settings are unreadable");
  }
  try {
    return pilotRuntimeSettingsSchema.parse(JSON.parse(source));
  } catch {
    throw new Error("runtime settings do not match the runtime schema");
  }
}

export async function saveRuntimeSettings(filePath: string, input: PilotRuntimeSettingsInput): Promise<PilotRuntimeSettings> {
  const parsed = pilotRuntimeSettingsSchema.parse(input);
  await writeTextFileAtomic(filePath, `${JSON.stringify(parsed, null, 2)}\n`);
  return parsed;
}
