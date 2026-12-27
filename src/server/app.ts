import { Hono } from "hono";
import type { Context } from "hono";
import type { z } from "zod";
import {
  connectionsResponseSchema,
  desktopPingResponseSchema,
  healthResponseSchema,
  overviewResponseSchema,
  proxiesResponseSchema,
  rulesResponseSchema,
  selectProxyRequestSchema,
  setRuleStateRequestSchema,
  updateModeRequestSchema,
  delayResponseSchema,
  type ConnectionsResponse,
  type HealthResponse,
  type OverviewResponse,
  type ProxiesResponse,
  type RulesResponse,
  type DelayResponse,
  pilotClientHeaderName,
  pilotClientHeaderValue
} from "../shared/control-plane";
import {
  applyPilotRequestSchema,
  applyResponseSchema,
  checkPilotNodesRequestSchema,
  checkPilotNodesResponseSchema,
  compileResponseSchema,
  importClashRequestSchema,
  importClashResponseSchema,
  pilotConfigSchema,
  pilotModelResponseSchema,
  probeNodesRequestSchema,
  probeNodesResponseSchema,
  validateResponseSchema,
  pilotRuntimeResponseSchema,
  pilotRuntimeSettingsResponseSchema,
  updatePilotRuntimeSettingsRequestSchema,
  type PilotStore
} from "../shared/pilot";
import { compilePilotConfig, PilotConfigError } from "../core/compiler";
import { ClashImportFormatError, importClashProfile } from "../core/import-clash";
import { resolveClashProfile, type ClashProfileResolver } from "./clash-profile";
import { HttpInputError, UpstreamError, errorMessage } from "./errors";
import { MihomoClient, type FetchLike } from "./mihomo";
import { toPublicPilotModel } from "./pilot-model";
import { defaultPilotStorePath, loadPilotStore, savePilotStore } from "./pilot-store";
import { probeNodes, type ExitIpFetcher } from "./probe";
import {
  applyConfigYaml,
  defaultPilotConfigPath,
  validateConfigYaml,
  type ConfigReloader,
  type CoreTestRunner
} from "./reload";
import { targetFromHeaders, type ControllerTarget } from "./target";
import { PilotRuntimeService } from "./runtime";

export interface AppDependencies {
  readonly fetcher?: FetchLike;
  readonly defaultBaseUrl?: string;
  readonly defaultSecret?: string;
  readonly now?: () => Date;
  readonly pilotCoreTestRunner?: CoreTestRunner;
  readonly pilotReloader?: ConfigReloader;
  readonly pilotConfigPath?: string;
  readonly probeExitIpFetcher?: ExitIpFetcher;
  readonly probeConcurrency?: number;
  readonly pilotStorePath?: string;
  readonly clashProfileResolver?: ClashProfileResolver;
  readonly runtimeService?: PilotRuntimeService;
}

function problemResponse(status: number, title: string, detail: string): Response {
  return new Response(JSON.stringify({ type: "about:blank", title, status, detail }), {
    status,
    headers: { "content-type": "application/problem+json" }
  });
}

function jsonResponse<T>(schema: z.ZodType<T>, value: T): Response {
  return new Response(JSON.stringify(schema.parse(value)), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

async function parseJsonBody<T>(context: Context, schema: z.ZodType<T>): Promise<T> {
  let payload: unknown;
  try {
    payload = await context.req.json();
  } catch {
    throw new HttpInputError("request body must be valid JSON");
  }
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new HttpInputError("request body does not match the API contract");
  }
  return parsed.data;
}

function parseDelayQuery(context: Context): { url: string; timeoutMs: number } {
  const rawUrl = context.req.query("url") ?? "http://www.gstatic.com/generate_204";
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HttpInputError("delay test url must be a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new HttpInputError("delay test url must use http or https");
  }

  const rawTimeout = context.req.query("timeout") ?? "5000";
  const timeoutMs = Number.parseInt(rawTimeout, 10);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) {
    throw new HttpInputError("delay test timeout must be an integer from 100 to 30000 milliseconds");
  }
  return { url: url.toString(), timeoutMs };
}

function isGroup(proxy: { type: string }): boolean {
  return proxy.type === "Selector" || proxy.type === "URLTest" || proxy.type === "Fallback" || proxy.type === "LoadBalance" || proxy.type === "Relay";
}

