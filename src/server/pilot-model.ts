import {
  aiExitIpDriftMessage,
  aiLockHasExitIpDrift,
  pilotPublicModelSchema,
  type PilotPublicModel,
  type PilotStore
} from "../shared/pilot";

export function toPublicPilotModel(store: PilotStore): PilotPublicModel {
  return pilotPublicModelSchema.parse({
    version: 1,
    importedAt: store.importedAt,
    config: {
      nodes: store.config.nodes.map((node) => ({
        id: node.id,
        name: node.name,
        type: node.type,
        server: node.server,
        port: node.port,
        role: node.role,
        enabled: node.enabled
      })),
      chains: store.config.chains,
      aiLock: store.config.aiLock,
      aiLockExitIpDriftMessage: aiLockHasExitIpDrift(store.config.aiLock) ? aiExitIpDriftMessage : null,
      dailyFailover: store.config.dailyFailover
    },
    unsupported: store.unsupported,
    statuses: store.statuses
  });
}
