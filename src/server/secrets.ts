import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmod, readFile } from "node:fs/promises";
import path from "node:path";
import type { PilotConfig } from "../shared/pilot";
import { writeTextFileAtomic } from "./atomic-file";
import { errorMessage } from "./errors";

export const encryptedSecretPrefix = "stormpetrel-enc:v1";

const sensitiveNodeKeys = new Set([
  "password",
  "uuid",
  "psk",
  "token",
  "private-key",
  "secret"
]);

interface ProtectedKeyFile {
  readonly version: 1;
  readonly protection: "dpapi" | "dpapi-local-machine" | "local-file";
  readonly key: string;
}

export interface SecretCipher {
  encryptJson(value: unknown): string;
  decryptJson(value: string): unknown;
}

async function runPowerShellDpapi(scriptBody: string, inputBase64: string): Promise<string> {
  const script = `
Add-Type -AssemblyName System.Security;
$encoded = [Console]::In.ReadToEnd().Trim();
$bytes = [Convert]::FromBase64String($encoded);
${scriptBody}
`;
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      script
    ], {
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      reject(new Error(`unable to start Windows DPAPI helper: ${errorMessage(error)}`));
    });
    child.once("close", (code) => {
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(new Error(`Windows DPAPI helper failed: ${stderr.trim() || `exit ${code ?? "unknown"}`}`));
      }
    });
    child.stdin.end(`${inputBase64}\n`, "utf8");
  });
}

async function protectKeyDpapi(key: Buffer): Promise<string> {
  return runPowerShellDpapi(
    "$protectedBytes = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::LocalMachine);\n[Console]::Out.Write([Convert]::ToBase64String($protectedBytes));",
    key.toString("base64")
  );
}

async function unprotectKeyDpapi(protectedBase64: string): Promise<Buffer> {
  const plainBase64 = await runPowerShellDpapi(
    "$plainBytes = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::LocalMachine);\n[Console]::Out.Write([Convert]::ToBase64String($plainBytes));",
    protectedBase64
  );
  return Buffer.from(plainBase64, "base64");
}

function parseKeyFile(source: string): ProtectedKeyFile | null {
  try {
    const payload = JSON.parse(source) as Partial<ProtectedKeyFile>;
    if (payload.version !== 1 || typeof payload.key !== "string") {
      return null;
    }
    if (payload.protection !== "dpapi" && payload.protection !== "dpapi-local-machine" && payload.protection !== "local-file") {
      return null;
    }
    return { version: 1, protection: payload.protection, key: payload.key };
  } catch {
    return null;
  }
}

async function writeKeyFile(keyFilePath: string, keyFile: ProtectedKeyFile): Promise<void> {
  await writeTextFileAtomic(keyFilePath, `${JSON.stringify(keyFile, null, 2)}\n`);
  if (process.platform !== "win32") {
    await chmod(keyFilePath, 0o600);
  }
}

async function loadOrCreateMasterKey(keyFilePath: string): Promise<Buffer> {
  let existingSource: string | null = null;
  try {
    existingSource = await readFile(keyFilePath, "utf8");
  } catch (error) {
    if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")) {
      throw new Error(`unable to read the Stormpetrel secret key: ${errorMessage(error)}`);
    }
  }
  if (existingSource !== null) {
    const existing = parseKeyFile(existingSource);
    if (existing === null) {
      throw new Error("Stormpetrel secret key is malformed; refusing to overwrite it");
    }
    const key = existing.protection === "dpapi" || existing.protection === "dpapi-local-machine"
      ? await unprotectKeyDpapi(existing.key)
      : Buffer.from(existing.key, "base64");
    if (key.length !== 32) {
      throw new Error("Stormpetrel secret key has an invalid length; refusing to overwrite it");
    }
    if (existing.protection === "dpapi" && process.platform === "win32") {
      await writeKeyFile(keyFilePath, {
        version: 1,
        protection: "dpapi-local-machine",
        key: await protectKeyDpapi(key)
      });
    }
    return key;
  }

  const key = randomBytes(32);
  const protection = process.platform === "win32" ? "dpapi-local-machine" : "local-file";
  const storedKey = protection === "dpapi-local-machine" ? await protectKeyDpapi(key) : key.toString("base64");
  await writeKeyFile(keyFilePath, { version: 1, protection, key: storedKey });
  return key;
}

export class AesGcmSecretCipher implements SecretCipher {
  readonly #key: Buffer;

  public constructor(key: Buffer) {
    if (key.length !== 32) {
      throw new Error("Stormpetrel secret encryption requires a 32-byte key");
    }
    this.#key = key;
  }

  public encryptJson(value: unknown): string {
    const plaintext = Buffer.from(JSON.stringify(value), "utf8");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [
      encryptedSecretPrefix,
      iv.toString("base64url"),
      tag.toString("base64url"),
      ciphertext.toString("base64url")
    ].join(".");
  }

  public decryptJson(value: string): unknown {
    const parts = value.split(".");
    if (parts.length !== 4 || parts[0] !== encryptedSecretPrefix) {
      throw new Error("encrypted secret payload is malformed");
    }
    try {
      const iv = Buffer.from(parts[1] ?? "", "base64url");
      const tag = Buffer.from(parts[2] ?? "", "base64url");
      const ciphertext = Buffer.from(parts[3] ?? "", "base64url");
      const decipher = createDecipheriv("aes-256-gcm", this.#key, iv);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
      return JSON.parse(plaintext) as unknown;
    } catch (error) {
      throw new Error(`unable to decrypt a stored node credential: ${errorMessage(error)}`);
    }
  }
}

export function isEncryptedSecret(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(`${encryptedSecretPrefix}.`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function transformSecrets(
  value: unknown,
  cipher: SecretCipher,
  mode: "encrypt" | "decrypt",
  keyName?: string
): Promise<unknown> {
  if (Array.isArray(value)) {
    return Promise.all(value.map((entry) => transformSecrets(entry, cipher, mode)));
  }
  if (isRecord(value)) {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      output[key] = await transformSecrets(entry, cipher, mode, key);
    }
    return output;
  }
  if (keyName !== undefined && sensitiveNodeKeys.has(keyName.toLowerCase())) {
    if (mode === "encrypt") {
      return isEncryptedSecret(value) ? value : cipher.encryptJson(value);
    }
    if (isEncryptedSecret(value)) {
      return cipher.decryptJson(value);
    }
  }
  return value;
}

export async function encryptPilotConfigSecrets(config: PilotConfig, cipher: SecretCipher): Promise<PilotConfig> {
  return await transformSecrets(config, cipher, "encrypt") as PilotConfig;
}

export async function decryptPilotConfigSecrets(config: PilotConfig, cipher: SecretCipher): Promise<PilotConfig> {
  return await transformSecrets(config, cipher, "decrypt") as PilotConfig;
}

export function secretKeyPathForStore(storePath: string): string {
  return path.join(path.dirname(storePath), "stormpetrel-secrets.key.json");
}

const cipherCache = new Map<string, Promise<SecretCipher>>();

export function createSecretCipherForStore(storePath: string): Promise<SecretCipher> {
  const keyFilePath = secretKeyPathForStore(storePath);
  let cached = cipherCache.get(keyFilePath);
  if (cached === undefined) {
    cached = loadOrCreateMasterKey(keyFilePath).then((key) => new AesGcmSecretCipher(key));
    cipherCache.set(keyFilePath, cached);
  }
  return cached;
}

export function clearSecretCipherCacheForTests(): void {
  cipherCache.clear();
}
