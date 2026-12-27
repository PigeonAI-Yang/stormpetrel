use crate::daemon::compiler::compile_pilot_config_with_tun;
use crate::daemon::model::PilotTunSettings;
use crate::daemon::model::{
    PilotConfig, PilotPreviewResponse, PilotPreviewSummary, PilotYamlDiff, PreviewAiLockSummary,
    PreviewChainSummary, PreviewFallbackEntry, ValidateResponse,
};
use crate::daemon::redaction::{
    redact_sensitive_text, redact_yaml_secrets, sensitive_values_from_yaml,
};
use crate::daemon::reload::validate_config_yaml;
use std::path::Path;

fn target_name(config: &PilotConfig, target_id: &str) -> String {
    if let Some(node) = config.nodes.iter().find(|node| node.id == target_id) {
        return node.name.clone();
    }
    if let Some(chain) = config.chains.iter().find(|chain| chain.id == target_id) {
        return chain.name.clone();
    }
    target_id.to_string()
}

fn summarize(config: &PilotConfig, validation: &ValidateResponse) -> PilotPreviewSummary {
    let active_chains = config
        .chains
        .iter()
        .filter(|chain| chain.enabled)
        .map(|chain| {
            let relay = chain
                .relay_node_id
                .as_ref()
                .and_then(|relay_id| config.nodes.iter().find(|node| &node.id == relay_id));
            let landing = config
                .nodes
                .iter()
                .find(|node| node.id == chain.landing_node_id);
            PreviewChainSummary {
                id: chain.id.clone(),
                name: chain.name.clone(),
                relay_node_id: chain.relay_node_id.clone(),
                relay_name: relay.map(|node| node.name.clone()),
                landing_node_id: chain.landing_node_id.clone(),
                landing_name: landing
                    .map(|node| node.name.clone())
                    .unwrap_or_else(|| chain.landing_node_id.clone()),
            }
        })
        .collect();
    let mut fallback_order = vec![PreviewFallbackEntry {
        target_id: config.daily_failover.primary_id.clone(),
        target_name: target_name(config, &config.daily_failover.primary_id),
        primary: true,
    }];
    fallback_order.extend(config.daily_failover.backup_ids.iter().map(|target_id| {
        PreviewFallbackEntry {
            target_id: target_id.clone(),
            target_name: target_name(config, target_id),
            primary: false,
        }
    }));
    PilotPreviewSummary {
        active_chains,
        pinned_ai_domains: config.ai_lock.domains.clone(),
        fallback_order,
        ai_lock: PreviewAiLockSummary {
            enabled: config.ai_lock.enabled,
            target_id: config.ai_lock.target_id.clone(),
            target_name: target_name(config, &config.ai_lock.target_id),
            circuit_breaker: "REJECT".to_string(),
        },
        validation_ok: validation.valid,
        validation_errors: if validation.valid {
            Vec::new()
        } else if validation.diagnostics.is_empty() {
            vec!["mihomo 配置预检失败".to_string()]
        } else {
            validation
                .diagnostics
                .iter()
                .take(20)
                .map(|diagnostic| diagnostic.message.clone())
                .collect()
        },
    }
}

fn line_preview(yaml: &str, max_lines: usize) -> String {
    let lines = yaml.split('\n').collect::<Vec<_>>();
    if lines.len() <= max_lines {
        return yaml.to_string();
    }
    format!(
        "{}\n# … 预览已截断；完整内容已通过脱敏 YAML 字段返回\n",
        lines[..max_lines].join("\n")
    )
}

