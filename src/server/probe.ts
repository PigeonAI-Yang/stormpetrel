import net from "node:net";
import tls from "node:tls";
import { exitIpProbeGroupName, exitIpProbeHost } from "../core/compiler";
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

export interface ExitIpProbeController {
  configs(): Promise<{ readonly "mixed-port": number | null }>;
  proxies(): Promise<readonly { readonly name: string; readonly now?: string | undefined }[]>;
  selectProxy(groupName: string, proxyName: string): Promise<void>;
}

export interface HttpProxyExitIpQueryOptions {
  readonly proxyHost: string;
  readonly proxyPort: number;
  readonly timeoutMs?: number;
}

export type HttpProxyExitIpQuery = (options: HttpProxyExitIpQueryOptions) => Promise<ExitIpInfo | null>;

export interface MixedPortExitIpFetcherOptions {
  readonly proxyHost?: string;
  readonly timeoutMs?: number;
  readonly query?: HttpProxyExitIpQuery;
}

const exitIpProbePort = 443;
const exitIpProbePath = "/json/";
const defaultProbeTimeoutMs = 4500;

function nonEmptyString(value: string | null | undefined): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") {
      return value.trim();
    }
  }
  return null;
}

function connectTunnel(proxyHost: string, proxyPort: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxyHost, port: proxyPort });
    let response = Buffer.alloc(0);
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off("connect", onConnect);
      socket.off("data", onData);
      socket.off("error", onError);
    };
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(socket);
    };
    const onConnect = (): void => {
      socket.write(
        `CONNECT ${exitIpProbeHost}:${String(exitIpProbePort)} HTTP/1.1\r\n` +
        `Host: ${exitIpProbeHost}:${String(exitIpProbePort)}\r\n` +
        "User-Agent: stormpetrel-exit-probe/1\r\n" +
        "Proxy-Connection: keep-alive\r\n\r\n"
      );
    };
    const onData = (chunk: Buffer): void => {
      response = Buffer.concat([response, chunk]);
      const headerEnd = response.indexOf("\r\n\r\n");
      if (headerEnd < 0) {
        if (response.length > 8192) {
          fail(new Error("HTTP proxy CONNECT response header is too large"));
        }
        return;
      }
      const statusLine = response.subarray(0, headerEnd).toString("latin1").split("\r\n")[0];
      if (statusLine === undefined || !/^HTTP\/1\.[01] 200(?:\s|$)/.test(statusLine)) {
        fail(new Error(`HTTP proxy CONNECT failed: ${statusLine ?? "empty response"}`));
        return;
      }
      finish();
    };
    const onError = (error: Error): void => {
      fail(error);
    };
    const timer = setTimeout(() => {
      fail(new Error(`HTTP proxy CONNECT timed out after ${String(timeoutMs)}ms`));
    }, timeoutMs);

    socket.once("connect", onConnect);
    socket.on("data", onData);
    socket.once("error", onError);
  });
}

function connectTls(socket: net.Socket, timeoutMs: number): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect({ socket, servername: exitIpProbeHost });
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      tlsSocket.off("secureConnect", onSecureConnect);
      tlsSocket.off("error", onError);
    };
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      tlsSocket.destroy();
      reject(error);
    };
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(tlsSocket);
    };
    const onSecureConnect = (): void => {
      finish();
    };
    const onError = (error: Error): void => {
      fail(error);
    };
    const timer = setTimeout(() => {
      fail(new Error(`TLS connection to ${exitIpProbeHost} timed out after ${String(timeoutMs)}ms`));
    }, timeoutMs);

    tlsSocket.once("secureConnect", onSecureConnect);
    tlsSocket.once("error", onError);
  });
}

function readBody(socket: tls.TLSSocket, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("close", onClose);
      socket.off("error", onError);
    };
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    };
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      finish();
    };
    const onClose = (): void => {
      finish();
    };
    const onError = (error: Error): void => {
      fail(error);
    };
    const timer = setTimeout(() => {
      fail(new Error(`exit IP probe response timed out after ${String(timeoutMs)}ms`));
    }, timeoutMs);

    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.once("close", onClose);
    socket.once("error", onError);
    socket.write(
      `GET ${exitIpProbePath} HTTP/1.1\r\n` +
      `Host: ${exitIpProbeHost}\r\n` +
      "User-Agent: stormpetrel-exit-probe/1\r\n" +
      "Accept: application/json\r\n" +
      "Connection: close\r\n\r\n"
    );
  });
}

