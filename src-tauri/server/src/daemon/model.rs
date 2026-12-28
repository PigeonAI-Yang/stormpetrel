use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashMap;

pub const AI_LOCK_GROUP_NAME: &str = "AI-LOCK";
pub const DAILY_AUTO_GROUP_NAME: &str = "DAILY-AUTO";
pub const PROXY_GROUP_NAME: &str = "PROXY";
pub const EXIT_IP_PROBE_GROUP_NAME: &str = "STORM-PETREL-PROBE";
pub const EXIT_IP_PROBE_HOST: &str = "ipapi.co";
pub const EXIT_IP_PROBE_RULE: &str = "DOMAIN-SUFFIX,ipapi.co,STORM-PETREL-PROBE";
pub const AI_EXIT_IP_DRIFT_MESSAGE: &str = "检测到出口 IP 漂移，已自动拦截 AI 域名防串区";
pub const PILOT_CLIENT_HEADER_NAME: &str = "x-stormpetrel-client";
pub const PILOT_CLIENT_HEADER_VALUE: &str = "web/1";

pub fn default_ai_lock_domains() -> Vec<String> {
    [
        "openai.com",
        "chatgpt.com",
        "oaistatic.com",
        "oaiusercontent.com",
        "anthropic.com",
        "claude.ai",
    ]
    .iter()
    .map(ToString::to_string)
    .collect()
}

fn default_true() -> bool {
    true
}

fn empty_object() -> Value {
    Value::Object(Map::new())
}

fn default_circuit_breaker() -> String {
    "REJECT".to_string()
}

fn default_probe_url() -> String {
    "http://www.gstatic.com/generate_204".to_string()
}

fn default_probe_timeout() -> u64 {
    5000
}

