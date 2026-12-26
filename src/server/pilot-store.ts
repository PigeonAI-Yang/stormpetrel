import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pilotStoreSchema, type PilotStore, type PilotStoreInput } from "../shared/pilot";
import { writeTextFileAtomic } from "./atomic-file";

export function defaultPilotStorePath(): string {
  if (process.env.MIHOMO_PILOT_DATA_PATH !== undefined && process.env.MIHOMO_PILOT_DATA_PATH !== "") {
    return process.env.MIHOMO_PILOT_DATA_PATH;
  }
  const appData = process.env.APPDATA;
  if (appData !== undefined && appData !== "") {
    return path.join(appData, "mihomo-pilot", "pilot-model.json");
  }
  return path.join(os.homedir(), ".local", "share", "mihomo-pilot", "pilot-model.json");
}

export async function loadPilotStore(filePath: string): Promise<PilotStore | null> {
  let source: string;
  try {
    source = await readFile(filePath, "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw new Error("stored pilot model is unreadable");
  }

  let payload: unknown;
  try {
    payload = JSON.parse(source);
  } catch {
    throw new Error("stored pilot model is not valid JSON");
  }
  const parsed = pilotStoreSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error("stored pilot model does not match the pilot schema");
  }
  return parsed.data;
}

export async function savePilotStore(filePath: string, input: PilotStoreInput): Promise<PilotStore> {
  const parsed = pilotStoreSchema.parse(input);
  await writeTextFileAtomic(filePath, `${JSON.stringify(parsed, null, 2)}\n`);
  return parsed;
}