function sortProxies(proxies: ProxiesResponse["proxies"]): ProxiesResponse["proxies"] {
  return [...proxies].sort((left, right) => {
    const groupOrder = Number(isGroup(right)) - Number(isGroup(left));
    return groupOrder === 0 ? left.name.localeCompare(right.name) : groupOrder;
  });
}

export function createApp(dependencies: AppDependencies = {}): Hono {
  const app = new Hono();
  const defaultBaseUrl = dependencies.defaultBaseUrl ?? process.env.MIHOMO_CONTROLLER_URL ?? "http://127.0.0.1:9090";
  const defaultSecret = dependencies.defaultSecret ?? process.env.MIHOMO_SECRET;
  const now = dependencies.now ?? (() => new Date());
  const pilotStorePath = dependencies.pilotStorePath ?? defaultPilotStorePath();
  const clashProfileResolver = dependencies.clashProfileResolver ?? resolveClashProfile;
  const runtimeService = dependencies.runtimeService ?? new PilotRuntimeService({ pilotStorePath });

  async function targetFor(context: Context): Promise<ControllerTarget> {
    const managedTarget = await runtimeService.managedTarget();
    if (managedTarget !== null) {
      return managedTarget;
    }
    const defaults: { baseUrl: string; secret?: string } = { baseUrl: defaultBaseUrl };
    if (defaultSecret !== undefined && defaultSecret !== "") {
      defaults.secret = defaultSecret;
    }
    return targetFromHeaders(context.req.raw.headers, defaults);
  }

  async function clientFor(context: Context): Promise<MihomoClient> {
    const target = await targetFor(context);
    if (dependencies.fetcher !== undefined) {
      return new MihomoClient(target, { fetcher: dependencies.fetcher });
    }
    return new MihomoClient(target, {});
  }

  app.onError((error) => {
    if (error instanceof HttpInputError) {
      return problemResponse(error.status, "invalid request", error.message);
    }
    if (error instanceof PilotConfigError) {
      return problemResponse(400, "invalid pilot config", error.issues.join("; "));
    }
    if (error instanceof ClashImportFormatError) {
      return problemResponse(400, "invalid clash profile", error.message);
    }
    if (error instanceof UpstreamError) {
      const status = error.upstreamStatus === 404 ? 404 : 502;
      return problemResponse(status, "mihomo upstream failure", error.message);
    }
    return problemResponse(500, "internal control-plane failure", errorMessage(error));
  });

  app.use("/api/*", async (context, next) => {
    if (context.req.header(pilotClientHeaderName) !== pilotClientHeaderValue) {
      return problemResponse(403, "untrusted client", "API requests must originate from the Stormpetrel web shell");
    }
    await next();
    return undefined;
  });

  app.get("/api/desktop/ping", () => {
    return jsonResponse(desktopPingResponseSchema, { application: "stormpetrel", protocol: 1 });
  });

  app.get("/api/pilot/runtime", async () => {
    return jsonResponse(pilotRuntimeResponseSchema, await runtimeService.runtimeResponse());
  });

  app.get("/api/pilot/settings", async () => {
    return jsonResponse(pilotRuntimeSettingsResponseSchema, await runtimeService.settingsResponse());
  });

  app.patch("/api/pilot/settings", async (context) => {
    const body = await parseJsonBody(context, updatePilotRuntimeSettingsRequestSchema);
    try {
      return jsonResponse(pilotRuntimeSettingsResponseSchema, await runtimeService.updateSettings(body));
    } catch (error) {
      throw new HttpInputError(errorMessage(error));
    }
  });

  app.post("/api/pilot/shutdown", async () => {
    try {
      await runtimeService.shutdown();
    } catch (error) {
      throw new HttpInputError(errorMessage(error));
    }
    return new Response(null, { status: 204 });
  });

  app.get("/api/health", async (context) => {
    let target: ControllerTarget;
    try {
      target = await targetFor(context);
    } catch (error) {
      const payload: HealthResponse = {
        serverTime: now().toISOString(),
        controller: { connected: false, error: errorMessage(error) }
      };
      return jsonResponse(healthResponseSchema, payload);
    }

    const client = dependencies.fetcher === undefined
      ? new MihomoClient(target)
      : new MihomoClient(target, { fetcher: dependencies.fetcher });

    try {
      const [version, config] = await Promise.all([client.version(), client.configs()]);
      const payload: HealthResponse = {
        serverTime: now().toISOString(),
        controller: {
          connected: true,
          version: version.version,
          meta: version.meta,
          mode: config.mode
        }
      };
      return jsonResponse(healthResponseSchema, payload);
    } catch (error) {
      const payload: HealthResponse = {
        serverTime: now().toISOString(),
        controller: { connected: false, error: errorMessage(error) }
      };
      return jsonResponse(healthResponseSchema, payload);
    }
  });

  app.get("/api/pilot/model", async () => {
    const store = await loadPilotStore(pilotStorePath);
    return jsonResponse(pilotModelResponseSchema, {
      model: store === null ? null : toPublicPilotModel(store)
    });
  });

  app.post("/api/pilot/import", async (context) => {
    const body = await parseJsonBody(context, importClashRequestSchema);
    const source = await clashProfileResolver(body.path);
    const imported = importClashProfile(source.yaml);
    const previous = await loadPilotStore(pilotStorePath);
    const statuses: PilotStore["statuses"] = {};
    if (previous !== null) {
      for (const node of imported.config.nodes) {
        const priorStatus = previous.statuses[node.id];
        if (priorStatus !== undefined) {
          statuses[node.id] = priorStatus;
        }
      }
    }

    const store = await savePilotStore(pilotStorePath, {
      version: 1,
      importedAt: now().toISOString(),
      sourcePath: source.path,
      config: imported.config,
      unsupported: imported.unsupported,
      statuses
    });
    return jsonResponse(importClashResponseSchema, {
      importedNodeCount: store.config.nodes.length,
      importedChainCount: store.config.chains.length,
      unsupportedCount: store.unsupported.length,
      unsupported: store.unsupported,
      model: toPublicPilotModel(store)
    });
  });

  app.post("/api/pilot/status/check", async (context) => {
    const body = await parseJsonBody(context, checkPilotNodesRequestSchema);
    const store = await loadPilotStore(pilotStorePath);
    if (store === null) {
      throw new HttpInputError("还没有导入机器，请先导入 Clash 配置");
    }

    const nodesById = new Map(store.config.nodes.map((node) => [node.id, node]));
    let nodesToCheck = store.config.nodes;
    if (body.nodeIds !== undefined) {
      nodesToCheck = [];
      for (const nodeId of body.nodeIds) {
        const node = nodesById.get(nodeId);
        if (node === undefined) {
          throw new HttpInputError("请求检查的机器不在已导入的模型中");
        }
        nodesToCheck.push(node);
      }
    }
    if (nodesToCheck.length === 0) {
      throw new HttpInputError("已导入的模型中没有机器可检查");
    }

    const results = await probeNodes(await clientFor(context), nodesToCheck.map((node) => node.name), {
      testUrl: "http://www.gstatic.com/generate_204",
      timeoutMs: body.timeoutMs,
      concurrency: dependencies.probeConcurrency ?? 4,
      ...(dependencies.probeExitIpFetcher === undefined ? {} : { exitIpFetcher: dependencies.probeExitIpFetcher }),
      now
    });
    const resultsByName = new Map(results.map((result) => [result.name, result]));
    const statuses: PilotStore["statuses"] = { ...store.statuses };
    for (const node of nodesToCheck) {
      const result = resultsByName.get(node.name);
      if (result !== undefined) {
        statuses[node.id] = result;
      }
    }

    const saved = await savePilotStore(pilotStorePath, { ...store, statuses });
    return jsonResponse(checkPilotNodesResponseSchema, {
      results,
      model: toPublicPilotModel(saved)
    });
  });

  app.post("/api/pilot/compile", async (context) => {
    const config = await parseJsonBody(context, pilotConfigSchema);
    return jsonResponse(compileResponseSchema, compilePilotConfig(config));
  });

  app.post("/api/pilot/validate", async (context) => {
    const config = await parseJsonBody(context, pilotConfigSchema);
    const compiled = compilePilotConfig(config);
    const validation = await validateConfigYaml(compiled.yaml, {
      ...(dependencies.pilotCoreTestRunner === undefined ? {} : { testRunner: dependencies.pilotCoreTestRunner })
    });
    return jsonResponse(validateResponseSchema, validation);
  });

  app.post("/api/pilot/apply", async (context) => {
    const body = await parseJsonBody(context, applyPilotRequestSchema);
    const compiled = compilePilotConfig(body.config);
    if ((await runtimeService.managedTarget()) !== null) {
      const applied = await runtimeService.applyManagedConfig(compiled.yaml);
      return jsonResponse(applyResponseSchema, applied);
    }
    const targetPath = body.targetPath ?? dependencies.pilotConfigPath ?? defaultPilotConfigPath();
    const reloader = dependencies.pilotReloader ?? (async (configPath: string) => {
      await (await clientFor(context)).reloadConfig(configPath, true);
    });
    const applied = await applyConfigYaml(compiled.yaml, targetPath, {
      ...(dependencies.pilotCoreTestRunner === undefined ? {} : { testRunner: dependencies.pilotCoreTestRunner }),
      reloader
    });
    return jsonResponse(applyResponseSchema, applied);
  });

  app.post("/api/pilot/probe", async (context) => {
    const body = await parseJsonBody(context, probeNodesRequestSchema);
    const results = await probeNodes(await clientFor(context), body.names, {
      testUrl: body.url,
      timeoutMs: body.timeoutMs,
      concurrency: dependencies.probeConcurrency ?? 4,
      ...(dependencies.probeExitIpFetcher === undefined ? {} : { exitIpFetcher: dependencies.probeExitIpFetcher }),
      now
    });
    return jsonResponse(probeNodesResponseSchema, { results });
  });

  app.get("/api/overview", async (context) => {
    const client = await clientFor(context);
    const [version, config, connections] = await Promise.all([client.version(), client.configs(), client.connections()]);
    const payload: OverviewResponse = {
      version: version.version,
      meta: version.meta,
      mode: config.mode,
      logLevel: config["log-level"],
      mixedPort: config["mixed-port"],
      allowLan: config["allow-lan"],
      activeConnections: connections.connections.length,
      uploadTotal: connections.uploadTotal,
      downloadTotal: connections.downloadTotal,
      memory: connections.memory
    };
    return jsonResponse(overviewResponseSchema, payload);
  });

  app.patch("/api/config/mode", async (context) => {
    const body = await parseJsonBody(context, updateModeRequestSchema);
    await (await clientFor(context)).updateMode(body.mode);
    return new Response(null, { status: 204 });
  });

  app.get("/api/proxies", async (context) => {
    const payload: ProxiesResponse = { proxies: sortProxies(await (await clientFor(context)).proxies()) };
    return jsonResponse(proxiesResponseSchema, payload);
  });

  app.put("/api/proxies/:name/select", async (context) => {
    const body = await parseJsonBody(context, selectProxyRequestSchema);
    await (await clientFor(context)).selectProxy(context.req.param("name"), body.name);
    return new Response(null, { status: 204 });
  });

  app.get("/api/proxies/:name/delay", async (context) => {
    const query = parseDelayQuery(context);
    const name = context.req.param("name");
    const delay = await (await clientFor(context)).testDelay(name, query.url, query.timeoutMs);
    const payload: DelayResponse = { name, delay, url: query.url, timeoutMs: query.timeoutMs };
    return jsonResponse(delayResponseSchema, payload);
  });

  app.get("/api/rules", async (context) => {
    const payload: RulesResponse = { rules: await (await clientFor(context)).rules() };
    return jsonResponse(rulesResponseSchema, payload);
  });

  app.patch("/api/rules", async (context) => {
    const body = await parseJsonBody(context, setRuleStateRequestSchema);
    await (await clientFor(context)).setRuleDisabled(body.index, body.disabled);
    return new Response(null, { status: 204 });
  });

  app.get("/api/connections", async (context) => {
    const payload: ConnectionsResponse = await (await clientFor(context)).connections();
    return jsonResponse(connectionsResponseSchema, payload);
  });

  app.delete("/api/connections/:id", async (context) => {
    await (await clientFor(context)).closeConnection(context.req.param("id"));
    return new Response(null, { status: 204 });
  });

  app.delete("/api/connections", async (context) => {
    await (await clientFor(context)).closeAllConnections();
    return new Response(null, { status: 204 });
  });

  return app;
}
