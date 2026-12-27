import { clashVergeDetectionSchema, type ClashVergeDetection } from "../shared/pilot";
import { createCommandExecutor, type CommandExecutor } from "./command";

export interface ProcessEntry {
  readonly name: string;
  readonly commandLine: string;
}

export type ProcessLister = () => Promise<ProcessEntry[]>;

const clashVergeProcessNames = new Set([
  "verge-mihomo.exe",
  "verge-mihomo",
  "clash-verge.exe",
  "clash-verge",
  "clash verge.exe",
  "clash verge"
]);

function baseName(value: string): string {
  const normalized = value.replaceAll("\\", "/").trim().toLowerCase();
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

function isClashVergeProcess(entry: ProcessEntry): boolean {
  const processName = baseName(entry.name);
  if (clashVergeProcessNames.has(processName)) {
    return true;
  }
  const executable = baseName(entry.commandLine.split(/\s+/)[0] ?? "");
  return clashVergeProcessNames.has(executable);
}

function parseTasklistCsv(output: string): ProcessEntry[] {
  return output.split(/\r?\n/).flatMap((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('"')) {
      return [];
    }
    const end = trimmed.indexOf('",');
    if (end <= 1) {
      return [];
    }
    const name = trimmed.slice(1, end);
    return [{ name, commandLine: name }];
  });
}

function parsePsOutput(output: string): ProcessEntry[] {
  return output.split(/\r?\n/).flatMap((line) => {
    const trimmed = line.trim();
    if (trimmed === "") {
      return [];
    }
    const [name, ...rest] = trimmed.split(/\s+/);
    return [{ name: name ?? "", commandLine: rest.join(" ") || (name ?? "") }];
  });
}

export function createProcessLister(executor: CommandExecutor = createCommandExecutor(), platform = process.platform): ProcessLister {
  return async () => {
    if (platform === "win32") {
      const result = await executor("tasklist.exe", ["/FO", "CSV", "/NH"]);
      return result.error === null && result.exitCode === 0 ? parseTasklistCsv(result.stdout) : [];
    }
    const result = await executor("ps", ["-eo", "comm=,args="]);
    return result.error === null && result.exitCode === 0 ? parsePsOutput(result.stdout) : [];
  };
}

export async function detectClashVerge(lister: ProcessLister = createProcessLister()): Promise<ClashVergeDetection> {
  let processes: string[] = [];
  try {
    processes = (await lister())
      .filter(isClashVergeProcess)
      .map((entry) => entry.name)
      .filter((name, index, names) => name !== "" && names.indexOf(name) === index)
      .slice(0, 32);
  } catch {
    processes = [];
  }
  const running = processes.length > 0;
  return clashVergeDetectionSchema.parse({
    running,
    processes,
    notice: running
      ? "检测到 Clash Verge 正在运行。Stormpetrel 使用独立内核、独立控制器和独立混合端口，但请不要同时开启两套系统代理，以免互相干扰。"
      : null
  });
}
