use crate::daemon::model::{
    ai_lock_has_exit_ip_drift, CompileResponse, PilotChain, PilotConfig, PilotDiagnostic,
    PilotNode, PilotTunSettings, AI_EXIT_IP_DRIFT_MESSAGE, AI_LOCK_GROUP_NAME, DAILY_AUTO_GROUP_NAME,
    EXIT_IP_PROBE_GROUP_NAME, EXIT_IP_PROBE_RULE, PROXY_GROUP_NAME,
};
use crate::daemon::yamlutil::{emit_yaml, stabilize_json};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

const PRIVATE_RULES: &[&str] = &[
    "DOMAIN-SUFFIX,localhost,DIRECT",
    "DOMAIN-SUFFIX,local,DIRECT",
    "IP-CIDR,127.0.0.0/8,DIRECT,no-resolve",
    "IP-CIDR,10.0.0.0/8,DIRECT,no-resolve",
    "IP-CIDR,172.16.0.0/12,DIRECT,no-resolve",
    "IP-CIDR,192.168.0.0/16,DIRECT,no-resolve",
    "IP-CIDR,169.254.0.0/16,DIRECT,no-resolve",
    "IP-CIDR,224.0.0.0/4,DIRECT,no-resolve",
    "IP-CIDR6,::1/128,DIRECT,no-resolve",
    "IP-CIDR6,fc00::/7,DIRECT,no-resolve",
    "IP-CIDR6,fe80::/10,DIRECT,no-resolve",
];

#[derive(Debug, Clone)]
pub struct PilotConfigError {
    pub issues: Vec<String>,
}

impl std::fmt::Display for PilotConfigError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "invalid pilot config: {}",
            self.issues.join("; ")
        )
    }
}

impl std::error::Error for PilotConfigError {}

fn diagnostic(stage: &str, message: impl Into<String>) -> PilotDiagnostic {
    PilotDiagnostic {
        stage: stage.to_string(),
        message: message.into(),
    }
}

fn add_duplicate_errors(values: &[String], label: &str, errors: &mut Vec<String>) {
    let mut seen = HashSet::new();
    let mut duplicates = HashSet::new();
    for value in values {
        if !seen.insert(value) {
            duplicates.insert(value);
        }
    }
    let mut duplicates = duplicates.into_iter().collect::<Vec<_>>();
    duplicates.sort();
    for duplicate in duplicates {
        errors.push(format!(
            "{label} must be unique; duplicate value {}",
            serde_json::to_string(&duplicate).unwrap_or_else(|_| duplicate.clone())
        ));
    }
}

fn reserved_proxy_names() -> HashSet<&'static str> {
    HashSet::from([
        AI_LOCK_GROUP_NAME,
        DAILY_AUTO_GROUP_NAME,
        PROXY_GROUP_NAME,
        EXIT_IP_PROBE_GROUP_NAME,
        "DIRECT",
        "REJECT",
        "GLOBAL",
    ])
}

fn validate_reserved_name(name: &str, owner: &str, errors: &mut Vec<String>) {
    if reserved_proxy_names().contains(name) {
        errors.push(format!(
            "{owner} name {} collides with a reserved mihomo target",
            serde_json::to_string(name).unwrap_or_else(|_| name.to_string())
        ));
    }
}

fn is_valid_domain(domain: &str) -> bool {
    if domain.len() > 253 || domain.starts_with('.') || domain.ends_with('.') {
        return false;
    }
    domain.split('.').all(|label| {
        let bytes = label.as_bytes();
        !bytes.is_empty()
            && bytes.len() <= 63
            && bytes[0].is_ascii_alphanumeric()
            && bytes[bytes.len() - 1].is_ascii_alphanumeric()
            && bytes
                .iter()
                .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
    })
}

fn normalized_domains(domains: &[String], errors: &mut Vec<String>) -> Vec<String> {
    let mut normalized = Vec::new();
    let mut seen = HashSet::new();
    for raw_domain in domains {
        let domain = raw_domain.trim().to_lowercase();
        if !is_valid_domain(&domain) {
            errors.push(format!(
                "ai lock domain {} must be a plain lowercase hostname without wildcards or schemes",
                serde_json::to_string(raw_domain).unwrap_or_else(|_| raw_domain.clone())
            ));
            continue;
        }
        if seen.insert(domain.clone()) {
            normalized.push(domain);
        }
    }
    normalized
}

