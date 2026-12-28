import type { z } from "zod";
import type { ThemePreference } from "./theme";
import { isThemePreference } from "./theme";
import {
  apiProblemSchema,
  connectionsResponseSchema,
  controllerSettingsSchema,
  delayResponseSchema,
  healthResponseSchema,
  overviewResponseSchema,
  pilotClientHeaderName,
  pilotClientHeaderValue,
  proxiesResponseSchema,
  rulesResponseSchema,
  type ControllerSettings,
  type DelayResponse,
  type HealthResponse,
  type Mode,
  type ConnectionsResponse,
  type OverviewResponse,
  type ProxiesResponse,
  type RulesResponse
} from "../shared/control-plane";
import {
  applyResponseSchema,
  chainMutationResponseSchema,
  checkPilotNodesResponseSchema,
  cutoverStatusSchema,
  nodeMutationResponseSchema,
  pilotModelMutationResponseSchema,
  pilotPreviewResponseSchema,
  pilotRuntimeResponseSchema,
  pilotRuntimeSettingsResponseSchema,
  importClashResponseSchema,
  pilotModelResponseSchema,
  rollbackAvailabilityResponseSchema,
  rollbackPilotResponseSchema,
  simpleConnectionResponseSchema,
  type ApplyResponse,
  type ChainMutationResponse,
  type CheckPilotNodesResponse,
  type CreatePilotChainRequest,
  type CutoverStatus,
  type ImportClashResponse,
  type NodeMutationResponse,
  type PilotModelMutationResponse,
  type PilotModelResponse,
  type PilotPreviewResponse,
  type PilotRuntimeResponse,
  type PilotRuntimeSettingsResponse,
  type PreviewPilotRequest,
  type RollbackAvailabilityResponse,
  type RollbackPilotResponse,
  type SimpleConnectionResponse,
  type SimpleConnectRequestInput,
  type StartCutoverRequestInput,
  type UpdateAiLockRequest,
  type UpdateDailyFailoverRequest,
  type UpdatePilotChainRequest,
  type UpdatePilotNodeRequest,
  type UpdatePilotRuntimeSettingsRequest
} from "../shared/pilot";
import { isInterfaceMode, type InterfaceMode } from "../shared/simple-mode";

const storageKey = "stormpetrel.controller-settings";

export const defaultControllerSettings: ControllerSettings = {
  baseUrl: "http://127.0.0.1:9090"
};

export function normalizeControllerSettings(input: ControllerSettings): ControllerSettings {
  const parsed = controllerSettingsSchema.parse(input);
  const normalized: ControllerSettings = { baseUrl: parsed.baseUrl.trim() };
  if (parsed.secret !== undefined && parsed.secret !== "") {
    normalized.secret = parsed.secret;
  }
  return normalized;
}

export function loadControllerSettings(): ControllerSettings {
  const stored = window.localStorage.getItem(storageKey);
  if (stored === null) {
    return defaultControllerSettings;
  }
  try {
    return normalizeControllerSettings(controllerSettingsSchema.parse(JSON.parse(stored)));
  } catch {
    return defaultControllerSettings;
  }
}

export function hasStoredControllerSettings(): boolean {
  return window.localStorage.getItem(storageKey) !== null;
}

export function saveControllerSettings(settings: ControllerSettings): void {
  window.localStorage.setItem(storageKey, JSON.stringify(normalizeControllerSettings(settings)));
}

interface RequestOptions {
  readonly method?: string;
  readonly body?: unknown;
}

export class PilotApiError extends Error {
  public readonly status: number;

  public constructor(message: string, status: number) {
    super(message);
    this.name = "PilotApiError";
    this.status = status;
  }
}

