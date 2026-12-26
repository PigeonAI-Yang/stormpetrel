import { z } from "zod";
import {
  connectionEntrySchema,
  modeSchema,
  proxyEntrySchema,
  ruleEntrySchema,
  type ConnectionEntry,
  type ConnectionsResponse,
  type Mode,
  type ProxyEntry,
  type RuleEntry
} from "../shared/control-plane";
import { UpstreamError, errorMessage } from "./errors";
import type { ControllerTarget } from "./target";

const versionSchema = z.object({
  meta: z.boolean(),
  version: z.string().min(1)
});
export type MihomoVersion = z.infer<typeof versionSchema>;

const configSchema = z.object({
  mode: modeSchema,
  "log-level": z.string().default("info"),
  "mixed-port": z.number().int().nullable().default(null),
  "allow-lan": z.boolean().default(false)
});
export type MihomoConfig = z.infer<typeof configSchema>;

const upstreamHistorySchema = z.object({
  time: z.string(),
  delay: z.number().int().nonnegative()
});

const upstreamProxySchema = z.object({
  name: z.string().min(1),
  type: z.string().min(1),
  udp: z.boolean(),
  alive: z.boolean(),
  history: z.array(upstreamHistorySchema),
  now: z.string().optional(),
  all: z.array(z.string()).optional(),
  hidden: z.boolean().optional(),
  icon: z.string().optional(),
  "provider-name": z.string().optional()
});
type UpstreamProxy = z.infer<typeof upstreamProxySchema>;

const upstreamProxiesSchema = z.object({
  proxies: z.record(z.string(), upstreamProxySchema)
});

const upstreamRuleExtraSchema = z.object({
  disabled: z.boolean().optional(),
  hitCount: z.number().int().nonnegative().optional(),
  hitAt: z.union([z.string(), z.number()]).optional(),
  missCount: z.number().int().nonnegative().optional(),
  missAt: z.union([z.string(), z.number()]).optional()
});

const upstreamRuleSchema = z.object({
  index: z.number().int().nonnegative(),
  type: z.string().min(1),
  payload: z.string(),
  proxy: z.string().min(1),
  size: z.number().int().default(-1),
  extra: upstreamRuleExtraSchema.optional()
});

const upstreamRulesSchema = z.object({
  rules: z.array(upstreamRuleSchema)
});

const portValueSchema = z.union([z.string(), z.number()]).transform((value) => String(value));

const upstreamConnectionMetadataSchema = z.object({
  network: z.string().optional(),
  type: z.string().optional(),
  sourceIP: z.string().optional(),
  sourcePort: portValueSchema.optional(),
  destinationIP: z.string().optional(),
  destinationPort: portValueSchema.optional(),
  host: z.string().optional(),
  process: z.string().optional(),
  processPath: z.string().optional(),
  sniffHost: z.string().optional()
});

const upstreamConnectionSchema = z.object({
  id: z.union([z.string().min(1), z.number().int()]).transform((value) => String(value)),
  metadata: upstreamConnectionMetadataSchema.default({}),
  upload: z.number().nonnegative(),
  download: z.number().nonnegative(),
  start: z.string(),
  chains: z.array(z.string()).default([]),
  providerChains: z.array(z.string()).default([]),
  rule: z.string().default(""),
  rulePayload: z.string().default("")
});

const upstreamConnectionsSchema = z.object({
  downloadTotal: z.number().nonnegative(),
  uploadTotal: z.number().nonnegative(),
  memory: z.number().nonnegative(),
  connections: z.array(upstreamConnectionSchema)
});

const delaySchema = z.object({
  delay: z.number().int().nonnegative()
});

export type FetchLike = (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>;

function parseUpstream<T>(schema: z.ZodType<T>, payload: unknown, label: string): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new UpstreamError(`mihomo returned malformed ${label} data`);
  }
  return parsed.data;
}

function toProxyEntry(proxy: UpstreamProxy): ProxyEntry {
  return proxyEntrySchema.parse({
    name: proxy.name,
    type: proxy.type,
    udp: proxy.udp,
    alive: proxy.alive,
    history: proxy.history,
    ...(proxy.now === undefined ? {} : { now: proxy.now }),
    ...(proxy.all === undefined ? {} : { all: proxy.all }),
    ...(proxy.hidden === undefined ? {} : { hidden: proxy.hidden }),
    ...(proxy.icon === undefined ? {} : { icon: proxy.icon }),
    ...(proxy["provider-name"] === undefined ? {} : { providerName: proxy["provider-name"] })
  });
}