fn object_value(value: &Value) -> Map<String, Value> {
    stabilize_json(value)
        .as_object()
        .cloned()
        .unwrap_or_default()
}

fn node_to_proxy(node: &PilotNode) -> Value {
    let mut proxy = object_value(&node.raw_config);
    proxy.insert("name".to_string(), Value::String(node.name.clone()));
    proxy.insert("type".to_string(), Value::String(node.node_type.clone()));
    proxy.insert("server".to_string(), Value::String(node.server.clone()));
    proxy.insert("port".to_string(), Value::Number(node.port.into()));
    Value::Object(proxy)
}

fn target_name(
    target_id: &str,
    label: &str,
    nodes_by_id: &HashMap<&str, &PilotNode>,
    chains_by_id: &HashMap<&str, &PilotChain>,
    errors: &mut Vec<String>,
) -> Option<String> {
    if let Some(node) = nodes_by_id.get(target_id) {
        if matches!(node.role, crate::daemon::model::NodeRole::Relay) {
            errors.push(format!(
                "{label} {} must reference a direct node or enabled chain, not a relay node",
                serde_json::to_string(target_id).unwrap_or_else(|_| target_id.to_string())
            ));
            return None;
        }
        if !node.enabled {
            errors.push(format!(
                "{label} {} references a disabled node",
                serde_json::to_string(target_id).unwrap_or_else(|_| target_id.to_string())
            ));
            return None;
        }
        return Some(node.name.clone());
    }

    if let Some(chain) = chains_by_id.get(target_id) {
        if !chain.enabled {
            errors.push(format!(
                "{label} {} references a disabled chain",
                serde_json::to_string(target_id).unwrap_or_else(|_| target_id.to_string())
            ));
            return None;
        }
        return Some(chain.name.clone());
    }

    errors.push(format!(
        "{label} {} does not reference a direct node or enabled chain",
        serde_json::to_string(target_id).unwrap_or_else(|_| target_id.to_string())
    ));
    None
}

fn validate_shape(config: &PilotConfig, errors: &mut Vec<String>) {
    if config.nodes.len() > 500 {
        errors.push("nodes must contain at most 500 entries".to_string());
    }
    if config.chains.len() > 200 {
        errors.push("chains must contain at most 200 entries".to_string());
    }
    for node in &config.nodes {
        if node.id.trim().is_empty() || node.id.len() > 128 {
            errors.push(format!("node id {} must be 1 to 128 characters", node.id));
        }
        if node.name.trim().is_empty() || node.name.len() > 256 {
            errors.push(format!("node {} name must be 1 to 256 characters", node.id));
        }
        if node.node_type.trim().is_empty() || node.node_type.len() > 64 {
            errors.push(format!("node {} type must be 1 to 64 characters", node.id));
        }
        if node.server.trim().is_empty() || node.server.len() > 512 {
            errors.push(format!(
                "node {} server must be 1 to 512 characters",
                node.id
            ));
        }
        if !(1..=65535).contains(&node.port) {
            errors.push(format!(
                "node {} port must be an integer from 1 to 65535",
                node.id
            ));
        }
    }
    for chain in &config.chains {
        if chain.id.trim().is_empty() || chain.id.len() > 128 {
            errors.push(format!("chain id {} must be 1 to 128 characters", chain.id));
        }
        if chain.name.trim().is_empty() || chain.name.len() > 256 {
            errors.push(format!(
                "chain {} name must be 1 to 256 characters",
                chain.id
            ));
        }
    }
    if config.ai_lock.target_id.trim().is_empty() || config.ai_lock.target_id.len() > 128 {
        errors.push("aiLock.targetId must be 1 to 128 characters".to_string());
    }
    if config.ai_lock.domains.len() > 100 {
        errors.push("aiLock.domains must contain at most 100 entries".to_string());
    }
    if config.daily_failover.primary_id.trim().is_empty()
        || config.daily_failover.primary_id.len() > 128
    {
        errors.push("dailyFailover.primaryId must be 1 to 128 characters".to_string());
    }
    if config.daily_failover.backup_ids.len() > 32 {
        errors.push("dailyFailover.backupIds must contain at most 32 entries".to_string());
    }
    if !(5..=86400).contains(&config.daily_failover.interval_sec) {
        errors.push("dailyFailover.intervalSec must be an integer from 5 to 86400".to_string());
    }
    if config.daily_failover.tolerance_ms > 10000 {
        errors.push("dailyFailover.toleranceMs must be an integer from 0 to 10000".to_string());
    }
    if !(config
        .daily_failover
        .health_check_url
        .starts_with("http://")
        || config
            .daily_failover
            .health_check_url
            .starts_with("https://"))
    {
        errors.push("dailyFailover.healthCheckUrl must use http or https".to_string());
    }
}

