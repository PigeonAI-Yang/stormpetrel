import { clashVergeConflictMessage, clashVergeDetectionSchema, type ClashVergeDetection } from "../shared/pilot";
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
  "clash verge",
  "clash-verge-service.exe",
  "clash-verge-service"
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

function windowsServiceOutputIsRunning(output: string): boolean {
  return output.split(/\r?\n/).some((line) => /STATE\s*:\s*4\b/i.test(line));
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
      const entries = result.error === null && result.exitCode === 0 ? parseTasklistCsv(result.stdout) : [];
      const service = await executor("sc.exe", ["query", "clash_verge_service"]);
      if (service.error === null && service.exitCode === 0 && windowsServiceOutputIsRunning(service.stdout)) {
        entries.push({ name: "clash-verge-service.exe", commandLine: "service:clash_verge_service" });
      }
      return entries;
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
      ? clashVergeConflictMessage
      : null
  });
}
