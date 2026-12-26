import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import {
  mihomoCoreAssetForPlatform,
  mihomoCoreExecutablePath,
  mihomoCoreTag
} from "./mihomo-core";

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function sha256Hex(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function executableWorks(executablePath: string): boolean {
  const result = spawnSync(executablePath, ["-v"], {
    encoding: "utf8",
    shell: false,
    timeout: 10000
  });
  return result.error === undefined && result.status === 0;
}

async function downloadAsset(url: string): Promise<Buffer> {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`unable to download mihomo core: HTTP ${response.status} from ${url}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

function extractZipArchive(archivePath: string, destinationDirectory: string): void {
  const tarExecutable = process.platform === "win32" ? "C:\\Windows\\System32\\tar.exe" : "tar";
  const result = spawnSync(tarExecutable, ["-xf", archivePath, "-C", destinationDirectory], {
    encoding: "utf8",
    shell: false,
    timeout: 30000
  });
  if (result.error !== undefined) {
    throw new Error(`unable to start zip extraction: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`zip extraction failed: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.status ?? "unknown"}`}`);
  }
}

async function installExecutable(content: Buffer, executablePath: string): Promise<void> {
  await mkdir(path.dirname(executablePath), { recursive: true });
  const temporaryPath = `${executablePath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, content);
  if (process.platform !== "win32") {
    await chmod(temporaryPath, 0o755);
  }
  await rm(executablePath, { force: true });
  await rename(temporaryPath, executablePath);
}

export async function ensureMihomoCore(root = process.cwd()): Promise<string> {
  const executablePath = mihomoCoreExecutablePath(root);
  if (await pathExists(executablePath)) {
    if (executableWorks(executablePath)) {
      return executablePath;
    }
    await rm(executablePath, { force: true });
  }

  const asset = mihomoCoreAssetForPlatform();
  const archive = await downloadAsset(asset.url);
  const digest = sha256Hex(archive);
  if (digest !== asset.sha256) {
    throw new Error(`mihomo core SHA-256 mismatch: expected ${asset.sha256}, got ${digest}`);
  }

  let executableContent: Buffer;
  if (asset.archiveKind === "gzip") {
    executableContent = gunzipSync(archive);
  } else {
    if (asset.extractedFileName === null) {
      throw new Error("zip mihomo core asset must declare its extracted executable name");
    }
    const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "stormpetrel-mihomo-core-"));
    try {
      const archivePath = path.join(temporaryDirectory, asset.archiveFileName);
      await writeFile(archivePath, archive);
      extractZipArchive(archivePath, temporaryDirectory);
      executableContent = await readFile(path.join(temporaryDirectory, asset.extractedFileName));
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }

  await installExecutable(executableContent, executablePath);
  if (!executableWorks(executablePath)) {
    throw new Error(`downloaded mihomo core did not execute successfully: ${executablePath}`);
  }
  return executablePath;
}

if (import.meta.main) {
  const executablePath = await ensureMihomoCore();
  console.info(`mihomo ${mihomoCoreTag} core ready at ${executablePath}`);
}
