use crate::daemon::model::{ai_lock_has_exit_ip_drift, AiLockPolicy, NodeProbeResult};

pub struct AiLockExitIpReconciliation {
    pub ai_lock: AiLockPolicy,
    pub changed: bool,
    pub drift_activated: bool,
    pub drift_cleared: bool,
}

pub fn reconcile_ai_lock_exit_ip(
    ai_lock: &AiLockPolicy,
    target_status: Option<&NodeProbeResult>,
    checked_at: &str,
) -> AiLockExitIpReconciliation {
    let Some(status) = target_status else {
        return unchanged(ai_lock);
    };
    if !status.alive || status.exit_ip.is_none() {
        return unchanged(ai_lock);
    }
    let exit_ip = status.exit_ip.clone().unwrap_or_default();
    let exit_country = status.exit_country.clone();

    if ai_lock.pinned_exit_ip.is_none() {
        let mut next = ai_lock.clone();
        next.pinned_exit_ip = Some(exit_ip);
        next.pinned_exit_country = exit_country;
        next.pinned_at = Some(checked_at.to_string());
        next.drifted_exit_ip = None;
        next.drifted_exit_country = None;
        next.drift_detected_at = None;
        return AiLockExitIpReconciliation {
            drift_cleared: ai_lock_has_exit_ip_drift(ai_lock),
            ai_lock: next,
            changed: true,
            drift_activated: false,
        };
    }

    if ai_lock.pinned_exit_ip.as_deref() == Some(exit_ip.as_str()) {
        if ai_lock.drifted_exit_ip.is_none() && ai_lock.pinned_exit_country == exit_country {
            return unchanged(ai_lock);
        }
        let mut next = ai_lock.clone();
        next.pinned_exit_country = exit_country;
        next.drifted_exit_ip = None;
        next.drifted_exit_country = None;
        next.drift_detected_at = None;
        return AiLockExitIpReconciliation {
            drift_cleared: ai_lock_has_exit_ip_drift(ai_lock),
            ai_lock: next,
            changed: true,
            drift_activated: false,
        };
    }

    let unchanged_drift = ai_lock.drifted_exit_ip.as_deref() == Some(exit_ip.as_str())
        && ai_lock.drifted_exit_country == exit_country
        && ai_lock.drift_detected_at.is_some();
    if unchanged_drift {
        return unchanged(ai_lock);
    }
    let mut next = ai_lock.clone();
    next.drifted_exit_ip = Some(exit_ip);
    next.drifted_exit_country = exit_country;
    next.drift_detected_at = Some(checked_at.to_string());
    AiLockExitIpReconciliation {
        ai_lock: next,
        changed: true,
        drift_activated: true,
        drift_cleared: false,
    }
}

fn unchanged(ai_lock: &AiLockPolicy) -> AiLockExitIpReconciliation {
    AiLockExitIpReconciliation {
        ai_lock: ai_lock.clone(),
        changed: false,
        drift_activated: false,
        drift_cleared: false,
    }
}

pub fn repin_ai_lock_exit_ip(
    ai_lock: &AiLockPolicy,
    target_status: Option<&NodeProbeResult>,
    pinned_at: &str,
) -> Option<AiLockPolicy> {
    let status = target_status?;
    if !status.alive || status.exit_ip.is_none() {
        return None;
    }
    let mut next = ai_lock.clone();
    next.pinned_exit_ip = status.exit_ip.clone();
    next.pinned_exit_country = status.exit_country.clone();
    next.pinned_at = Some(pinned_at.to_string());
    next.drifted_exit_ip = None;
    next.drifted_exit_country = None;
    next.drift_detected_at = None;
    Some(next)
}

pub fn reset_ai_lock_exit_ip_pin(ai_lock: &AiLockPolicy) -> AiLockPolicy {
    let mut next = ai_lock.clone();
    next.pinned_exit_ip = None;
    next.pinned_exit_country = None;
    next.pinned_at = None;
    next.drifted_exit_ip = None;
    next.drifted_exit_country = None;
    next.drift_detected_at = None;
    next
}