pub fn diff_yaml(before_yaml: &str, after_yaml: &str) -> PilotYamlDiff {
    if before_yaml == after_yaml {
        return PilotYamlDiff {
            changed: false,
            added_lines: Vec::new(),
            removed_lines: Vec::new(),
            unified: String::new(),
        };
    }
    let split = |text: &str| {
        if text.is_empty() {
            Vec::new()
        } else {
            text.split('\n')
                .map(|line| line.strip_suffix('\r').unwrap_or(line).to_string())
                .collect::<Vec<_>>()
        }
    };
    let before_lines = split(before_yaml);
    let after_lines = split(after_yaml);
    let mut prefix = 0_usize;
    while prefix < before_lines.len()
        && prefix < after_lines.len()
        && before_lines[prefix] == after_lines[prefix]
    {
        prefix += 1;
    }
    let mut suffix = 0_usize;
    while suffix < before_lines.len() - prefix
        && suffix < after_lines.len() - prefix
        && before_lines[before_lines.len() - 1 - suffix]
            == after_lines[after_lines.len() - 1 - suffix]
    {
        suffix += 1;
    }
    let before_end = before_lines.len() - suffix;
    let after_end = after_lines.len() - suffix;
    let removed_lines = before_lines[prefix..before_end].to_vec();
    let added_lines = after_lines[prefix..after_end].to_vec();
    let context = 3_usize;
    let context_start = prefix.saturating_sub(context);
    let before_context = &before_lines[context_start..prefix];
    let after_context_end = (after_end + context).min(after_lines.len());
    let after_context = &after_lines[after_end..after_context_end];
    let mut unified_lines = vec![
        "--- 当前运行配置（已脱敏）".to_string(),
        "+++ 候选配置（已脱敏）".to_string(),
    ];
    unified_lines.extend(before_context.iter().map(|line| format!(" {line}")));
    unified_lines.extend(removed_lines.iter().map(|line| format!("-{line}")));
    unified_lines.extend(added_lines.iter().map(|line| format!("+{line}")));
    unified_lines.extend(after_context.iter().map(|line| format!(" {line}")));
    let mut unified = format!("{}\n", unified_lines.join("\n"));
    if unified.len() > 20000 {
        let mut cut = 20000;
        while !unified.is_char_boundary(cut) {
            cut -= 1;
        }
        unified = format!("{}\n# … diff 已截断\n", &unified[..cut]);
    }
    PilotYamlDiff {
        changed: true,
        added_lines: added_lines.into_iter().take(400).collect(),
        removed_lines: removed_lines.into_iter().take(400).collect(),
        unified,
    }
}

fn redacted_validation(
    validation: &ValidateResponse,
    sensitive_values: &[String],
) -> ValidateResponse {
    ValidateResponse {
        valid: validation.valid,
        exit_code: validation.exit_code,
        stdout: redact_sensitive_text(&validation.stdout, sensitive_values),
        stderr: redact_sensitive_text(&validation.stderr, sensitive_values),
        diagnostics: validation
            .diagnostics
            .iter()
            .map(|diagnostic| crate::daemon::model::PilotDiagnostic {
                stage: diagnostic.stage.clone(),
                message: redact_sensitive_text(&diagnostic.message, sensitive_values),
            })
            .collect(),
    }
}

pub async fn create_pilot_preview(
    config: &PilotConfig,
    baseline_yaml: &str,
    temp_directory: Option<&Path>,
    tun: &PilotTunSettings,
) -> Result<PilotPreviewResponse, crate::daemon::compiler::PilotConfigError> {
    let compiled = compile_pilot_config_with_tun(config, tun)?;
    let raw_validation = validate_config_yaml(&compiled.yaml, temp_directory).await;
    let sensitive_values = sensitive_values_from_yaml(&compiled.yaml);
    let validation = redacted_validation(&raw_validation, &sensitive_values);
    let redacted_yaml = redact_yaml_secrets(&compiled.yaml);
    let redacted_baseline = if baseline_yaml.is_empty() {
        String::new()
    } else {
        redact_yaml_secrets(baseline_yaml)
    };
    let summary = summarize(config, &validation);
    Ok(PilotPreviewResponse {
        summary,
        validation,
        redacted_yaml_preview: line_preview(&redacted_yaml, 160),
        yaml_diff: diff_yaml(&redacted_baseline, &redacted_yaml),
        redacted_yaml,
    })
}

#[cfg(test)]
mod tests {
    use super::diff_yaml;

    #[test]
    fn diff_treats_crlf_lines_as_lines_without_carriage_returns() {
        let diff = diff_yaml("a\r\nb\r\n", "a\r\nc\r\n");
        assert_eq!(diff.removed_lines, vec!["b"]);
        assert_eq!(diff.added_lines, vec!["c"]);
    }

    #[test]
    fn diff_truncation_never_splits_a_unicode_scalar() {
        let before = format!("{}\n", "汉".repeat(7000));
        let diff = diff_yaml(&before, "changed\n");
        assert!(diff.unified.len() <= 20025);
    }
}
