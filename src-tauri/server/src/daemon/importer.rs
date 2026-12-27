use crate::daemon::model::{
    AiLockPolicy, DailyFailoverPolicy, NodeRole, PilotChain, PilotConfig, PilotNode,
    UnsupportedClashEntry,
};
use crate::daemon::yamlutil::parse_yaml_to_json;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone)]
pub struct ClashImportResult {
    pub config: PilotConfig,
    pub unsupported: Vec<UnsupportedClashEntry>,
}

#[derive(Debug, Clone)]
pub struct ClashImportFormatError(pub String);

impl std::fmt::Display for ClashImportFormatError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for ClashImportFormatError {}

#[derive(Debug, Clone)]
struct ProxyCandidate {
    name: String,
    entry_type: String,
    server: String,
    port: u32,
    dialer_proxy: Option<String>,
    invalid_dialer_proxy: bool,
    raw_config: Map<String, Value>,
}

struct SupportedChainSource<'a> {
    landing: &'a ProxyCandidate,
    relay: &'a ProxyCandidate,
}

fn unsupported(
    name: impl Into<String>,
    entry_type: Option<String>,
    reason: impl Into<String>,
) -> UnsupportedClashEntry {
    UnsupportedClashEntry {
        name: name.into(),
        entry_type,
        reason: reason.into(),
    }
}

fn clean_text(value: Option<&Value>, max_length: usize) -> Option<String> {
    let Value::String(text) = value? else {
        return None;
    };
    let text = text.trim();
    if text.is_empty() || text.len() > max_length {
        None
    } else {
        Some(text.to_string())
    }
}

fn parse_port(value: Option<&Value>) -> Option<u32> {
    let parsed = match value? {
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => {
            let trimmed = text.trim_start();
            let mut end = 0_usize;
            for (index, ch) in trimmed.char_indices() {
                let valid = if index == 0 {
                    ch.is_ascii_digit() || ch == '+' || ch == '-'
                } else {
                    ch.is_ascii_digit()
                };
                if valid {
                    end = index + ch.len_utf8();
                } else {
                    break;
                }
            }
            trimmed[..end].parse::<f64>().ok()?
        }
        _ => return None,
    };
    if parsed.fract() == 0.0 && (1.0..=65535.0).contains(&parsed) {
        Some(parsed as u32)
    } else {
        None
    }
}