export interface PilotClient {
  health(): Promise<HealthResponse>;
  pilotModel(): Promise<PilotModelResponse>;
  pilotRuntime(): Promise<PilotRuntimeResponse>;
  pilotSettings(): Promise<PilotRuntimeSettingsResponse>;
  updatePilotSettings(input: UpdatePilotRuntimeSettingsRequest): Promise<PilotRuntimeSettingsResponse>;
  importClash(path?: string): Promise<ImportClashResponse>;
  checkPilotNodes(nodeIds?: readonly string[]): Promise<CheckPilotNodesResponse>;
  createChain(input: CreatePilotChainRequest): Promise<ChainMutationResponse>;
  updateChain(chainId: string, input: UpdatePilotChainRequest): Promise<ChainMutationResponse>;
  deleteChain(chainId: string): Promise<PilotModelMutationResponse>;
  updateNode(nodeId: string, input: UpdatePilotNodeRequest): Promise<NodeMutationResponse>;
  updateAiLock(input: UpdateAiLockRequest): Promise<PilotModelMutationResponse>;
  updateDailyFailover(input: UpdateDailyFailoverRequest): Promise<PilotModelMutationResponse>;
  previewPilot(input?: PreviewPilotRequest): Promise<PilotPreviewResponse>;
  applyPilot(): Promise<ApplyResponse>;
  rollbackPilot(): Promise<RollbackPilotResponse>;
  rollbackStatus(): Promise<RollbackAvailabilityResponse>;
  cutoverStatus(): Promise<CutoverStatus>;
  startCutover(input?: StartCutoverRequestInput): Promise<CutoverStatus>;
  confirmCutover(): Promise<CutoverStatus>;
  rollbackCutover(): Promise<CutoverStatus>;
  simpleConnect(input?: SimpleConnectRequestInput): Promise<SimpleConnectionResponse>;
  simpleSelectNode(nodeId: string): Promise<SimpleConnectionResponse>;
  simpleDisconnect(): Promise<SimpleConnectionResponse>;
  overview(): Promise<OverviewResponse>;
  updateMode(mode: Mode): Promise<void>;
  proxies(): Promise<ProxiesResponse>;
  selectProxy(groupName: string, proxyName: string): Promise<void>;
  testDelay(name: string): Promise<DelayResponse>;
  rules(): Promise<RulesResponse>;
  setRuleDisabled(index: number, disabled: boolean): Promise<void>;
  connections(): Promise<ConnectionsResponse>;
  closeConnection(id: string): Promise<void>;
  closeAllConnections(): Promise<void>;
}

