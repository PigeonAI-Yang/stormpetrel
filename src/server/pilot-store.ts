import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pilotStoreSchema, type PilotStore, type PilotStoreInput } from "../shared/pilot";
import { writeTextFileAtomic } from "./atomic-file";
import {
  createSecretCipherForStore,
  decryptPilotConfigSecrets,
  encryptPilotConfigSecrets,
  type SecretCipher
} from "./secrets";

export function defaultPilotStorePath(): string {
  if (process.env.STORMPETREL_DATA_PATH !== undefined && process.env.STORMPETREL_DATA_PATH !== "") {
    return process.env.STORMPETREL_DATA_PATH;
  }
  const appData = process.env.APPDATA;
  if (appData !== undefined && appData !== "") {
    return path.join(appData, "stormpetrel", "pilot-model.json");
  }
  return path.join(os.homedir(), ".local", "share", "stormpetrel", "pilot-model.json");
}

export interface PilotStoreSecretOptions {
  readonly cipher?: SecretCipher;
}

async function cipherForStore(filePath: string, options: PilotStoreSecretOptions): Promise<SecretCipher> {
  return options.cipher ?? await createSecretCipherForStore(filePath);
}

export async function loadPilotStore(
  filePath: string,
  options: PilotStoreSecretOptions = {}
): Promise<PilotStore | null> {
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
  const cipher = await cipherForStore(filePath, options);
  return {
    ...parsed.data,
    config: await decryptPilotConfigSecrets(parsed.data.config, cipher)
  };
}

export async function savePilotStore(
  filePath: string,
  input: PilotStoreInput,
  options: PilotStoreSecretOptions = {}
): Promise<PilotStore> {
  const parsed = pilotStoreSchema.parse(input);
  const cipher = await cipherForStore(filePath, options);
  const persisted = {
    ...parsed,
    config: await encryptPilotConfigSecrets(parsed.config, cipher)
  };
  await writeTextFileAtomic(filePath, `${JSON.stringify(persisted, null, 2)}\n`);
  return parsed;
}