function decodeChunkedBody(body: Buffer): Buffer {
  const chunks: Buffer[] = [];
  let offset = 0;
  for (;;) {
    const lineEnd = body.indexOf("\r\n", offset);
    if (lineEnd < 0) {
      throw new Error("malformed chunked HTTP response");
    }
    const sizeText = body.subarray(offset, lineEnd).toString("ascii").split(";")[0]?.trim() ?? "";
    const size = Number.parseInt(sizeText, 16);
    if (!Number.isInteger(size) || size < 0) {
      throw new Error("malformed chunk size in HTTP response");
    }
    offset = lineEnd + 2;
    if (size === 0) {
      return Buffer.concat(chunks);
    }
    if (offset + size + 2 > body.length) {
      throw new Error("truncated chunked HTTP response");
    }
    chunks.push(body.subarray(offset, offset + size));
    offset += size + 2;
  }
}

function parseExitIpResponse(raw: Buffer): ExitIpInfo | null {
  const headerEnd = raw.indexOf("\r\n\r\n");
  if (headerEnd < 0) {
    throw new Error("exit IP probe returned an incomplete HTTP response");
  }
  const headerText = raw.subarray(0, headerEnd).toString("latin1");
  const lines = headerText.split("\r\n");
  const statusLine = lines[0];
  if (statusLine === undefined) {
    throw new Error("exit IP probe returned an empty HTTP status line");
  }
  const statusCode = Number.parseInt(statusLine.split(/\s+/)[1] ?? "", 10);
  if (statusCode !== 200) {
    throw new Error(`exit IP probe endpoint rejected the request with HTTP ${String(statusCode)}`);
  }

  const headers = new Map<string, string>();
  for (const line of lines.slice(1)) {
    const separator = line.indexOf(":");
    if (separator > 0) {
      headers.set(line.slice(0, separator).trim().toLowerCase(), line.slice(separator + 1).trim());
    }
  }
  const encodedBody = raw.subarray(headerEnd + 4);
  const body = headers.get("transfer-encoding")?.toLowerCase().includes("chunked") === true
    ? decodeChunkedBody(encodedBody)
    : encodedBody;

  let payload: unknown;
  try {
    payload = JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    throw new Error("exit IP probe endpoint returned non-JSON data");
  }
  if (!isRecord(payload)) {
    return null;
  }
  const ip = stringField(payload, ["ip", "query"]);
  const country = stringField(payload, ["country_code", "countryCode", "country"]);
  return ip === null ? null : { ip, country };
}

export async function queryExitIpThroughHttpProxy(options: HttpProxyExitIpQueryOptions): Promise<ExitIpInfo | null> {
  const timeoutMs = options.timeoutMs ?? defaultProbeTimeoutMs;
  const tunnel = await connectTunnel(options.proxyHost, options.proxyPort, timeoutMs);
  let socket: tls.TLSSocket | null = null;
  try {
    socket = await connectTls(tunnel, timeoutMs);
    return parseExitIpResponse(await readBody(socket, timeoutMs));
  } finally {
    socket?.destroy();
    if (!tunnel.destroyed) {
      tunnel.destroy();
    }
  }
}

export function createMixedPortExitIpFetcher(
  controller: ExitIpProbeController,
  options: MixedPortExitIpFetcherOptions = {}
): ExitIpFetcher {
  const proxyHost = options.proxyHost ?? "127.0.0.1";
  const timeoutMs = options.timeoutMs ?? defaultProbeTimeoutMs;
  const query = options.query ?? queryExitIpThroughHttpProxy;
  let queue: Promise<unknown> = Promise.resolve();

  return async (proxyName) => {
    const probe = async (): Promise<ExitIpInfo | null> => {
      const config = await controller.configs();
      const mixedPort = config["mixed-port"];
      if (mixedPort === null || !Number.isInteger(mixedPort) || mixedPort < 1 || mixedPort > 65535) {
        return null;
      }
      const probeGroup = (await controller.proxies()).find((proxy) => proxy.name === exitIpProbeGroupName);
      if (probeGroup === undefined) {
        return null;
      }

      const previousSelection = probeGroup.now;
      await controller.selectProxy(exitIpProbeGroupName, proxyName);
      try {
        return await query({ proxyHost, proxyPort: mixedPort, timeoutMs });
      } finally {
        if (previousSelection !== undefined && previousSelection !== proxyName) {
          await controller.selectProxy(exitIpProbeGroupName, previousSelection).catch(() => undefined);
        }
      }
    };

    const result = queue.then(probe);
    queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  };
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
  const exitIpFetcher = options.exitIpFetcher ?? (async () => {
    await Promise.resolve();
    return null;
  });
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