export function createPilotClient(settings: ControllerSettings): PilotClient {
  async function send(path: string, options: RequestOptions = {}): Promise<Response> {
    const headers = new Headers();
    headers.set(pilotClientHeaderName, pilotClientHeaderValue);
    headers.set("x-mihomo-url", settings.baseUrl);
    if (settings.secret !== undefined) {
      headers.set("x-mihomo-secret", settings.secret);
    }

    const init: RequestInit = {
      method: options.method ?? "GET",
      headers
    };
    if (options.body !== undefined) {
      headers.set("content-type", "application/json");
      init.body = JSON.stringify(options.body);
    }

    const response = await fetch(path, init);
    if (!response.ok) {
      let detail = `control plane returned HTTP ${response.status}`;
      try {
        const problem = apiProblemSchema.safeParse(await response.json());
        if (problem.success) {
          detail = problem.data.detail;
        }
      } catch {
        detail = `control plane returned HTTP ${response.status}`;
      }
      throw new PilotApiError(detail, response.status);
    }
    return response;
  }

  async function requestJson<T>(path: string, schema: z.ZodType<T>, options: RequestOptions = {}): Promise<T> {
    const response = await send(path, options);
    return schema.parse(await response.json());
  }

  async function requestVoid(path: string, options: RequestOptions = {}): Promise<void> {
    await send(path, options);
  }

  return {
    health: () => requestJson("/api/health", healthResponseSchema),
    pilotModel: () => requestJson("/api/pilot/model", pilotModelResponseSchema),
    pilotRuntime: () => requestJson("/api/pilot/runtime", pilotRuntimeResponseSchema),
    pilotSettings: () => requestJson("/api/pilot/settings", pilotRuntimeSettingsResponseSchema),
    updatePilotSettings: (input) => requestJson("/api/pilot/settings", pilotRuntimeSettingsResponseSchema, {
      method: "PATCH",
      body: input
    }),
    importClash: (path) => requestJson("/api/pilot/import", importClashResponseSchema, {
      method: "POST",
      body: path === undefined ? {} : { path }
    }),
    checkPilotNodes: (nodeIds) => requestJson("/api/pilot/status/check", checkPilotNodesResponseSchema, {
      method: "POST",
      body: nodeIds === undefined ? {} : { nodeIds: [...nodeIds] }
    }),
    createChain: (input) => requestJson("/api/pilot/chains", chainMutationResponseSchema, {
      method: "POST",
      body: input
    }),
    updateChain: (chainId, input) => requestJson(`/api/pilot/chains/${encodeURIComponent(chainId)}`, chainMutationResponseSchema, {
      method: "PATCH",
      body: input
    }),
    deleteChain: (chainId) => requestJson(`/api/pilot/chains/${encodeURIComponent(chainId)}`, pilotModelMutationResponseSchema, {
      method: "DELETE"
    }),
    updateNode: (nodeId, input) => requestJson(`/api/pilot/nodes/${encodeURIComponent(nodeId)}`, nodeMutationResponseSchema, {
      method: "PATCH",
      body: input
    }),
    updateAiLock: (input) => requestJson("/api/pilot/ai-lock", pilotModelMutationResponseSchema, {
      method: "PATCH",
      body: input
    }),
    updateDailyFailover: (input) => requestJson("/api/pilot/daily-failover", pilotModelMutationResponseSchema, {
      method: "PATCH",
      body: input
    }),
    previewPilot: (input) => requestJson("/api/pilot/preview", pilotPreviewResponseSchema, {
      method: "POST",
      body: input ?? {}
    }),
    applyPilot: () => requestJson("/api/pilot/apply", applyResponseSchema, {
      method: "POST",
      body: {}
    }),
    rollbackPilot: () => requestJson("/api/pilot/rollback", rollbackPilotResponseSchema, {
      method: "POST",
      body: {}
    }),
    rollbackStatus: () => requestJson("/api/pilot/rollback/status", rollbackAvailabilityResponseSchema),
    cutoverStatus: () => requestJson("/api/cutover/status", cutoverStatusSchema),
    startCutover: (input) => requestJson("/api/cutover/start", cutoverStatusSchema, {
      method: "POST",
      body: input ?? {}
    }),
    confirmCutover: () => requestJson("/api/cutover/confirm", cutoverStatusSchema, { method: "POST", body: {} }),
    rollbackCutover: () => requestJson("/api/cutover/rollback", cutoverStatusSchema, { method: "POST", body: {} }),
    simpleConnect: (input) => requestJson("/api/pilot/simple/connect", simpleConnectionResponseSchema, {
      method: "POST",
      body: input ?? {}
    }),
    simpleSelectNode: (nodeId) => requestJson("/api/pilot/simple/select", simpleConnectionResponseSchema, {
      method: "POST",
      body: { nodeId }
    }),
    simpleDisconnect: () => requestJson("/api/pilot/simple/disconnect", simpleConnectionResponseSchema, {
      method: "POST",
      body: {}
    }),
    overview: () => requestJson("/api/overview", overviewResponseSchema),
    updateMode: (mode) => requestVoid("/api/config/mode", { method: "PATCH", body: { mode } }),
    proxies: () => requestJson("/api/proxies", proxiesResponseSchema),
    selectProxy: (groupName, proxyName) => requestVoid(`/api/proxies/${encodeURIComponent(groupName)}/select`, {
      method: "PUT",
      body: { name: proxyName }
    }),
    testDelay: (name) => requestJson(`/api/proxies/${encodeURIComponent(name)}/delay`, delayResponseSchema),
    rules: () => requestJson("/api/rules", rulesResponseSchema),
    setRuleDisabled: (index, disabled) => requestVoid("/api/rules", { method: "PATCH", body: { index, disabled } }),
    connections: () => requestJson("/api/connections", connectionsResponseSchema),
    closeConnection: (id) => requestVoid(`/api/connections/${encodeURIComponent(id)}`, { method: "DELETE" }),
    closeAllConnections: () => requestVoid("/api/connections", { method: "DELETE" })
  };
}

const interfaceModeStorageKey = "stormpetrel.interface-mode";

export interface KeyValueStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
}

export function loadInterfaceMode(storage: KeyValueStorage = window.localStorage): InterfaceMode {
  const stored = storage.getItem(interfaceModeStorageKey);
  return isInterfaceMode(stored) ? stored : "simple";
}

export function saveInterfaceMode(mode: InterfaceMode, storage: KeyValueStorage = window.localStorage): void {
  storage.setItem(interfaceModeStorageKey, mode);
}

const themeStorageKey = "stormpetrel-theme";

export function loadThemePreference(): ThemePreference {
  const stored = window.localStorage.getItem(themeStorageKey);
  return isThemePreference(stored) ? stored : "system";
}

export function saveThemePreference(preference: ThemePreference): void {
  window.localStorage.setItem(themeStorageKey, preference);
}