fn default_concurrency() -> usize {
    4
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeRole {
    Direct,
    Relay,
    Landing,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PilotNode {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub node_type: String,
    pub server: String,
    pub port: u32,
    pub role: NodeRole,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(rename = "rawConfig", default = "empty_object")]
    pub raw_config: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PilotPublicNode {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub node_type: String,
    pub server: String,
    pub port: u32,
    pub role: NodeRole,
    pub enabled: bool,
}

impl From<&PilotNode> for PilotPublicNode {
    fn from(node: &PilotNode) -> Self {
        Self {
            id: node.id.clone(),
            name: node.name.clone(),
            node_type: node.node_type.clone(),
            server: node.server.clone(),
            port: node.port,
            role: node.role,
            enabled: node.enabled,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PilotChain {
    pub id: String,
    pub name: String,
    #[serde(rename = "relayNodeId", skip_serializing_if = "Option::is_none")]
    pub relay_node_id: Option<String>,
    #[serde(rename = "landingNodeId")]
    pub landing_node_id: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiLockPolicy {
    pub enabled: bool,
    #[serde(rename = "targetId")]
    pub target_id: String,
    #[serde(default = "default_ai_lock_domains")]
    pub domains: Vec<String>,
    #[serde(rename = "circuitBreaker", default = "default_circuit_breaker")]
    pub circuit_breaker: String,
    #[serde(rename = "pinnedExitIp", default)]
    pub pinned_exit_ip: Option<String>,
    #[serde(rename = "pinnedExitCountry", default)]
    pub pinned_exit_country: Option<String>,
    #[serde(rename = "pinnedAt", default)]
    pub pinned_at: Option<String>,
    #[serde(rename = "driftedExitIp", default)]
    pub drifted_exit_ip: Option<String>,
    #[serde(rename = "driftedExitCountry", default)]
    pub drifted_exit_country: Option<String>,
    #[serde(rename = "driftDetectedAt", default)]
    pub drift_detected_at: Option<String>,
}

pub fn ai_lock_has_exit_ip_drift(ai_lock: &AiLockPolicy) -> bool {
    ai_lock.pinned_exit_ip.is_some()
        && ai_lock.drifted_exit_ip.is_some()
        && ai_lock.drifted_exit_ip != ai_lock.pinned_exit_ip
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DailyFailoverPolicy {
    #[serde(rename = "primaryId")]
    pub primary_id: String,
    #[serde(rename = "backupIds", default)]
    pub backup_ids: Vec<String>,
    #[serde(rename = "healthCheckUrl")]
    pub health_check_url: String,
    #[serde(rename = "intervalSec")]
    pub interval_sec: u64,
    #[serde(rename = "toleranceMs")]
    pub tolerance_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PilotConfig {
    #[serde(default)]
    pub nodes: Vec<PilotNode>,
    #[serde(default)]
    pub chains: Vec<PilotChain>,
    #[serde(rename = "aiLock")]
    pub ai_lock: AiLockPolicy,
    #[serde(rename = "dailyFailover")]
    pub daily_failover: DailyFailoverPolicy,
    #[serde(rename = "baseConfig", default = "empty_object")]
    pub base_config: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PilotDiagnostic {
    pub stage: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompileResponse {
    pub yaml: String,
    pub diagnostics: Vec<PilotDiagnostic>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ValidateResponse {
    pub valid: bool,
    #[serde(rename = "exitCode")]
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub diagnostics: Vec<PilotDiagnostic>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplyResponse {
    pub applied: bool,
    pub valid: bool,
    pub reloaded: bool,
    #[serde(rename = "rolledBack")]
    pub rolled_back: bool,
    #[serde(rename = "targetPath")]
    pub target_path: String,
    #[serde(rename = "backupPath")]
    pub backup_path: Option<String>,
    pub validation: ValidateResponse,
    pub diagnostics: Vec<PilotDiagnostic>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RollbackExecution {
    #[serde(rename = "rolledBack")]
    pub rolled_back: bool,
    pub restored: bool,
    pub reloaded: bool,
    #[serde(rename = "targetPath")]
    pub target_path: String,
    #[serde(rename = "backupPath")]
    pub backup_path: Option<String>,
    pub validation: Option<ValidateResponse>,
    pub diagnostics: Vec<PilotDiagnostic>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeProbeResult {
    pub name: String,
    pub alive: bool,
    #[serde(rename = "delayMs")]
    pub delay_ms: Option<u64>,
    #[serde(rename = "exitIp")]
    pub exit_ip: Option<String>,
    #[serde(rename = "exitCountry")]
    pub exit_country: Option<String>,
    #[serde(rename = "checkedAt")]
    pub checked_at: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnsupportedClashEntry {
    pub name: String,
    #[serde(rename = "type")]
    pub entry_type: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PilotStore {
    pub version: u32,
    #[serde(rename = "importedAt")]
    pub imported_at: String,
    #[serde(rename = "sourcePath")]
    pub source_path: Option<String>,
    pub config: PilotConfig,
    #[serde(default)]
    pub unsupported: Vec<UnsupportedClashEntry>,
    #[serde(default)]
    pub statuses: HashMap<String, NodeProbeResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PilotPublicConfig {
    pub nodes: Vec<PilotPublicNode>,
    pub chains: Vec<PilotChain>,
    #[serde(rename = "aiLock")]
    pub ai_lock: AiLockPolicy,
    #[serde(rename = "aiLockExitIpDriftMessage")]
    pub ai_lock_exit_ip_drift_message: Option<String>,
    #[serde(rename = "dailyFailover")]
    pub daily_failover: DailyFailoverPolicy,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PilotPublicModel {
    pub version: u32,
    #[serde(rename = "importedAt")]
    pub imported_at: String,
    pub config: PilotPublicConfig,
    pub unsupported: Vec<UnsupportedClashEntry>,
    pub statuses: HashMap<String, NodeProbeResult>,
}

pub fn to_public_model(store: &PilotStore) -> PilotPublicModel {
    PilotPublicModel {
        version: 1,
        imported_at: store.imported_at.clone(),
        config: PilotPublicConfig {
            nodes: store
                .config
                .nodes
                .iter()
                .map(PilotPublicNode::from)
                .collect(),
            chains: store.config.chains.clone(),
            ai_lock: store.config.ai_lock.clone(),
            ai_lock_exit_ip_drift_message: ai_lock_has_exit_ip_drift(&store.config.ai_lock)
                .then(|| AI_EXIT_IP_DRIFT_MESSAGE.to_string()),
            daily_failover: store.config.daily_failover.clone(),
        },
        unsupported: store.unsupported.clone(),
        statuses: store.statuses.clone(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportClashResponse {
    #[serde(rename = "importedNodeCount")]
    pub imported_node_count: usize,
    #[serde(rename = "importedChainCount")]
    pub imported_chain_count: usize,
    #[serde(rename = "unsupportedCount")]
    pub unsupported_count: usize,
    pub unsupported: Vec<UnsupportedClashEntry>,
    pub model: PilotPublicModel,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreviewChainSummary {
    pub id: String,
    pub name: String,
    #[serde(rename = "relayNodeId")]
    pub relay_node_id: Option<String>,
    #[serde(rename = "relayName")]
    pub relay_name: Option<String>,
    #[serde(rename = "landingNodeId")]
    pub landing_node_id: String,
    #[serde(rename = "landingName")]
    pub landing_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreviewFallbackEntry {
    #[serde(rename = "targetId")]
    pub target_id: String,
    #[serde(rename = "targetName")]
    pub target_name: String,
    pub primary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreviewAiLockSummary {
    pub enabled: bool,
    #[serde(rename = "targetId")]
    pub target_id: String,
    #[serde(rename = "targetName")]
    pub target_name: String,
    #[serde(rename = "circuitBreaker")]
    pub circuit_breaker: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PilotPreviewSummary {
    #[serde(rename = "activeChains")]
    pub active_chains: Vec<PreviewChainSummary>,
    #[serde(rename = "pinnedAiDomains")]
    pub pinned_ai_domains: Vec<String>,
    #[serde(rename = "fallbackOrder")]
    pub fallback_order: Vec<PreviewFallbackEntry>,
    #[serde(rename = "aiLock")]
    pub ai_lock: PreviewAiLockSummary,
    #[serde(rename = "validationOk")]
    pub validation_ok: bool,
    #[serde(rename = "validationErrors")]
    pub validation_errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PilotYamlDiff {
    pub changed: bool,
    #[serde(rename = "addedLines")]
    pub added_lines: Vec<String>,
    #[serde(rename = "removedLines")]
    pub removed_lines: Vec<String>,
    pub unified: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PilotPreviewResponse {
    pub summary: PilotPreviewSummary,
    pub validation: ValidateResponse,
    #[serde(rename = "redactedYaml")]
    pub redacted_yaml: String,
    #[serde(rename = "redactedYamlPreview")]
    pub redacted_yaml_preview: String,
    #[serde(rename = "yamlDiff")]
    pub yaml_diff: PilotYamlDiff,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SupervisorHealth {
    Disabled,
    Stopped,
    Starting,
    Running,
    BackingOff,
    RollingBack,
    Degraded,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SupervisorStatus {
    pub health: SupervisorHealth,
    pub running: bool,
    pub pid: Option<u32>,
    #[serde(rename = "runtimeDir")]
    pub runtime_dir: String,
    #[serde(rename = "activeConfigPath")]
    pub active_config_path: String,
    #[serde(rename = "lastKnownGoodPath")]
    pub last_known_good_path: String,
    #[serde(rename = "lastKnownGoodUpdatedAt")]
    pub last_known_good_updated_at: Option<String>,
    #[serde(rename = "controllerUrl")]
    pub controller_url: String,
    #[serde(rename = "mixedPort")]
    pub mixed_port: u16,
    #[serde(rename = "restartCount")]
    pub restart_count: u32,
    #[serde(rename = "consecutiveFailureCount")]
    pub consecutive_failure_count: u32,
    #[serde(rename = "recoveryCount")]
    pub recovery_count: u32,
    #[serde(rename = "lastRecoveryReason")]
    pub last_recovery_reason: Option<String>,
    #[serde(rename = "lastRecoveryAt")]
    pub last_recovery_at: Option<String>,
    #[serde(rename = "lastExitReason")]
    pub last_exit_reason: Option<String>,
    #[serde(rename = "lastError")]
    pub last_error: Option<String>,
    #[serde(rename = "rollbackActive")]
    pub rollback_active: bool,
    pub notice: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClashVergeDetection {
    pub running: bool,
    pub processes: Vec<String>,
    pub notice: Option<String>,
}

fn default_tun_stack() -> String {
    "system".to_string()
}

fn default_dns_hijack() -> Vec<String> {
    vec!["any:53".to_string()]
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PilotTunSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_tun_stack")]
    pub stack: String,
    #[serde(rename = "autoRoute", default = "default_true")]
    pub auto_route: bool,
    #[serde(rename = "autoDetectInterface", default = "default_true")]
    pub auto_detect_interface: bool,
    #[serde(rename = "strictRoute", default)]
    pub strict_route: bool,
    #[serde(rename = "dnsHijack", default = "default_dns_hijack")]
    pub dns_hijack: Vec<String>,
}

impl Default for PilotTunSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            stack: default_tun_stack(),
            auto_route: true,
            auto_detect_interface: true,
            strict_route: false,
            dns_hijack: default_dns_hijack(),
        }
    }
}

fn default_windows_autostart() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PilotRuntimeSettings {
    #[serde(default)]
    #[serde(rename = "managedMode")]
    pub managed_mode: bool,
    #[serde(default = "default_windows_autostart")]
    #[serde(rename = "windowsAutostart")]
    pub windows_autostart: bool,
    #[serde(default)]
    #[serde(rename = "systemProxy")]
    pub system_proxy: bool,
    #[serde(default)]
    pub tun: PilotTunSettings,
}

impl Default for PilotRuntimeSettings {
    fn default() -> Self {
        Self {
            managed_mode: false,
            windows_autostart: true,
            system_proxy: false,
            tun: PilotTunSettings::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimpleConnectionState {
    pub version: u32,
    pub state: String,
    #[serde(rename = "selectedNodeId")]
    pub selected_node_id: Option<String>,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
}

pub const SIMPLE_CONNECTION_STATE_CONNECTED: &str = "connected";
pub const SIMPLE_CONNECTION_STATE_DISCONNECTED: &str = "disconnected";
pub const CLASH_VERGE_CONFLICT_MESSAGE: &str =
    "检测到 Clash Verge 正在运行，请先退出它的代理后再连接";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PilotRuntimeSettingsResponse {
    pub settings: PilotRuntimeSettings,
    #[serde(rename = "windowsAutostartSupported")]
    pub windows_autostart_supported: bool,
    #[serde(rename = "systemProxySupported")]
    pub system_proxy_supported: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeProxyGroup {
    pub name: String,
    pub now: Option<String>,
    pub alive: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LayerServiceMode {
    AttachedService,
    ManagedSidecar,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PilotRuntimeResponse {
    #[serde(rename = "generatedAt")]
    pub generated_at: String,
    #[serde(rename = "serviceMode")]
    pub service_mode: LayerServiceMode,
    pub settings: PilotRuntimeSettings,
    #[serde(rename = "clashVerge")]
    pub clash_verge: ClashVergeDetection,
    pub supervisor: SupervisorStatus,
    #[serde(rename = "systemProxyOwned")]
    pub system_proxy_owned: bool,
    pub notices: Vec<String>,
    #[serde(rename = "proxyGroups", default)]
    pub proxy_groups: Vec<RuntimeProxyGroup>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RollbackPilotResponse {
    #[serde(flatten)]
    pub execution: RollbackExecution,
    pub runtime: PilotRuntimeResponse,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RollbackAvailabilityResponse {
    pub available: bool,
    #[serde(rename = "managedMode")]
    pub managed_mode: bool,
    #[serde(rename = "backupPath")]
    pub backup_path: Option<String>,
    #[serde(rename = "updatedAt")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CutoverPhase {
    Idle,
    Preflight,
    BackingUp,
    StoppingClashVerge,
    ApplyingTun,
    SelfChecking,
    AwaitingConfirmation,
    Committing,
    Committed,
    RollingBack,
    RolledBack,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CutoverAuditEntry {
    pub at: String,
    pub step: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CutoverSelfCheck {
    #[serde(rename = "kernelHealthy")]
    pub kernel_healthy: bool,
    #[serde(rename = "controllerReachable")]
    pub controller_reachable: bool,
    #[serde(rename = "exitIpProbe")]
    pub exit_ip_probe: bool,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CutoverStatus {
    pub phase: CutoverPhase,
    pub running: bool,
    #[serde(rename = "startedAt")]
    pub started_at: Option<String>,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    #[serde(rename = "confirmationDeadlineAt")]
    pub confirmation_deadline_at: Option<String>,
    #[serde(rename = "backupDir")]
    pub backup_dir: Option<String>,
    #[serde(rename = "timeoutSec")]
    pub timeout_sec: u64,
    #[serde(rename = "autoConfirm")]
    pub auto_confirm: bool,
    #[serde(rename = "failureReason")]
    pub failure_reason: Option<String>,
    #[serde(rename = "selfCheck")]
    pub self_check: Option<CutoverSelfCheck>,
    pub audit: Vec<CutoverAuditEntry>,
}

fn default_cutover_timeout() -> u64 {
    30
}

#[derive(Debug, Clone, Deserialize)]
pub struct StartCutoverRequest {
    #[serde(rename = "timeoutSec", default = "default_cutover_timeout")]
    pub timeout_sec: u64,
    #[serde(rename = "autoConfirm", default)]
    pub auto_confirm: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimpleConnectRequest {
    #[serde(rename = "nodeId")]
    pub node_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimpleSelectNodeRequest {
    #[serde(rename = "nodeId")]
    pub node_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimpleConnectionResponse {
    pub connected: bool,
    #[serde(rename = "selectedNodeId")]
    pub selected_node_id: Option<String>,
    #[serde(rename = "selectedNodeName")]
    pub selected_node_name: Option<String>,
    pub model: PilotPublicModel,
    pub runtime: PilotRuntimeResponse,
    pub cutover: CutoverStatus,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreatePilotChainRequest {
    pub name: Option<String>,
    #[serde(rename = "relayNodeId")]
    pub relay_node_id: Option<String>,
    #[serde(rename = "landingNodeId")]
    pub landing_node_id: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn deserialize_nullable_identifier<'de, D>(
    deserializer: D,
) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    match value {
        None => Ok(Some(None)),
        Some(serde_json::Value::String(identifier)) => Ok(Some(Some(identifier))),
        Some(_) => Err(serde::de::Error::custom(
            "nullable identifier must be a string or null",
        )),
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpdatePilotChainRequest {
    pub name: Option<String>,
    #[serde(
        rename = "relayNodeId",
        default,
        deserialize_with = "deserialize_nullable_identifier"
    )]
    pub relay_node_id: Option<Option<String>>,
    #[serde(rename = "landingNodeId")]
    pub landing_node_id: Option<String>,
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpdatePilotNodeRequest {
    pub role: Option<NodeRole>,
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpdateAiLockRequest {
    pub enabled: Option<bool>,
    #[serde(rename = "targetId")]
    pub target_id: Option<String>,
    pub domains: Option<Vec<String>>,
    #[serde(rename = "confirmRepin")]
    pub confirm_repin: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpdateDailyFailoverRequest {
    #[serde(rename = "primaryId")]
    pub primary_id: Option<String>,
    #[serde(rename = "backupIds")]
    pub backup_ids: Option<Vec<String>>,
    #[serde(rename = "healthCheckUrl")]
    pub health_check_url: Option<String>,
    #[serde(rename = "intervalSec")]
    pub interval_sec: Option<u64>,
    #[serde(rename = "toleranceMs")]
    pub tolerance_ms: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpdatePilotRuntimeSettingsRequest {
    #[serde(rename = "managedMode")]
    pub managed_mode: Option<bool>,
    #[serde(rename = "windowsAutostart")]
    pub windows_autostart: Option<bool>,
    #[serde(rename = "systemProxy")]
    pub system_proxy: Option<bool>,
    pub tun: Option<PilotTunSettings>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ImportClashRequest {
    pub path: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CheckPilotNodesRequest {
    #[serde(rename = "nodeIds")]
    pub node_ids: Option<Vec<String>>,
    #[serde(rename = "timeoutMs", default = "default_probe_timeout")]
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProbeNodesRequest {
    pub names: Vec<String>,
    #[serde(default = "default_probe_url")]
    pub url: String,
    #[serde(rename = "timeoutMs", default = "default_probe_timeout")]
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PreviewPilotRequest {
    pub config: Option<PilotConfig>,
    pub chains: Option<Vec<PilotChain>>,
    #[serde(rename = "aiLock")]
    pub ai_lock: Option<AiLockPolicy>,
    #[serde(rename = "dailyFailover")]
    pub daily_failover: Option<DailyFailoverPolicy>,
    #[serde(rename = "targetPath")]
    pub target_path: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ApplyPilotRequest {
    pub config: Option<PilotConfig>,
    #[serde(rename = "targetPath")]
    pub target_path: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct RollbackPilotRequest {
    #[serde(rename = "targetPath")]
    pub target_path: Option<String>,
}

pub fn default_check_concurrency() -> usize {
    default_concurrency()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PilotModelResponse {
    pub model: Option<PilotPublicModel>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChainMutationResponse {
    pub chain: PilotChain,
    pub model: PilotPublicModel,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeMutationResponse {
    pub node: PilotPublicNode,
    pub model: PilotPublicModel,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PilotModelMutationResponse {
    pub model: PilotPublicModel,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckPilotNodesResponse {
    pub results: Vec<NodeProbeResult>,
    pub model: PilotPublicModel,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProbeNodesResponse {
    pub results: Vec<NodeProbeResult>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SelectProxyRequest {
    pub name: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpdateModeRequest {
    pub mode: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SetRuleStateRequest {
    pub index: u32,
    pub disabled: bool,
}
