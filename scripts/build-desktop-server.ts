import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";

export const desktopServerBinaryName = "stormpetrel-server";

export function executableExtension(platform = process.platform): string {
  return platform === "win32" ? ".exe" : "";
}

export function sidecarFileName(targetTriple: string, platform = process.platform): string {
  return `${desktopServerBinaryName}-${targetTriple}${executableExtension(platform)}`;
}

export function hostTargetTriple(): string {
  const result = spawnSync("rustc", ["--print", "host-tuple"], {
    encoding: "utf8",
    shell: false,
    timeout: 30000
  });
  if (result.error !== undefined) {
    throw new Error(`unable to run rustc --print host-tuple: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`rustc --print host-tuple failed: ${result.stderr.trim() || `exit ${result.status ?? "unknown"}`}`);
  }
  const triple = result.stdout.trim();
  if (!/^[a-z0-9_]+-[a-z0-9_]+-[a-z0-9_]+(?:-[a-z0-9_]+)?$/i.test(triple)) {
    throw new Error(`rustc returned an invalid host target triple: ${triple}`);
  }
  return triple;
}

function main(): void {
  const root = path.resolve(import.meta.dirname, "..");
  const targetTriple = hostTargetTriple();
  const binaryDirectory = path.join(root, "src-tauri", "binaries");
  mkdirSync(binaryDirectory, { recursive: true });
  const output = path.join(binaryDirectory, sidecarFileName(targetTriple));

  const result = spawnSync(process.execPath, [
    "build",
    "src/server/index.ts",
    "--compile",
    "--outfile",
    output
  ], {
    cwd: root,
    shell: false,
    stdio: "inherit"
  });
  if (result.error !== undefined) {
    throw new Error(`unable to compile desktop control-plane server: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`bun build --compile failed with exit ${result.status ?? "unknown"}`);
  }
  if (process.platform !== "win32") {
    chmodSync(output, 0o755);
  }

  console.info(`desktop sidecar written to ${output}`);
}

if (import.meta.main) {
  main();
}
