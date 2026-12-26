import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";
import { HttpInputError } from "./errors";

export interface ClashProfileSource {
  readonly path: string;
  readonly yaml: string;
}

export type ClashProfileResolver = (requestedPath?: string) => Promise<ClashProfileSource>;

function clashVergeRoots(): string[] {
  const appData = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
  return [
    path.join(appData, "io.github.clash-verge-rev.clash-verge-rev"),
    path.join(appData, "io.github.clash-verge-rev.clash-verge"),
    path.join(appData, "clash-verge"),
    path.join(appData, "Clash Verge")
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInsideDirectory(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function readProfileFile(filePath: string): Promise<ClashProfileSource | null> {
  try {
    const fileStat = await stat(filePath);
    if (!fileStat.isFile() || fileStat.size > 20 * 1024 * 1024) {
      return null;
    }
    return { path: filePath, yaml: await readFile(filePath, "utf8") };
  } catch {
    return null;
  }
}

async function indexedProfile(root: string): Promise<ClashProfileSource | null> {
  const indexPath = path.join(root, "profiles.yaml");
  let metadata: unknown;
  try {
    metadata = parse(await readFile(indexPath, "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(metadata) || typeof metadata.current !== "string" || !Array.isArray(metadata.items)) {
    return null;
  }

  const current = metadata.items.find((item): item is Record<string, unknown> => (
    isRecord(item) && item.uid === metadata.current
  ));
  if (current === undefined) {
    return null;
  }
  const fileValue = typeof current.file === "string" && current.file !== "" ? current.file : `${metadata.current}.yaml`;
  const profilesDirectory = path.resolve(root, "profiles");
  const profilePath = path.resolve(profilesDirectory, fileValue);
  if (!isInsideDirectory(profilesDirectory, profilePath)) {
    return null;
  }
  return readProfileFile(profilePath);
}

async function newestProfileFile(root: string): Promise<ClashProfileSource | null> {
  const profilesDirectory = path.join(root, "profiles");
  let entries;
  try {
    entries = await readdir(profilesDirectory, { withFileTypes: true });
  } catch {
    return null;
  }

  const candidates: { filePath: string; mtimeMs: number; mergeFile: boolean }[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/\.ya?ml$/i.test(entry.name)) {
      continue;
    }
    const filePath = path.join(profilesDirectory, entry.name);
    try {
      const fileStat = await stat(filePath);
      candidates.push({ filePath, mtimeMs: fileStat.mtimeMs, mergeFile: entry.name.toLowerCase() === "merge.yaml" });
    } catch {
      continue;
    }
  }
  candidates.sort((left, right) => (
    Number(left.mergeFile) - Number(right.mergeFile) || right.mtimeMs - left.mtimeMs
  ));
  for (const candidate of candidates) {
    const source = await readProfileFile(candidate.filePath);
    if (source !== null) {
      return source;
    }
  }
  return null;
}

export async function resolveClashProfile(requestedPath?: string): Promise<ClashProfileSource> {
  if (requestedPath !== undefined && requestedPath !== "") {
    const explicitPath = path.resolve(requestedPath);
    const explicit = await readProfileFile(explicitPath);
    if (explicit === null) {
      throw new HttpInputError("找不到指定的 Clash 配置文件，或文件不是可读取的 YAML 文件");
    }
    return explicit;
  }

  const roots = clashVergeRoots();
  for (const root of roots) {
    const indexed = await indexedProfile(root);
    if (indexed !== null) {
      return indexed;
    }
  }
  for (const root of roots) {
    const generated = await readProfileFile(path.join(root, "config.yaml"));
    if (generated !== null) {
      return generated;
    }
  }
  for (const root of roots) {
    const newest = await newestProfileFile(root);
    if (newest !== null) {
      return newest;
    }
  }
  throw new HttpInputError("没有找到 Clash Verge 配置；请先打开 Clash Verge，或手动指定配置文件路径");
}