fn validate_references(config: &PilotConfig) -> Vec<String> {
    let mut errors = Vec::new();
    validate_shape(config, &mut errors);
    let nodes_by_id: HashMap<&str, &PilotNode> = config
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();
    let chains_by_id: HashMap<&str, &PilotChain> = config
        .chains
        .iter()
        .map(|chain| (chain.id.as_str(), chain))
        .collect();

    add_duplicate_errors(
        &config
            .nodes
            .iter()
            .map(|node| node.id.clone())
            .collect::<Vec<_>>(),
        "node ids",
        &mut errors,
    );
    add_duplicate_errors(
        &config
            .nodes
            .iter()
            .map(|node| node.name.clone())
            .collect::<Vec<_>>(),
        "node names",
        &mut errors,
    );
    add_duplicate_errors(
        &config
            .chains
            .iter()
            .map(|chain| chain.id.clone())
            .collect::<Vec<_>>(),
        "chain ids",
        &mut errors,
    );
    add_duplicate_errors(
        &config
            .chains
            .iter()
            .map(|chain| chain.name.clone())
            .collect::<Vec<_>>(),
        "chain names",
        &mut errors,
    );
    let mut all_ids = config
        .nodes
        .iter()
        .map(|node| node.id.clone())
        .collect::<Vec<_>>();
    all_ids.extend(config.chains.iter().map(|chain| chain.id.clone()));
    add_duplicate_errors(&all_ids, "node and chain ids", &mut errors);
    let mut all_names = config
        .nodes
        .iter()
        .map(|node| node.name.clone())
        .collect::<Vec<_>>();
    all_names.extend(config.chains.iter().map(|chain| chain.name.clone()));
    add_duplicate_errors(&all_names, "node and chain names", &mut errors);

    for node in &config.nodes {
        validate_reserved_name(&node.name, &format!("node {}", node.id), &mut errors);
        if node.raw_config.get("dialer-proxy").is_some() {
            errors.push(format!(
                "node {} rawConfig must not contain dialer-proxy; model relay topology with PilotChain instead",
                node.id
            ));
        }
    }

    for chain in &config.chains {
        validate_reserved_name(&chain.name, &format!("chain {}", chain.id), &mut errors);
        if chain.relay_node_id.as_deref() == Some(chain.landing_node_id.as_str()) {
            errors.push(format!(
                "chain {} cannot use the same node as relay and landing",
                chain.id
            ));
        }

        match nodes_by_id.get(chain.landing_node_id.as_str()) {
            None => errors.push(format!(
                "chain {} landingNodeId {} does not reference a node",
                chain.id,
                serde_json::to_string(&chain.landing_node_id)
                    .unwrap_or_else(|_| chain.landing_node_id.clone())
            )),
            Some(landing) => {
                if !matches!(landing.role, crate::daemon::model::NodeRole::Landing) {
                    errors.push(format!(
                        "chain {} landingNodeId {} must reference a landing node",
                        chain.id,
                        serde_json::to_string(&chain.landing_node_id)
                            .unwrap_or_else(|_| chain.landing_node_id.clone())
                    ));
                }
                if chain.enabled && !landing.enabled {
                    errors.push(format!(
                        "chain {} is enabled but landing node {} is disabled",
                        chain.id,
                        serde_json::to_string(&chain.landing_node_id)
                            .unwrap_or_else(|_| chain.landing_node_id.clone())
                    ));
                }
            }
        }

        if let Some(relay_node_id) = &chain.relay_node_id {
            match nodes_by_id.get(relay_node_id.as_str()) {
                None => errors.push(format!(
                    "chain {} relayNodeId {} does not reference a node",
                    chain.id,
                    serde_json::to_string(relay_node_id).unwrap_or_else(|_| relay_node_id.clone())
                )),
                Some(relay) => {
                    if !matches!(relay.role, crate::daemon::model::NodeRole::Relay) {
                        errors.push(format!(
                            "chain {} relayNodeId {} must reference a relay node",
                            chain.id,
                            serde_json::to_string(relay_node_id)
                                .unwrap_or_else(|_| relay_node_id.clone())
                        ));
                    }
                    if chain.enabled && !relay.enabled {
                        errors.push(format!(
                            "chain {} is enabled but relay node {} is disabled",
                            chain.id,
                            serde_json::to_string(relay_node_id)
                                .unwrap_or_else(|_| relay_node_id.clone())
                        ));
                    }
                }
            }
        }
    }

    target_name(
        &config.ai_lock.target_id,
        "ai lock target",
        &nodes_by_id,
        &chains_by_id,
        &mut errors,
    );
    target_name(
        &config.daily_failover.primary_id,
        "daily failover primary",
        &nodes_by_id,
        &chains_by_id,
        &mut errors,
    );

    let mut backup_seen = HashSet::new();
    for backup_id in &config.daily_failover.backup_ids {
        if backup_id == &config.daily_failover.primary_id {
            errors.push(format!(
                "daily failover backup {} duplicates the primary target",
                serde_json::to_string(backup_id).unwrap_or_else(|_| backup_id.clone())
            ));
        }
        if !backup_seen.insert(backup_id) {
            errors.push(format!(
                "daily failover backup ids must be unique; duplicate value {}",
                serde_json::to_string(backup_id).unwrap_or_else(|_| backup_id.clone())
            ));
        }
        target_name(
            backup_id,
            "daily failover backup",
            &nodes_by_id,
            &chains_by_id,
            &mut errors,
        );
    }

    normalized_domains(&config.ai_lock.domains, &mut errors);
    errors
}

