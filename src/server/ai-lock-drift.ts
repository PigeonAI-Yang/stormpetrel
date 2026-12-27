import {
  aiLockHasExitIpDrift,
  type AiLockPolicy,
  type NodeProbeResult
} from "../shared/pilot";

export interface AiLockExitIpReconciliation {
  readonly aiLock: AiLockPolicy;
  readonly changed: boolean;
  readonly driftActivated: boolean;
  readonly driftCleared: boolean;
}

function sameNullable(left: string | null, right: string | null): boolean {
  return left === right;
}

export function reconcileAiLockExitIp(
  aiLock: AiLockPolicy,
  targetStatus: NodeProbeResult | undefined,
  checkedAt: string
): AiLockExitIpReconciliation {
  if (targetStatus === undefined || !targetStatus.alive || targetStatus.exitIp === null) {
    return { aiLock, changed: false, driftActivated: false, driftCleared: false };
  }

  if (aiLock.pinnedExitIp === null) {
    return {
      aiLock: {
        ...aiLock,
        pinnedExitIp: targetStatus.exitIp,
        pinnedExitCountry: targetStatus.exitCountry,
        pinnedAt: checkedAt,
        driftedExitIp: null,
        driftedExitCountry: null,
        driftDetectedAt: null
      },
      changed: true,
      driftActivated: false,
      driftCleared: aiLockHasExitIpDrift(aiLock)
    };
  }

  if (aiLock.pinnedExitIp === targetStatus.exitIp) {
    if (aiLock.driftedExitIp === null && sameNullable(aiLock.pinnedExitCountry, targetStatus.exitCountry)) {
      return { aiLock, changed: false, driftActivated: false, driftCleared: false };
    }
    return {
      aiLock: {
        ...aiLock,
        pinnedExitCountry: targetStatus.exitCountry,
        driftedExitIp: null,
        driftedExitCountry: null,
        driftDetectedAt: null
      },
      changed: true,
      driftActivated: false,
      driftCleared: aiLockHasExitIpDrift(aiLock)
    };
  }

  const unchanged = aiLock.driftedExitIp === targetStatus.exitIp
    && sameNullable(aiLock.driftedExitCountry, targetStatus.exitCountry)
    && aiLock.driftDetectedAt !== null;
  if (unchanged) {
    return { aiLock, changed: false, driftActivated: false, driftCleared: false };
  }
  return {
    aiLock: {
      ...aiLock,
      driftedExitIp: targetStatus.exitIp,
      driftedExitCountry: targetStatus.exitCountry,
      driftDetectedAt: checkedAt
    },
    changed: true,
    driftActivated: true,
    driftCleared: false
  };
}

export function repinAiLockExitIp(
  aiLock: AiLockPolicy,
  targetStatus: NodeProbeResult | undefined,
  pinnedAt: string
): AiLockPolicy | null {
  if (targetStatus === undefined || !targetStatus.alive || targetStatus.exitIp === null) {
    return null;
  }
  return {
    ...aiLock,
    pinnedExitIp: targetStatus.exitIp,
    pinnedExitCountry: targetStatus.exitCountry,
    pinnedAt,
    driftedExitIp: null,
    driftedExitCountry: null,
    driftDetectedAt: null
  };
}

export function resetAiLockExitIpPin(aiLock: AiLockPolicy): AiLockPolicy {
  return {
    ...aiLock,
    pinnedExitIp: null,
    pinnedExitCountry: null,
    pinnedAt: null,
    driftedExitIp: null,
    driftedExitCountry: null,
    driftDetectedAt: null
  };
}
