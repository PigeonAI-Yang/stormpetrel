import { Hono } from "hono";
import type { Context } from "hono";
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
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
  pilotClientHeaderValue,
  pilotControlTokenHeaderName
} from "../shared/control-plane";
import {
  applyPilotRequestSchema,
  applyResponseSchema,
  chainMutationResponseSchema,
  checkPilotNodesRequestSchema,
  checkPilotNodesResponseSchema,
  compileResponseSchema,
  createPilotChainRequestSchema,
  cutoverStatusSchema,
  importClashRequestSchema,
  importClashResponseSchema,
  nodeMutationResponseSchema,
  pilotConfigSchema,
  pilotModelMutationResponseSchema,
  pilotModelResponseSchema,
  pilotPreviewResponseSchema,
  previewPilotRequestSchema,
  probeNodesRequestSchema,
  probeNodesResponseSchema,
  rollbackAvailabilityResponseSchema,
  rollbackPilotRequestSchema,
  rollbackPilotResponseSchema,
  simpleConnectionResponseSchema,
  simpleConnectRequestSchema,
  simpleSelectNodeRequestSchema,
  startCutoverRequestSchema,
  updateAiLockRequestSchema,
  updateDailyFailoverRequestSchema,
  updatePilotChainRequestSchema,
  updatePilotNodeRequestSchema,
  updatePilotRuntimeSettingsRequestSchema,
  validateResponseSchema,
  pilotRuntimeResponseSchema,
  pilotRuntimeSettingsResponseSchema,
  type PilotChain,
  type PilotConfig,
  type PilotStore,
  type SimpleConnectionResponse
} from "../shared/pilot";
import { compilePilotConfig, PilotConfigError } from "../core/compiler";
import { createPilotPreview } from "./preview";
import { PilotCutoverService } from "./cutover";
import { ClashImportFormatError, importClashProfile } from "../core/import-clash";
import { resolveClashProfile, type ClashProfileResolver } from "./clash-profile";
import { HttpInputError, UpstreamError, errorMessage } from "./errors";
import { MihomoClient, type FetchLike } from "./mihomo";
import { toPublicPilotModel } from "./pilot-model";
import { defaultPilotStorePath, loadPilotStore, savePilotStore } from "./pilot-store";
import { createMixedPortExitIpFetcher, probeNodes, type ExitIpFetcher } from "./probe";
import { reconcileAiLockExitIp, repinAiLockExitIp, resetAiLockExitIpPin } from "./ai-lock-drift";
import {
  applyConfigYaml,
  defaultPilotConfigPath,
  rollbackConfigFile,
  validateConfigYaml,
  type ConfigReloader,
  type CoreTestRunner
} from "./reload";
import { targetFromHeaders, type ControllerTarget } from "./target";
import { PilotRuntimeService } from "./runtime";
import { SimpleConnectionService, type SimpleConnectionSnapshot } from "./simple-connection";
import {
  controlTokenFromEnv,
  defaultControlPlaneTokenPath,
  loadOrCreateControlToken,
  tokenMatches
} from "./control-plane-token";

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
  readonly controlToken?: string;
  readonly controlTokenPath?: string;
  readonly cutoverService?: PilotCutoverService;
  readonly simpleConnectionService?: SimpleConnectionService;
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
  const cutoverService = dependencies.cutoverService ?? new PilotCutoverService({
    runtimeService,
    pilotStorePath,
    ...(dependencies.pilotCoreTestRunner === undefined ? {} : { testRunner: dependencies.pilotCoreTestRunner })
  });
  const simpleConnectionService = dependencies.simpleConnectionService ?? new SimpleConnectionService({
    runtimeService,
    cutoverService,
    pilotStorePath
  });
  let controlTokenPromise: Promise<string> | undefined;
  function controlPlaneToken(): Promise<string> {
    if (dependencies.controlToken !== undefined) {
      return Promise.resolve(dependencies.controlToken);
    }
    controlTokenPromise ??= Promise.resolve().then(() => {
      const fromEnvironment = controlTokenFromEnv();
      if (fromEnvironment !== null) {
        return fromEnvironment;
      }
      return loadOrCreateControlToken(dependencies.controlTokenPath ?? defaultControlPlaneTokenPath(pilotStorePath));
    });
    return controlTokenPromise;
  }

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

  let sharedManagedExitIpFetcher: ExitIpFetcher | null = null;
  async function exitIpFetcherFor(client: MihomoClient): Promise<ExitIpFetcher | undefined> {
    if (dependencies.probeExitIpFetcher !== undefined) {
      return dependencies.probeExitIpFetcher;
    }
    if ((await runtimeService.managedTarget()) === null) {
      return undefined;
    }
    sharedManagedExitIpFetcher ??= createMixedPortExitIpFetcher(client);
    return sharedManagedExitIpFetcher;
  }

  async function requirePilotStore(): Promise<PilotStore> {
    const store = await loadPilotStore(pilotStorePath);
    if (store === null) {
      throw new HttpInputError("还没有导入机器，请先导入 Clash 配置");
    }
    return store;
  }

  async function saveValidatedConfig(store: PilotStore, config: PilotConfig): Promise<PilotStore> {
    compilePilotConfig(config);
    return savePilotStore(pilotStorePath, { ...store, config });
  }

  function simpleConnectionPayload(snapshot: SimpleConnectionSnapshot): SimpleConnectionResponse {
    const selectedNode = snapshot.store.config.nodes.find((node) => node.id === snapshot.store.config.dailyFailover.primaryId) ?? null;
    return {
      connected: snapshot.runtime.settings.tun.enabled && snapshot.runtime.supervisor.running,
      selectedNodeId: selectedNode?.id ?? null,
      selectedNodeName: selectedNode?.name ?? null,
      model: toPublicPilotModel(snapshot.store),
      runtime: snapshot.runtime,
      cutover: snapshot.cutover
    };
  }

  function automaticChainName(config: PilotConfig, relayName: string | null, landingName: string): string {
    const usedNames = new Set([
      ...config.nodes.map((node) => node.name),
      ...config.chains.map((chain) => chain.name)
    ]);
    const base = `${relayName ?? "直连"} → ${landingName}`.slice(0, 220);
    if (!usedNames.has(base)) {
      return base;
    }
    for (let suffix = 2; suffix < 1000; suffix += 1) {
      const candidate = `${base}（${suffix}）`.slice(0, 256);
      if (!usedNames.has(candidate)) {
        return candidate;
      }
    }
    throw new HttpInputError("无法自动分配唯一的链路名称");
  }

  function withEndpointRoles(config: PilotConfig, chain: PilotChain): PilotConfig {
    return {
      ...config,
      nodes: config.nodes.map((node) => {
        if (node.id === chain.relayNodeId) {
          return { ...node, role: "relay" };
        }
        if (node.id === chain.landingNodeId) {
          return { ...node, role: "landing" };
        }
        return node;
      })
    };
  }

  function repairPolicyTargets(config: PilotConfig, preferredChainId: string): PilotConfig {
    const validTargets = new Set([
      ...config.nodes.filter((node) => node.enabled && node.role !== "relay").map((node) => node.id),
      ...config.chains.filter((chain) => chain.enabled).map((chain) => chain.id)
    ]);
    const aiTargetId = validTargets.has(config.aiLock.targetId) ? config.aiLock.targetId : preferredChainId;
    const primaryId = validTargets.has(config.dailyFailover.primaryId) ? config.dailyFailover.primaryId : preferredChainId;
    const backupIds: string[] = [];
    for (const backupId of config.dailyFailover.backupIds) {
      const repaired = validTargets.has(backupId) ? backupId : preferredChainId;
      if (repaired !== primaryId && validTargets.has(repaired) && !backupIds.includes(repaired)) {
        backupIds.push(repaired);
      }
    }
    return {
      ...config,
      aiLock: { ...config.aiLock, targetId: aiTargetId },
      dailyFailover: { ...config.dailyFailover, primaryId, backupIds }
    };
  }

  function aiLockExitNodeId(config: PilotConfig): string | null {
    const directNode = config.nodes.find((node) => node.id === config.aiLock.targetId);
    if (directNode !== undefined) {
      return directNode.id;
    }
    return config.chains.find((chain) => chain.id === config.aiLock.targetId)?.landingNodeId ?? null;
  }

  function mergeAiLock(store: PilotStore, body: {
    readonly enabled?: boolean | undefined;
    readonly targetId?: string | undefined;
    readonly domains?: readonly string[] | undefined;
    readonly confirmRepin?: boolean | undefined;
  }): PilotConfig {
    let aiLock = { ...store.config.aiLock };
    const targetChanged = body.targetId !== undefined && body.targetId !== aiLock.targetId;
    if (body.enabled !== undefined) {
      aiLock.enabled = body.enabled;
    }
    if (body.targetId !== undefined) {
      aiLock.targetId = body.targetId;
    }
    if (body.domains !== undefined) {
      aiLock.domains = [...body.domains];
    }
    if (targetChanged || body.enabled === false) {
      aiLock = resetAiLockExitIpPin(aiLock);
    }
    const candidate = { ...store.config, aiLock };
    if (body.confirmRepin === true) {
      const exitNodeId = aiLockExitNodeId(candidate);
      const repinned = repinAiLockExitIp(
        aiLock,
        exitNodeId === null ? undefined : store.statuses[exitNodeId],
        now().toISOString()
      );
      if (repinned === null) {
        throw new HttpInputError("当前还没有测到锁定目标的有效出口 IP，请先运行节点检查，再确认重新锁定");
      }
      aiLock = repinned;
      candidate.aiLock = repinned;
    }
    return candidate;
  }

  function mergeDailyFailover(store: PilotStore, body: {
    readonly primaryId?: string | undefined;
    readonly backupIds?: readonly string[] | undefined;
    readonly healthCheckUrl?: string | undefined;
    readonly intervalSec?: number | undefined;
    readonly toleranceMs?: number | undefined;
  }): PilotConfig {
    const dailyFailover = { ...store.config.dailyFailover };
    if (body.primaryId !== undefined) {
      dailyFailover.primaryId = body.primaryId;
    }
    if (body.backupIds !== undefined) {
      dailyFailover.backupIds = [...body.backupIds];
    }
    if (body.healthCheckUrl !== undefined) {
      dailyFailover.healthCheckUrl = body.healthCheckUrl;
    }
    if (body.intervalSec !== undefined) {
      dailyFailover.intervalSec = body.intervalSec;
    }
    if (body.toleranceMs !== undefined) {
      dailyFailover.toleranceMs = body.toleranceMs;
    }
    return { ...store.config, dailyFailover };
  }

  async function readConfigIfExists(filePath: string): Promise<string> {
    try {
      return await readFile(filePath, "utf8");
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
        return "";
      }
      throw error;
    }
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


  async function cutoverResult(action: () => Promise<unknown>): Promise<unknown> {
    try {
      return await action();
    } catch (error) {
      throw new HttpInputError(errorMessage(error));
    }
  }

  app.get("/api/desktop/ping", async (context) => {
    const expectedToken = await controlPlaneToken();
    if (!tokenMatches(expectedToken, context.req.header(pilotControlTokenHeaderName))) {
      return problemResponse(403, "untrusted loopback client", "桌面控制面探测必须携带本机控制令牌");
    }
    return jsonResponse(desktopPingResponseSchema, { application: "stormpetrel", protocol: 1 });
  });

  app.get("/api/cutover/status", () => {
    return jsonResponse(cutoverStatusSchema, cutoverService.getStatus());
  });

  app.post("/api/cutover/start", async (context) => {
    const input = await parseJsonBody(context, startCutoverRequestSchema);
    const status = await cutoverResult(() => cutoverService.start(input));
    return jsonResponse(cutoverStatusSchema, status);
  });

  app.post("/api/cutover/confirm", async () => {
    const status = await cutoverResult(() => cutoverService.confirm());
    return jsonResponse(cutoverStatusSchema, status);
  });

  app.post("/api/cutover/rollback", async () => {
    const status = await cutoverResult(() => cutoverService.rollback());
    return jsonResponse(cutoverStatusSchema, status);
  });

  app.get("/api/pilot/runtime", async (context) => {
    const runtime = await runtimeService.runtimeResponse();
    const watchedGroups = new Set(["AI-LOCK", "DAILY-AUTO", "PROXY"]);
    let proxyGroups: { name: string; now: string | null; alive: boolean | null }[] = [];
    try {
      const proxies = await (await clientFor(context)).proxies();
      proxyGroups = proxies
        .filter((proxy) => watchedGroups.has(proxy.name))
        .map((proxy) => ({
          name: proxy.name,
          now: proxy.now ?? null,
          alive: proxy.history.length === 0 ? null : proxy.alive
        }));
    } catch {
      proxyGroups = [];
    }
    return jsonResponse(pilotRuntimeResponseSchema, { ...runtime, proxyGroups });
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

  app.post("/api/pilot/simple/connect", async (context) => {
    const body = await parseJsonBody(context, simpleConnectRequestSchema);
    try {
      const snapshot = await simpleConnectionService.connect(body.nodeId);
      return jsonResponse(simpleConnectionResponseSchema, simpleConnectionPayload(snapshot));
    } catch (error) {
      throw new HttpInputError(errorMessage(error));
    }
  });

  app.post("/api/pilot/simple/select", async (context) => {
    const body = await parseJsonBody(context, simpleSelectNodeRequestSchema);
    try {
      const snapshot = await simpleConnectionService.selectNode(body.nodeId);
      return jsonResponse(simpleConnectionResponseSchema, simpleConnectionPayload(snapshot));
    } catch (error) {
      throw new HttpInputError(errorMessage(error));
    }
  });

  app.post("/api/pilot/simple/disconnect", async () => {
    try {
      const snapshot = await simpleConnectionService.disconnect();
      return jsonResponse(simpleConnectionResponseSchema, simpleConnectionPayload(snapshot));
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

  app.post("/api/pilot/chains", async (context) => {
    const body = await parseJsonBody(context, createPilotChainRequestSchema);
    const store = await requirePilotStore();
    const landing = store.config.nodes.find((node) => node.id === body.landingNodeId);
    if (landing === undefined) {
      throw new HttpInputError("落地机不在已导入的模型中");
    }
    const relay = body.relayNodeId === undefined
      ? undefined
      : store.config.nodes.find((node) => node.id === body.relayNodeId);
    if (body.relayNodeId !== undefined && relay === undefined) {
      throw new HttpInputError("中转机不在已导入的模型中");
    }

    const chain: PilotChain = {
      id: `chain-${randomUUID()}`,
      name: body.name ?? automaticChainName(store.config, relay?.name ?? null, landing.name),
      landingNodeId: body.landingNodeId,
      enabled: body.enabled,
      ...(body.relayNodeId === undefined ? {} : { relayNodeId: body.relayNodeId })
    };
    const configWithRoles = withEndpointRoles(store.config, chain);
    const candidate = repairPolicyTargets({ ...configWithRoles, chains: [...configWithRoles.chains, chain] }, chain.id);
    const saved = await saveValidatedConfig(store, candidate);
    return jsonResponse(chainMutationResponseSchema, {
      chain,
      model: toPublicPilotModel(saved)
    });
  });

  app.patch("/api/pilot/chains/:id", async (context) => {
    const body = await parseJsonBody(context, updatePilotChainRequestSchema);
    const store = await requirePilotStore();
    const chainId = context.req.param("id");
    const existing = store.config.chains.find((chain) => chain.id === chainId);
    if (existing === undefined) {
      throw new HttpInputError("要修改的链路不存在");
    }
    const updated: PilotChain = { ...existing };
    if (body.name !== undefined) {
      updated.name = body.name;
    }
    if (body.relayNodeId !== undefined) {
      if (body.relayNodeId === null) {
        delete updated.relayNodeId;
      } else {
        updated.relayNodeId = body.relayNodeId;
      }
    }
    if (body.landingNodeId !== undefined) {
      updated.landingNodeId = body.landingNodeId;
    }
    if (body.enabled !== undefined) {
      updated.enabled = body.enabled;
    }

    const configWithRoles = withEndpointRoles(store.config, updated);
    const candidate = repairPolicyTargets({
      ...configWithRoles,
      chains: configWithRoles.chains.map((chain) => chain.id === chainId ? updated : chain)
    }, updated.id);
    const saved = await saveValidatedConfig(store, candidate);
    return jsonResponse(chainMutationResponseSchema, {
      chain: updated,
      model: toPublicPilotModel(saved)
    });
  });

  app.delete("/api/pilot/chains/:id", async (context) => {
    const store = await requirePilotStore();
    const chainId = context.req.param("id");
    if (!store.config.chains.some((chain) => chain.id === chainId)) {
      throw new HttpInputError("要删除的链路不存在");
    }
    const candidate = {
      ...store.config,
      chains: store.config.chains.filter((chain) => chain.id !== chainId)
    };
    const saved = await saveValidatedConfig(store, candidate);
    return jsonResponse(pilotModelMutationResponseSchema, { model: toPublicPilotModel(saved) });
  });

  app.patch("/api/pilot/nodes/:id", async (context) => {
    const body = await parseJsonBody(context, updatePilotNodeRequestSchema);
    const store = await requirePilotStore();
    const nodeId = context.req.param("id");
    if (!store.config.nodes.some((node) => node.id === nodeId)) {
      throw new HttpInputError("要修改的机器不存在");
    }
    const candidate = {
      ...store.config,
      nodes: store.config.nodes.map((node) => {
        if (node.id !== nodeId) {
          return node;
        }
        return {
          ...node,
          role: body.role ?? node.role,
          enabled: body.enabled ?? node.enabled
        };
      })
    };
    const saved = await saveValidatedConfig(store, candidate);
    const model = toPublicPilotModel(saved);
    const node = model.config.nodes.find((candidateNode) => candidateNode.id === nodeId);
    if (node === undefined) {
      throw new Error("internal mutation invariant violated: updated node missing from public model");
    }
    return jsonResponse(nodeMutationResponseSchema, { node, model });
  });

  app.patch("/api/pilot/ai-lock", async (context) => {
    const body = await parseJsonBody(context, updateAiLockRequestSchema);
    const store = await requirePilotStore();
    const saved = await saveValidatedConfig(store, mergeAiLock(store, body));
    return jsonResponse(pilotModelMutationResponseSchema, { model: toPublicPilotModel(saved) });
  });

  app.patch("/api/pilot/daily-failover", async (context) => {
    const body = await parseJsonBody(context, updateDailyFailoverRequestSchema);
    const store = await requirePilotStore();
    const saved = await saveValidatedConfig(store, mergeDailyFailover(store, body));
    return jsonResponse(pilotModelMutationResponseSchema, { model: toPublicPilotModel(saved) });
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
    const aiExitNodeId = store.config.aiLock.enabled ? aiLockExitNodeId(store.config) : null;
    if (aiExitNodeId !== null && !nodesToCheck.some((node) => node.id === aiExitNodeId)) {
      const aiExitNode = nodesById.get(aiExitNodeId);
      if (aiExitNode !== undefined) {
        nodesToCheck.push(aiExitNode);
      }
    }
    if (nodesToCheck.length === 0) {
      throw new HttpInputError("已导入的模型中没有机器可检查");
    }

    const client = await clientFor(context);
    const exitIpFetcher = await exitIpFetcherFor(client);
    const results = await probeNodes(client, nodesToCheck.map((node) => node.name), {
      testUrl: "http://www.gstatic.com/generate_204",
      timeoutMs: body.timeoutMs,
      concurrency: dependencies.probeConcurrency ?? 4,
      ...(exitIpFetcher === undefined ? {} : { exitIpFetcher }),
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

    let config = store.config;
    let driftRoutingChanged = false;
    if (aiExitNodeId !== null) {
      const reconciliation = reconcileAiLockExitIp(config.aiLock, statuses[aiExitNodeId], now().toISOString());
      if (reconciliation.changed) {
        config = { ...config, aiLock: reconciliation.aiLock };
        driftRoutingChanged = reconciliation.driftActivated || reconciliation.driftCleared;
      }
    }

    const saved = await savePilotStore(pilotStorePath, { ...store, config, statuses });
    if (driftRoutingChanged && (await runtimeService.managedTarget()) !== null) {
      await runtimeService.applyManagedConfig(compilePilotConfig(saved.config, { tun: (await runtimeService.getSettings()).tun }).yaml);
    }
    return jsonResponse(checkPilotNodesResponseSchema, {
      results,
      model: toPublicPilotModel(saved)
    });
  });

  app.post("/api/pilot/preview", async (context) => {
    const body = await parseJsonBody(context, previewPilotRequestSchema);
    let config: PilotConfig;
    if (body.config !== undefined) {
      config = body.config;
    } else {
      const store = await requirePilotStore();
      config = { ...store.config };
      if (body.chains !== undefined) {
        config = { ...config, chains: body.chains };
      }
      if (body.aiLock !== undefined) {
        config = { ...config, aiLock: body.aiLock };
      }
      if (body.dailyFailover !== undefined) {
        config = { ...config, dailyFailover: body.dailyFailover };
      }
    }

    const managed = (await runtimeService.managedTarget()) !== null;
    const unmanagedTargetPath = body.targetPath ?? dependencies.pilotConfigPath ?? defaultPilotConfigPath();
    const baselinePath = managed
      ? runtimeService.kernelSupervisor.status().activeConfigPath
      : unmanagedTargetPath;
    const baselineYaml = await readConfigIfExists(baselinePath);
    const preview = await createPilotPreview(config, {
      ...(dependencies.pilotCoreTestRunner === undefined ? {} : { testRunner: dependencies.pilotCoreTestRunner }),
      baselineYaml,
      tun: (await runtimeService.getSettings()).tun
    });
    return jsonResponse(pilotPreviewResponseSchema, preview);
  });

  app.get("/api/pilot/rollback/status", async () => {
    const managed = (await runtimeService.managedTarget()) !== null;
    if (managed) {
      const supervisor = runtimeService.kernelSupervisor.status();
      return jsonResponse(rollbackAvailabilityResponseSchema, {
        available: supervisor.lastKnownGoodUpdatedAt !== null,
        managedMode: true,
        backupPath: supervisor.lastKnownGoodUpdatedAt === null ? null : supervisor.lastKnownGoodPath,
        updatedAt: supervisor.lastKnownGoodUpdatedAt
      });
    }

    const backupPath = `${dependencies.pilotConfigPath ?? defaultPilotConfigPath()}.bak`;
    try {
      const backupStat = await stat(backupPath);
      return jsonResponse(rollbackAvailabilityResponseSchema, {
        available: backupStat.isFile(),
        managedMode: false,
        backupPath: backupStat.isFile() ? backupPath : null,
        updatedAt: backupStat.isFile() ? backupStat.mtime.toISOString() : null
      });
    } catch {
      return jsonResponse(rollbackAvailabilityResponseSchema, {
        available: false,
        managedMode: false,
        backupPath: null,
        updatedAt: null
      });
    }
  });

  app.post("/api/pilot/rollback", async (context) => {
    const body = await parseJsonBody(context, rollbackPilotRequestSchema);
    const execution = (await runtimeService.managedTarget()) !== null
      ? await runtimeService.rollbackManagedConfig()
      : await rollbackConfigFile(body.targetPath ?? dependencies.pilotConfigPath ?? defaultPilotConfigPath(), {
        ...(dependencies.pilotCoreTestRunner === undefined ? {} : { testRunner: dependencies.pilotCoreTestRunner }),
        reloader: dependencies.pilotReloader ?? (async (configPath: string) => {
          await (await clientFor(context)).reloadConfig(configPath, true);
        })
      });
    return jsonResponse(rollbackPilotResponseSchema, {
      ...execution,
      runtime: await runtimeService.runtimeResponse()
    });
  });

  app.post("/api/pilot/compile", async (context) => {
    const config = await parseJsonBody(context, pilotConfigSchema);
    return jsonResponse(compileResponseSchema, compilePilotConfig(config, { tun: (await runtimeService.getSettings()).tun }));
  });

  app.post("/api/pilot/validate", async (context) => {
    const config = await parseJsonBody(context, pilotConfigSchema);
    const compiled = compilePilotConfig(config, { tun: (await runtimeService.getSettings()).tun });
    const validation = await validateConfigYaml(compiled.yaml, {
      ...(dependencies.pilotCoreTestRunner === undefined ? {} : { testRunner: dependencies.pilotCoreTestRunner })
    });
    return jsonResponse(validateResponseSchema, validation);
  });

  app.post("/api/pilot/apply", async (context) => {
    const body = await parseJsonBody(context, applyPilotRequestSchema);
    const config = body.config ?? (await requirePilotStore()).config;
    const compiled = compilePilotConfig(config, { tun: (await runtimeService.getSettings()).tun });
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
    const client = await clientFor(context);
    const exitIpFetcher = await exitIpFetcherFor(client);
    const results = await probeNodes(client, body.names, {
      testUrl: body.url,
      timeoutMs: body.timeoutMs,
      concurrency: dependencies.probeConcurrency ?? 4,
      ...(exitIpFetcher === undefined ? {} : { exitIpFetcher }),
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