fn compile_chain_proxy(
    chain: &PilotChain,
    nodes_by_id: &HashMap<&str, &PilotNode>,
    proxies_by_node_id: &HashMap<&str, Value>,
) -> Value {
    let landing_proxy = proxies_by_node_id
        .get(chain.landing_node_id.as_str())
        .cloned()
        .unwrap_or(Value::Null);
    let mut proxy = object_value(&landing_proxy);
    proxy.insert("name".to_string(), Value::String(chain.name.clone()));
    if let Some(relay_node_id) = &chain.relay_node_id {
        if let Some(relay) = nodes_by_id.get(relay_node_id.as_str()) {
            proxy.insert(
                "dialer-proxy".to_string(),
                Value::String(relay.name.clone()),
            );
        }
    }
    Value::Object(proxy)
}

pub fn validate_pilot_tun_settings(tun: &PilotTunSettings) -> Vec<String> {
    let mut errors = Vec::new();
    if !matches!(tun.stack.as_str(), "system" | "gvisor" | "mixed") {
        errors.push(format!("tun stack must be one of system, gvisor, mixed; got {}", tun.stack));
    }
    if tun.dns_hijack.is_empty() || tun.dns_hijack.len() > 16 {
        errors.push("tun dnsHijack must contain between 1 and 16 entries".to_string());
    }
    for entry in &tun.dns_hijack {
        if entry.trim().is_empty() || entry.len() > 128 {
            errors.push("tun dnsHijack entries must be non-empty and at most 128 characters".to_string());
        }
    }
    errors
}

