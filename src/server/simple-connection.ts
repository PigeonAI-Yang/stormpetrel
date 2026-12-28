import { compilePilotConfig } from "../core/compiler";
import {
  fastestSimpleNodeId,
  isSimpleConnectableNode
} from "../shared/simple-mode";
import type {
  CutoverStatus,
  PilotRuntimeResponse,
  PilotStore
} from "../shared/pilot";
import { errorMessage } from "./errors";
import { loadPilotStore, savePilotStore } from "./pilot-store";
import type { PilotRuntimeService } from "./runtime";
import type { PilotCutoverService } from "./cutover";

export interface SimpleConnectionServiceDependencies {
  readonly runtimeService: PilotRuntimeService;
  readonly cutoverService: PilotCutoverService;
  readonly pilotStorePath: string;
}

export interface SimpleConnectionSnapshot {
  readonly store: PilotStore;
  readonly runtime: PilotRuntimeResponse;
  readonly cutover: CutoverStatus;
}

function connectionFailure(): Error {
  return new Error("连接没有成功，已恢复之前状态。请刷新节点或换一个节点再试");
}

export class SimpleConnectionService {
  private readonly runtimeService: PilotRuntimeService;
  private readonly cutoverService: PilotCutoverService;
  private readonly pilotStorePath: string;

  public constructor(dependencies: SimpleConnectionServiceDependencies) {
    this.runtimeService = dependencies.runtimeService;
    this.cutoverService = dependencies.cutoverService;
    this.pilotStorePath = dependencies.pilotStorePath;
  }

  private async requireStore(): Promise<PilotStore> {
    const store = await loadPilotStore(this.pilotStorePath);
    if (store === null) {
      throw new Error("还没有导入配置，请先导入 Clash Verge 配置");
    }
    return store;
  }

  private async saveSelectedNode(store: PilotStore, nodeId: string): Promise<PilotStore> {
    const node = store.config.nodes.find((candidate) => candidate.id === nodeId);
    if (node === undefined) {
      throw new Error("这个节点不在已导入的列表里，请刷新后再试");
    }
    if (!isSimpleConnectableNode(node)) {
      throw new Error("这个节点现在不能作为出口，请换一个节点");
    }
    const candidate = {
      ...store.config,
      dailyFailover: {
        ...store.config.dailyFailover,
        primaryId: node.id,
        backupIds: store.config.dailyFailover.backupIds.filter((backupId) => backupId !== node.id)
      }
    };
    compilePilotConfig(candidate);
    return savePilotStore(this.pilotStorePath, { ...store, config: candidate });
  }

  private async applyIfManaged(store: PilotStore): Promise<void> {
    if ((await this.runtimeService.managedTarget()) === null) {
      return;
    }
    const settings = await this.runtimeService.getSettings();
    const compiled = compilePilotConfig(store.config, { tun: settings.tun });
    const applied = await this.runtimeService.applyManagedConfig(compiled.yaml);
    if (!applied.applied) {
      throw new Error(applied.diagnostics[0]?.message ?? "节点切换没有生效，请再试一次");
    }
  }

  private async snapshot(store: PilotStore): Promise<SimpleConnectionSnapshot> {
    return {
      store,
      runtime: await this.runtimeService.runtimeResponse(),
      cutover: this.cutoverService.getStatus()
    };
  }

  public async selectNode(nodeId: string): Promise<SimpleConnectionSnapshot> {
    const store = await this.requireStore();
    const selected = await this.saveSelectedNode(store, nodeId);
    await this.applyIfManaged(selected);
    return this.snapshot(selected);
  }

  public async connect(nodeId?: string): Promise<SimpleConnectionSnapshot> {
    const store = await this.requireStore();
    const targetNodeId = nodeId ?? fastestSimpleNodeId(store.config.nodes, store.statuses);
    if (targetNodeId === null) {
      throw new Error("还没有测到能用的节点，请先点“刷新”");
    }
    const selected = await this.saveSelectedNode(store, targetNodeId);

    let settings = await this.runtimeService.getSettings();
    if (!settings.managedMode) {
      try {
        await this.runtimeService.updateSettings({ managedMode: true });
      } catch (error) {
        throw new Error(`连接没有成功：${errorMessage(error)}`);
      }
    }

    settings = await this.runtimeService.getSettings();
    if (settings.tun.enabled) {
      await this.applyIfManaged(selected);
    } else {
      try {
        await this.cutoverService.start({ timeoutSec: 30, autoConfirm: true });
      } catch {
        throw connectionFailure();
      }
      if (!(await this.runtimeService.getSettings()).tun.enabled) {
        throw connectionFailure();
      }
    }
    return this.snapshot(selected);
  }

  public async disconnect(): Promise<SimpleConnectionSnapshot> {
    const store = await this.requireStore();
    const settings = await this.runtimeService.getSettings();
    if (settings.tun.enabled || settings.systemProxy) {
      try {
        await this.runtimeService.updateSettings({
          systemProxy: false,
          tun: { ...settings.tun, enabled: false }
        });
      } catch {
        throw new Error("断开没有完成，请再试一次");
      }
    }
    return this.snapshot(store);
  }
}
