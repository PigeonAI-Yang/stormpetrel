import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync } from "node:fs";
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

  const cargoHome = process.env.CARGO_HOME;
  const result = spawnSync("cargo", [
    "build",
    "--locked",
    "--release",
    "--manifest-path",
    path.join(root, "src-tauri", "server", "Cargo.toml"),
    "--bin",
    desktopServerBinaryName
  ], {
    cwd: root,
    shell: false,
    stdio: "inherit",
    env: cargoHome === undefined ? process.env : { ...process.env, CARGO_HOME: cargoHome }
  });
  if (result.error !== undefined) {
    throw new Error(`unable to compile desktop control-plane server: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`cargo build --release failed with exit ${result.status ?? "unknown"}`);
  }

  const metadata = spawnSync("cargo", [
    "metadata",
    "--locked",
    "--no-deps",
    "--format-version",
    "1",
    "--manifest-path",
    path.join(root, "src-tauri", "server", "Cargo.toml")
  ], {
    cwd: root,
    shell: false,
    encoding: "utf8",
    timeout: 30000
  });
  if (metadata.error !== undefined) {
    throw new Error(`unable to inspect the Rust target directory: ${metadata.error.message}`);
  }
  if (metadata.status !== 0) {
    throw new Error(`cargo metadata failed: ${metadata.stderr.trim() || `exit ${metadata.status ?? "unknown"}`}`);
  }
  const targetDirectory = (JSON.parse(metadata.stdout) as { target_directory?: string }).target_directory;
  if (targetDirectory === undefined || targetDirectory === "") {
    throw new Error("cargo metadata did not report a target directory");
  }
  const releaseBinary = path.join(targetDirectory, "release", `${desktopServerBinaryName}${executableExtension()}`);
  copyFileSync(releaseBinary, output);
  if (process.platform !== "win32") {
    chmodSync(output, 0o755);
  }

  console.info(`pure Rust desktop sidecar written to ${output}`);
}

if (import.meta.main) {
  main();
}