fn tun_config_json(tun: &PilotTunSettings) -> Value {
    let mut object = Map::new();
    object.insert(
        "auto-detect-interface".to_string(),
        Value::Bool(tun.auto_detect_interface),
    );
    object.insert("auto-route".to_string(), Value::Bool(tun.auto_route));
    object.insert(
        "dns-hijack".to_string(),
        Value::Array(
            tun.dns_hijack
                .iter()
                .map(|entry| Value::String(entry.clone()))
                .collect(),
        ),
    );
    object.insert("enable".to_string(), Value::Bool(tun.enabled));
    object.insert("stack".to_string(), Value::String(tun.stack.clone()));
    object.insert("strict-route".to_string(), Value::Bool(tun.strict_route));
    Value::Object(object)
}

fn fallback_tun_dns_json() -> Value {
    let mut object = Map::new();
    object.insert(
        "enhanced-mode".to_string(),
        Value::String("fake-ip".to_string()),
    );
    object.insert("enable".to_string(), Value::Bool(true));
    object.insert(
        "nameserver".to_string(),
        Value::Array(vec![
            Value::String("223.5.5.5".to_string()),
            Value::String("119.29.29.29".to_string()),
        ]),
    );
    Value::Object(object)
}

pub fn compile_pilot_config(config: &PilotConfig) -> Result<CompileResponse, PilotConfigError> {
    compile_pilot_config_with_tun(config, &PilotTunSettings::default())
}