export interface MihomoClientOptions {
  readonly fetcher?: FetchLike;
  readonly timeoutMs?: number;
}

export class MihomoClient {
  private readonly target: ControllerTarget;
  private readonly fetcher: FetchLike;
  private readonly timeoutMs: number;

  public constructor(target: ControllerTarget, options: MihomoClientOptions = {}) {
    this.target = target;
    this.fetcher = options.fetcher ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  private async request(
    path: string,
    options: { method?: string; body?: unknown; query?: Record<string, string | number | undefined> } = {}
  ): Promise<unknown> {
    const url = new URL(`${this.target.baseUrl}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }

    const headers = new Headers({ accept: "application/json" });
    if (this.target.secret !== undefined) {
      headers.set("authorization", `Bearer ${this.target.secret}`);
    }

    const init: RequestInit = {
      method: options.method ?? "GET",
      headers,
      signal: AbortSignal.timeout(this.timeoutMs)
    };
    if (options.body !== undefined) {
      headers.set("content-type", "application/json");
      init.body = JSON.stringify(options.body);
    }

    let response: Response;
    try {
      response = await this.fetcher(url, init);
    } catch (error) {
      throw new UpstreamError(`mihomo controller is unreachable: ${errorMessage(error)}`);
    }

    if (!response.ok) {
      throw new UpstreamError(`mihomo controller rejected the request with HTTP ${response.status}`, response.status);
    }
    if (response.status === 204) {
      return undefined;
    }

    const text = await response.text();
    if (text === "") {
      return undefined;
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new UpstreamError("mihomo returned non-JSON data");
    }
  }

  private async json<T>(
    path: string,
    schema: z.ZodType<T>,
    label: string,
    options: { method?: string; body?: unknown; query?: Record<string, string | number | undefined> } = {}
  ): Promise<T> {
    return parseUpstream(schema, await this.request(path, options), label);
  }

  public version(): Promise<MihomoVersion> {
    return this.json("/version", versionSchema, "version");
  }

  public configs(): Promise<MihomoConfig> {
    return this.json("/configs", configSchema, "configuration");
  }

  public async proxies(): Promise<ProxyEntry[]> {
    const payload = await this.json("/proxies", upstreamProxiesSchema, "proxy");
    return Object.values(payload.proxies).map(toProxyEntry);
  }

  public async rules(): Promise<RuleEntry[]> {
    const payload = await this.json("/rules", upstreamRulesSchema, "rule");
    return payload.rules.map((rule) => ruleEntrySchema.parse(rule));
  }

  public async connections(): Promise<ConnectionsResponse> {
    const payload = await this.json("/connections", upstreamConnectionsSchema, "connection");
    const connections: ConnectionEntry[] = payload.connections.map((connection) => connectionEntrySchema.parse(connection));
    return {
      downloadTotal: payload.downloadTotal,
      uploadTotal: payload.uploadTotal,
      memory: payload.memory,
      connections
    };
  }

  public async selectProxy(groupName: string, proxyName: string): Promise<void> {
    await this.request(`/proxies/${encodeURIComponent(groupName)}`, {
      method: "PUT",
      body: { name: proxyName }
    });
  }

  public async testDelay(name: string, testUrl: string, timeoutMs: number): Promise<number> {
    const payload = await this.json(`/proxies/${encodeURIComponent(name)}/delay`, delaySchema, "delay", {
      query: { url: testUrl, timeout: timeoutMs }
    });
    return payload.delay;
  }

  public async setRuleDisabled(index: number, disabled: boolean): Promise<void> {
    await this.request("/rules/disable", {
      method: "PATCH",
      body: { [String(index)]: disabled }
    });
  }

  public async closeConnection(id: string): Promise<void> {
    await this.request(`/connections/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  public async closeAllConnections(): Promise<void> {
    await this.request("/connections", { method: "DELETE" });
  }

  public async updateMode(mode: Mode): Promise<void> {
    await this.request("/configs", { method: "PATCH", body: { mode } });
  }

  public async reloadConfig(configPath: string, force = true): Promise<void> {
    await this.request("/configs", {
      method: "PUT",
      query: { force: force ? "true" : "false" },
      body: { path: configPath }
    });
  }
}
