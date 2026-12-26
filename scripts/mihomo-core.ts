import path from "node:path";

export const mihomoCoreVersion = "1.19.36";
export const mihomoCoreTag = `v${mihomoCoreVersion}`;

const releaseBaseUrl = `https://github.com/MetaCubeX/mihomo/releases/download/${mihomoCoreTag}`;

export interface MihomoCoreAsset {
  readonly archiveKind: "gzip" | "zip";
  readonly archiveFileName: string;
  readonly extractedFileName: string | null;
  readonly sha256: string;
  readonly url: string;
}

function asset(fileName: string, sha256: string, archiveKind: "gzip" | "zip", extractedFileName: string | null): MihomoCoreAsset {
  return {
    archiveKind,
    archiveFileName: fileName,
    extractedFileName,
    sha256,
    url: `${releaseBaseUrl}/${fileName}`
  };
}

const windowsX64Asset = asset(
  "mihomo-windows-amd64-compatible-v1.19.36.zip",
  "db4f54de11ebc2e8dcfeb1fe5bee722a4cdcafe66c5f79fc652a55ad98911609",
  "zip",
  "mihomo-windows-amd64-compatible.exe"
);
const linuxX64Asset = asset(
  "mihomo-linux-amd64-compatible-v1.19.36.gz",
  "fd5dffb1d8b3a9428fc63b42dc31c7620165cb46a76e0fe313eb1d41ef4d0f69",
  "gzip",
  null
);
const darwinX64Asset = asset(
  "mihomo-darwin-amd64-compatible-v1.19.36.gz",
  "36cd7990fe964a73fc17d0cfa7faf95e29e2d4cdfbd7c810bdb395f3e34c3f63",
  "gzip",
  null
);
const darwinArm64Asset = asset(
  "mihomo-darwin-arm64-v1.19.36.gz",
  "49ef7ee8877093f645c1c3b233af7846411591fca2c02c95e9626ae558536acb",
  "gzip",
  null
);

export function mihomoCoreAssetForPlatform(platform = process.platform, arch = process.arch): MihomoCoreAsset {
  if (platform === "win32" && arch === "x64") {
    return windowsX64Asset;
  }
  if (platform === "linux" && arch === "x64") {
    return linuxX64Asset;
  }
  if (platform === "darwin" && arch === "x64") {
    return darwinX64Asset;
  }
  if (platform === "darwin" && arch === "arm64") {
    return darwinArm64Asset;
  }
  throw new Error(`no pinned mihomo core asset is configured for ${platform}/${arch}`);
}

export function mihomoCoreCacheDirectory(root = process.cwd(), platform = process.platform, arch = process.arch): string {
  return path.join(root, ".cache", "mihomo-core", mihomoCoreTag, `${platform}-${arch}`);
}

export function mihomoCoreExecutablePath(root = process.cwd(), platform = process.platform, arch = process.arch): string {
  const executableName = platform === "win32" ? "mihomo.exe" : "mihomo";
  return path.join(mihomoCoreCacheDirectory(root, platform, arch), executableName);
}