pub fn compile_pilot_config_with_tun(
    config: &PilotConfig,
    tun: &PilotTunSettings,
) -> Result<CompileResponse, PilotConfigError> {
    let mut errors = validate_references(config);
    errors.extend(validate_pilot_tun_settings(tun));
    if !errors.is_empty() {
        return Err(PilotConfigError { issues: errors });
    }

    let nodes_by_id: HashMap<&str, &PilotNode> = config
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();
    let chains_by_id: HashMap<&str, &PilotChain> = config
        .chains
        .iter()
        .map(|chain| (chain.id.as_str(), chain))
        .collect();
    let enabled_nodes = config
        .nodes
        .iter()
        .filter(|node| node.enabled)
        .collect::<Vec<_>>();
    let enabled_chains = config
        .chains
        .iter()
        .filter(|chain| chain.enabled)
        .collect::<Vec<_>>();
    let proxies_by_node_id: HashMap<&str, Value> = enabled_nodes
        .iter()
        .map(|node| (node.id.as_str(), node_to_proxy(node)))
        .collect();

    let mut proxies = enabled_nodes
        .iter()
        .map(|node| {
            proxies_by_node_id
                .get(node.id.as_str())
                .cloned()
                .unwrap_or(Value::Null)
        })
        .collect::<Vec<_>>();
    proxies.extend(
        enabled_chains
            .iter()
            .map(|chain| compile_chain_proxy(chain, &nodes_by_id, &proxies_by_node_id)),
    );

    let mut policy_errors = Vec::new();
    let ai_target_name = target_name(
        &config.ai_lock.target_id,
        "ai lock target",
        &nodes_by_id,
        &chains_by_id,
        &mut policy_errors,
    )
    .ok_or_else(|| PilotConfigError {
        issues: vec![
            "internal compiler invariant violated: AI target resolution failed".to_string(),
        ],
    })?;
    let daily_primary_name = target_name(
        &config.daily_failover.primary_id,
        "daily failover primary",
        &nodes_by_id,
        &chains_by_id,
        &mut policy_errors,
    )
    .ok_or_else(|| PilotConfigError {
        issues: vec![
            "internal compiler invariant violated: failover target resolution failed".to_string(),
        ],
    })?;
    let mut daily_backup_names = Vec::new();
    for backup_id in &config.daily_failover.backup_ids {
        daily_backup_names.push(
            target_name(
                backup_id,
                "daily failover backup",
                &nodes_by_id,
                &chains_by_id,
                &mut policy_errors,
            )
            .ok_or_else(|| PilotConfigError {
                issues: vec![
                    "internal compiler invariant violated: backup target resolution failed"
                        .to_string(),
                ],
            })?,
        );
    }

    let direct_names = enabled_nodes
        .iter()
        .filter(|node| matches!(node.role, crate::daemon::model::NodeRole::Direct))
        .map(|node| node.name.clone())
        .collect::<Vec<_>>();
    let chain_names = enabled_chains
        .iter()
        .map(|chain| chain.name.clone())
        .collect::<Vec<_>>();
    let mut proxy_group_members = vec![DAILY_AUTO_GROUP_NAME.to_string()];
    proxy_group_members.extend(direct_names);
    proxy_group_members.extend(chain_names.clone());
    proxy_group_members.push("DIRECT".to_string());

    let probe_members = enabled_nodes
        .iter()
        .map(|node| node.name.clone())
        .chain(chain_names)
        .map(Value::String)
        .collect::<Vec<_>>();

    let proxy_groups = vec![
        serde_json::json!({
            "name": AI_LOCK_GROUP_NAME,
            "type": "fallback",
            "proxies": [ai_target_name, config.ai_lock.circuit_breaker.clone()],
            "empty-fallback": config.ai_lock.circuit_breaker.clone(),
        }),
        serde_json::json!({
            "name": DAILY_AUTO_GROUP_NAME,
            "type": "fallback",
            "proxies": std::iter::once(daily_primary_name).chain(daily_backup_names).collect::<Vec<_>>(),
            "url": config.daily_failover.health_check_url.clone(),
            "interval": config.daily_failover.interval_sec,
            "tolerance": config.daily_failover.tolerance_ms,
        }),
        serde_json::json!({
            "name": PROXY_GROUP_NAME,
            "type": "select",
            "proxies": proxy_group_members,
        }),
        serde_json::json!({
            "name": EXIT_IP_PROBE_GROUP_NAME,
            "type": "select",
            "hidden": true,
            "proxies": probe_members,
        }),
    ]
    .into_iter()
    .map(|group| stabilize_json(&group))
    .collect::<Vec<_>>();

    let mut domain_errors = Vec::new();
    let ai_domains = normalized_domains(&config.ai_lock.domains, &mut domain_errors);
    let exit_ip_drifted = ai_lock_has_exit_ip_drift(&config.ai_lock);
    let ai_rule_target = if exit_ip_drifted {
        config.ai_lock.circuit_breaker.as_str()
    } else {
        AI_LOCK_GROUP_NAME
    };
    let mut rules = vec![EXIT_IP_PROBE_RULE.to_string()];
    if config.ai_lock.enabled {
        rules.extend(
            ai_domains
                .iter()
                .map(|domain| format!("DOMAIN-SUFFIX,{domain},{ai_rule_target}")),
        );
    }
    rules.extend(PRIVATE_RULES.iter().map(ToString::to_string));
    rules.push(format!("MATCH,{PROXY_GROUP_NAME}"));

    let mut compiled = Map::new();
    if let Value::Object(base) = stabilize_json(&config.base_config) {
        let mut keys = base.keys().cloned().collect::<Vec<_>>();
        keys.sort();
        for key in keys {
            if !matches!(key.as_str(), "proxies" | "proxy-groups" | "rules" | "tun") {
                if let Some(value) = base.get(&key) {
                    compiled.insert(key, value.clone());
                }
            }
        }
    }
    if tun.enabled {
        if !compiled.contains_key("dns") {
            compiled.insert("dns".to_string(), fallback_tun_dns_json());
        }
        compiled.insert("tun".to_string(), tun_config_json(tun));
    }
    compiled.insert(
        "proxies".to_string(),
        Value::Array(proxies.iter().map(stabilize_json).collect()),
    );
    compiled.insert("proxy-groups".to_string(), Value::Array(proxy_groups));
    compiled.insert(
        "rules".to_string(),
        Value::Array(rules.into_iter().map(Value::String).collect()),
    );

    Ok(CompileResponse {
        yaml: emit_yaml(&Value::Object(compiled)),
        diagnostics: if exit_ip_drifted {
            vec![diagnostic("compile", AI_EXIT_IP_DRIFT_MESSAGE)]
        } else {
            Vec::new()
        },
    })
}
