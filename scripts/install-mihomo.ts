import { ensureMihomoCoreExecutable } from "../src/mihomo/core-installer";
import { mihomoCoreExecutablePath, mihomoCoreTag } from "./mihomo-core";

export async function ensureMihomoCore(root = process.cwd(), executablePath = mihomoCoreExecutablePath(root)): Promise<string> {
  return ensureMihomoCoreExecutable(executablePath);
}

if (import.meta.main) {
  const executablePath = await ensureMihomoCore();
  console.info(`mihomo ${mihomoCoreTag} core ready at ${executablePath}`);
}