fn stable_hash(value: &str) -> String {
    let mut hash = 0x811c9dc5_u32;
    for unit in value.encode_utf16() {
        hash ^= u32::from(unit);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!("{hash:08x}")
}

fn non_machine_type(entry_type: &str) -> bool {
    matches!(
        entry_type.to_ascii_lowercase().as_str(),
        "direct"
            | "reject"
            | "select"
            | "selector"
            | "url-test"
            | "fallback"
            | "load-balance"
            | "relay"
    )
}

fn candidate_from_entry(
    entry: &Value,
    index: usize,
) -> (Option<ProxyCandidate>, Vec<UnsupportedClashEntry>) {
    let label = format!("第 {} 项", index + 1);
    let Some(object) = entry.as_object() else {
        return (None, vec![unsupported(label, None, "不是有效的机器配置")]);
    };

    let name = clean_text(object.get("name"), 256);
    let entry_type = clean_text(object.get("type"), 64);
    let server = clean_text(object.get("server"), 512);
    let port = parse_port(object.get("port"));
    if name.is_none() || entry_type.is_none() || server.is_none() || port.is_none() {
        let mut missing = Vec::new();
        if name.is_none() {
            missing.push("名称");
        }
        if entry_type.is_none() {
            missing.push("类型");
        }
        if server.is_none() {
            missing.push("服务器");
        }
        if port.is_none() {
            missing.push("端口");
        }
        return (
            None,
            vec![unsupported(
                name.unwrap_or(label),
                entry_type,
                format!("缺少或无法识别{}，没有导入", missing.join("、")),
            )],
        );
    }

    let name = name.unwrap_or_default();
    let entry_type = entry_type.unwrap_or_default();
    if non_machine_type(&entry_type) {
        return (
            None,
            vec![unsupported(
                name,
                Some(entry_type),
                "这是路由组或内置目标，不是可导入的机器",
            )],
        );
    }

    let mut raw_config = object.clone();
    raw_config.remove("name");
    raw_config.remove("type");
    raw_config.remove("server");
    raw_config.remove("port");
    raw_config.remove("dialer-proxy");

    let dialer_value = object.get("dialer-proxy");
    let mut dialer_proxy = None;
    let mut invalid_dialer_proxy = false;
    match dialer_value {
        Some(Value::String(text)) if !text.trim().is_empty() => {
            dialer_proxy = Some(text.trim().to_string());
        }
        Some(Value::Null) | None => {}
        Some(Value::String(_)) => {}
        Some(_) => invalid_dialer_proxy = true,
    }

    (
        Some(ProxyCandidate {
            name,
            entry_type,
            server: server.unwrap_or_default(),
            port: port.unwrap_or_default(),
            dialer_proxy,
            invalid_dialer_proxy,
            raw_config,
        }),
        Vec::new(),
    )
}

fn unique_id(
    prefix: &str,
    seed: &str,
    used: &HashSet<String>,
) -> Result<String, ClashImportFormatError> {
    let base = format!("{prefix}-{}", stable_hash(seed));
    if !used.contains(&base) {
        return Ok(base);
    }
    for suffix in 2..1000 {
        let candidate = format!("{base}-{suffix}");
        if !used.contains(&candidate) {
            return Ok(candidate);
        }
    }
    Err(ClashImportFormatError(
        "unable to allocate stable pilot identifiers".to_string(),
    ))
}

fn unique_chain_name(
    base_name: &str,
    used_names: &HashSet<String>,
) -> Result<String, ClashImportFormatError> {
    let base = format!(
        "{}（原链路）",
        base_name.chars().take(240).collect::<String>()
    );
    if !used_names.contains(&base) {
        return Ok(base);
    }
    for suffix in 2..1000 {
        let candidate = format!(
            "{}（原链路 {suffix}）",
            base_name.chars().take(220).collect::<String>()
        );
        if !used_names.contains(&candidate) {
            return Ok(candidate);
        }
    }
    Err(ClashImportFormatError(
        "unable to allocate unique chain names".to_string(),
    ))
}

pub fn import_clash_profile(yaml_text: &str) -> Result<ClashImportResult, ClashImportFormatError> {
    let document = parse_yaml_to_json(yaml_text)
        .map_err(|_| ClashImportFormatError("配置文件不是有效的 YAML".to_string()))?;
    let Some(document_object) = document.as_object() else {
        return Err(ClashImportFormatError(
            "配置文件顶层必须是 Clash 配置对象".to_string(),
        ));
    };

    let mut problems = Vec::new();
    let mut candidates = Vec::new();
    if let Some(proxies_value) = document_object.get("proxies") {
        if let Some(entries) = proxies_value.as_array() {
            let mut seen_names = HashSet::new();
            for (index, entry) in entries.iter().enumerate() {
                let (candidate, mut entry_problems) = candidate_from_entry(entry, index);
                problems.append(&mut entry_problems);
                let Some(candidate) = candidate else {
                    continue;
                };
                if !seen_names.insert(candidate.name.clone()) {
                    problems.push(unsupported(
                        candidate.name,
                        Some(candidate.entry_type),
                        "机器名称重复，后出现的条目没有导入",
                    ));
                    continue;
                }
                candidates.push(candidate);
            }
        } else {
            problems.push(unsupported(
                "proxies",
                None,
                "proxies 不是列表，无法读取其中的机器",
            ));
        }
    }

    if let Some(providers) = document_object
        .get("proxy-providers")
        .and_then(Value::as_object)
    {
        let mut provider_names = providers.keys().cloned().collect::<Vec<_>>();
        provider_names.sort();
        for provider_name in provider_names {
            let clean_provider_name =
                if provider_name.trim().is_empty() || provider_name.len() > 256 {
                    "未命名订阅".to_string()
                } else {
                    provider_name.trim().to_string()
                };
            problems.push(unsupported(
                clean_provider_name,
                Some("proxy-provider".to_string()),
                "订阅形式的机器暂不展开导入",
            ));
        }
    }

    let candidates_by_name: HashMap<&str, &ProxyCandidate> = candidates
        .iter()
        .map(|candidate| (candidate.name.as_str(), candidate))
        .collect();
    let mut chain_sources = Vec::new();
    for candidate in &candidates {
        if candidate.invalid_dialer_proxy {
            problems.push(unsupported(
                candidate.name.clone(),
                Some(candidate.entry_type.clone()),
                "dialer-proxy 不是有效的机器名，原链路没有导入",
            ));
            continue;
        }
        let Some(dialer_proxy) = &candidate.dialer_proxy else {
            continue;
        };
        if dialer_proxy == &candidate.name {
            problems.push(unsupported(
                candidate.name.clone(),
                Some(candidate.entry_type.clone()),
                "原链路指向机器自身，没有导入",
            ));
            continue;
        }
        let Some(relay) = candidates_by_name.get(dialer_proxy.as_str()).copied() else {
            problems.push(unsupported(
                candidate.name.clone(),
                Some(candidate.entry_type.clone()),
                "原链路指向的中转机器不存在，链路没有导入",
            ));
            continue;
        };
        if relay.dialer_proxy.is_some() || relay.invalid_dialer_proxy {
            problems.push(unsupported(
                candidate.name.clone(),
                Some(candidate.entry_type.clone()),
                "原链路超过两跳，当前模型无法完整表示，链路没有导入",
            ));
            continue;
        }
        chain_sources.push(SupportedChainSource {
            landing: candidate,
            relay,
        });
    }

    let landing_names: HashSet<&str> = chain_sources
        .iter()
        .map(|chain| chain.landing.name.as_str())
        .collect();
    let relay_names: HashSet<&str> = chain_sources
        .iter()
        .map(|chain| chain.relay.name.as_str())
        .collect();
    let mut used_node_ids = HashSet::new();
    let mut nodes = Vec::new();
    for candidate in &candidates {
        let seed = format!(
            "{}\n{}\n{}\n{}",
            candidate.name, candidate.entry_type, candidate.server, candidate.port
        );
        let id = unique_id("node", &seed, &used_node_ids)?;
        used_node_ids.insert(id.clone());
        let role = if landing_names.contains(candidate.name.as_str()) {
            NodeRole::Landing
        } else if relay_names.contains(candidate.name.as_str()) {
            NodeRole::Relay
        } else {
            NodeRole::Direct
        };
        nodes.push(PilotNode {
            id,
            name: candidate.name.clone(),
            node_type: candidate.entry_type.clone(),
            server: candidate.server.clone(),
            port: candidate.port,
            role,
            enabled: true,
            raw_config: Value::Object(candidate.raw_config.clone()),
        });
    }

    let node_id_by_name: HashMap<&str, &str> = nodes
        .iter()
        .map(|node| (node.name.as_str(), node.id.as_str()))
        .collect();
    let mut used_names: HashSet<String> = nodes.iter().map(|node| node.name.clone()).collect();
    let mut used_chain_ids = HashSet::new();
    let mut chains = Vec::new();
    for chain_source in &chain_sources {
        let chain_name = unique_chain_name(&chain_source.landing.name, &used_names)?;
        used_names.insert(chain_name.clone());
        let relay_node_id = node_id_by_name
            .get(chain_source.relay.name.as_str())
            .ok_or_else(|| {
                ClashImportFormatError(
                    "internal import invariant violated while mapping chain nodes".to_string(),
                )
            })?
            .to_string();
        let landing_node_id = node_id_by_name
            .get(chain_source.landing.name.as_str())
            .ok_or_else(|| {
                ClashImportFormatError(
                    "internal import invariant violated while mapping chain nodes".to_string(),
                )
            })?
            .to_string();
        let id = unique_id(
            "chain",
            &format!("{}\n{}", chain_source.landing.name, chain_source.relay.name),
            &used_chain_ids,
        )?;
        used_chain_ids.insert(id.clone());
        chains.push(PilotChain {
            id,
            name: chain_name,
            relay_node_id: Some(relay_node_id),
            landing_node_id,
            enabled: true,
        });
    }

    let mut base_config = Map::new();
    for (key, value) in document_object {
        if !matches!(key.as_str(), "proxies" | "proxy-groups" | "rules") {
            base_config.insert(key.clone(), value.clone());
        }
    }

    let first_direct_node = nodes
        .iter()
        .find(|node| matches!(node.role, NodeRole::Direct));
    let default_target_id = first_direct_node
        .map(|node| node.id.clone())
        .or_else(|| chains.first().map(|chain| chain.id.clone()))
        .or_else(|| nodes.first().map(|node| node.id.clone()))
        .unwrap_or_else(|| "unassigned".to_string());

    Ok(ClashImportResult {
        config: PilotConfig {
            nodes,
            chains,
            ai_lock: AiLockPolicy {
                enabled: false,
                target_id: default_target_id.clone(),
                domains: crate::daemon::model::default_ai_lock_domains(),
                circuit_breaker: "REJECT".to_string(),
                pinned_exit_ip: None,
                pinned_exit_country: None,
                pinned_at: None,
                drifted_exit_ip: None,
                drifted_exit_country: None,
                drift_detected_at: None,
            },
            daily_failover: DailyFailoverPolicy {
                primary_id: default_target_id,
                backup_ids: Vec::new(),
                health_check_url: "http://www.gstatic.com/generate_204".to_string(),
                interval_sec: 60,
                tolerance_ms: 100,
            },
            base_config: Value::Object(base_config),
        },
        unsupported: problems,
    })
}
