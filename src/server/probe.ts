import { nodeProbeResultSchema, type NodeProbeResult } from "../shared/pilot";
import { errorMessage } from "./errors";

export interface DelayProbeClient {
  testDelay(name: string, testUrl: string, timeoutMs: number): Promise<number>;
}

export interface ExitIpInfo {
  readonly ip?: string | null;
  readonly country?: string | null;
}

export type ExitIpFetcher = (proxyName: string) => Promise<ExitIpInfo | null>;

export interface ProbeNodesOptions {
  readonly testUrl?: string;
  readonly timeoutMs?: number;
  readonly concurrency?: number;
  readonly exitIpFetcher?: ExitIpFetcher;
  readonly now?: () => Date;
}

const defaultExitIpFetcher: ExitIpFetcher = async () => {
  await Promise.resolve();
  return null;
};

function nonEmptyString(value: string | null | undefined): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

async function probeOne(
  client: DelayProbeClient,
  name: string,
  testUrl: string,
  timeoutMs: number,
  exitIpFetcher: ExitIpFetcher,
  now: () => Date
): Promise<NodeProbeResult> {
  let alive = false;
  let delayMs: number | null = null;
  let error: string | null = null;

  try {
    delayMs = await client.testDelay(name, testUrl, timeoutMs);
    alive = true;
  } catch (caught) {
    error = errorMessage(caught);
  }

  let exitIp: string | null = null;
  let exitCountry: string | null = null;
  if (alive) {
    try {
      const exitInfo = await exitIpFetcher(name);
      exitIp = nonEmptyString(exitInfo?.ip);
      exitCountry = nonEmptyString(exitInfo?.country);
    } catch {
      exitIp = null;
      exitCountry = null;
    }
  }

  return nodeProbeResultSchema.parse({
    name,
    alive,
    delayMs,
    exitIp,
    exitCountry,
    checkedAt: now().toISOString(),
    error
  });
}

export async function probeNodes(
  client: DelayProbeClient,
  names: readonly string[],
  options: ProbeNodesOptions = {}
): Promise<NodeProbeResult[]> {
  const testUrl = options.testUrl ?? "http://www.gstatic.com/generate_204";
  const timeoutMs = options.timeoutMs ?? 5000;
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, names.length));
  const exitIpFetcher = options.exitIpFetcher ?? defaultExitIpFetcher;
  const now = options.now ?? (() => new Date());
  const uniqueNames = [...new Set(names)];
  const results: NodeProbeResult[] = Array.from({ length: uniqueNames.length });
  let nextIndex = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= uniqueNames.length) {
        return;
      }
      const name = uniqueNames[index];
      if (name === undefined) {
        return;
      }
      results[index] = await probeOne(client, name, testUrl, timeoutMs, exitIpFetcher, now);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}
