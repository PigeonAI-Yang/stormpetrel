use crate::daemon::compiler::{compile_pilot_config, compile_pilot_config_with_tun};
use crate::daemon::cutover::{BoxedDaemonFuture, PilotCutoverService};
use crate::daemon::model::{
    ApplyResponse, CutoverStatus, NodeProbeResult, NodeRole, PilotConfig, PilotNode,
    PilotRuntimeResponse, PilotRuntimeSettings, PilotStore, StartCutoverRequest,
    UpdatePilotRuntimeSettingsRequest, CLASH_VERGE_CONFLICT_MESSAGE,
    SIMPLE_CONNECTION_STATE_CONNECTED, SIMPLE_CONNECTION_STATE_DISCONNECTED,
};
use crate::daemon::runtime::PilotRuntimeService;
use crate::daemon::store::{
    default_connection_state_path, load_connection_state, load_pilot_store, save_connection_state,
    save_pilot_store,
};
use regex::Regex;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

fn informational_patterns() -> &'static [Regex] {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        [
            r"(?i)(剩余|剩下|可用|已用|使用).{0,5}流量|流量.{0,5}(剩余|剩下|总量|使用)",
            r"(?i)(套餐|订阅|账号).{0,8}(到期|过期|有效|续费)|(到期|过期|有效|续费).{0,8}(套餐|订阅|账号)",
            r"(?i)(官网|官方网站|官方站|网址|网站|订阅地址|邀请链接|注册地址)",
            r"(?i)(广告|推广|优惠|折扣|活动|返利|红包|拼车)",
            r"(?i)(客服|工单|公告|通知|教程|文档|帮助中心|用户中心)",
            r"(?i)(qq群|微信群|电报群|tg群|telegram群|频道)",
            r"(?i)(请勿|不要使用|不要用|禁止).{0,12}(连接|使用)",
        ]
        .iter()
        .map(|pattern| Regex::new(pattern).expect("informational node regex must compile"))
        .collect()
    })
}

pub fn is_informational_node_name(name: &str) -> bool {
    let normalized = name.trim().to_lowercase();
    informational_patterns()
        .iter()
        .any(|pattern| pattern.is_match(&normalized))
}

fn is_placeholder_server(server: &str) -> bool {
    let trimmed = server.trim().to_lowercase();
    let normalized = trimmed
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(&trimmed);
    normalized == "localhost"
        || normalized == "0.0.0.0"
        || normalized == "::1"
        || normalized.starts_with("127.")
}

pub fn is_informational_node(node: &PilotNode) -> bool {
    is_informational_node_name(&node.name) || is_placeholder_server(&node.server)
}

pub fn is_simple_connectable_node(node: &PilotNode) -> bool {
    node.enabled && node.role != NodeRole::Relay && !is_informational_node(node)
}

pub fn fastest_simple_node_id(
    nodes: &[PilotNode],
    statuses: &HashMap<String, NodeProbeResult>,
) -> Option<String> {
    let mut fastest: Option<(&PilotNode, u64)> = None;
    for node in nodes.iter().filter(|node| is_simple_connectable_node(node)) {
        let Some(probe) = statuses.get(&node.id) else {
            continue;
        };
        if !probe.alive {
            continue;
        }
        let Some(delay_ms) = probe.delay_ms else {
            continue;
        };
        let replace = match fastest {
            None => true,
            Some((current, current_delay)) => {
                delay_ms < current_delay || (delay_ms == current_delay && node.name < current.name)
            }
        };
        if replace {
            fastest = Some((node, delay_ms));
        }
    }
    fastest.map(|(node, _)| node.id.clone())
}

pub trait SimpleRuntimeAdapter: Send + Sync {
    fn get_settings<'a>(&'a self) -> BoxedDaemonFuture<'a, Result<PilotRuntimeSettings, String>>;
    fn update_settings<'a>(
        &'a self,
        input: UpdatePilotRuntimeSettingsRequest,
    ) -> BoxedDaemonFuture<'a, Result<(), String>>;
    fn apply_managed_config<'a>(&'a self, yaml: &'a str) -> BoxedDaemonFuture<'a, ApplyResponse>;
    fn restore_managed_mode<'a>(&'a self) -> BoxedDaemonFuture<'a, Result<(), String>>;
    fn runtime_response<'a>(&'a self)
        -> BoxedDaemonFuture<'a, Result<PilotRuntimeResponse, String>>;
}

pub struct ManagedSimpleRuntimeAdapter {
    runtime: PilotRuntimeService,
}

impl ManagedSimpleRuntimeAdapter {
    pub fn new(runtime: PilotRuntimeService) -> Self {
        Self { runtime }
    }
}

impl SimpleRuntimeAdapter for ManagedSimpleRuntimeAdapter {
    fn get_settings<'a>(&'a self) -> BoxedDaemonFuture<'a, Result<PilotRuntimeSettings, String>> {
        Box::pin(async move { self.runtime.get_settings() })
    }

    fn update_settings<'a>(
        &'a self,
        input: UpdatePilotRuntimeSettingsRequest,
    ) -> BoxedDaemonFuture<'a, Result<(), String>> {
        Box::pin(async move {
            self.runtime
                .update_settings(input)
                .await
                .map(|_| ())
        })
    }

    fn apply_managed_config<'a>(&'a self, yaml: &'a str) -> BoxedDaemonFuture<'a, ApplyResponse> {
        Box::pin(async move { self.runtime.apply_managed_config(yaml).await })
    }

    fn restore_managed_mode<'a>(&'a self) -> BoxedDaemonFuture<'a, Result<(), String>> {
        Box::pin(async move { self.runtime.restore_managed_mode().await })
    }

    fn runtime_response<'a>(
        &'a self,
    ) -> BoxedDaemonFuture<'a, Result<PilotRuntimeResponse, String>> {
        Box::pin(async move { self.runtime.runtime_response() })
    }
}

pub trait SimpleCutoverAdapter: Send + Sync {
    fn start<'a>(
        &'a self,
        input: StartCutoverRequest,
    ) -> BoxedDaemonFuture<'a, Result<CutoverStatus, String>>;
    fn status<'a>(&'a self) -> BoxedDaemonFuture<'a, CutoverStatus>;
}

pub struct ManagedSimpleCutoverAdapter {
    cutover: PilotCutoverService,
}

impl ManagedSimpleCutoverAdapter {
    pub fn new(cutover: PilotCutoverService) -> Self {
        Self { cutover }
    }
}

impl SimpleCutoverAdapter for ManagedSimpleCutoverAdapter {
    fn start<'a>(
        &'a self,
        input: StartCutoverRequest,
    ) -> BoxedDaemonFuture<'a, Result<CutoverStatus, String>> {
        Box::pin(async move { self.cutover.start(input).await })
    }

    fn status<'a>(&'a self) -> BoxedDaemonFuture<'a, CutoverStatus> {
        Box::pin(async move { self.cutover.status().await })
    }
}

#[derive(Debug)]
pub struct SimpleConnectionSnapshot {
    pub store: PilotStore,
    pub runtime: PilotRuntimeResponse,
    pub cutover: CutoverStatus,
}

fn connection_failure() -> String {
    "连接没有成功，已恢复之前状态。请刷新节点或换一个节点再试".to_string()
}

#[derive(Clone)]
pub struct SimpleConnectionService {
    runtime: Arc<dyn SimpleRuntimeAdapter>,
    cutover: Arc<dyn SimpleCutoverAdapter>,
    pilot_store_path: PathBuf,
    connection_state_path: PathBuf,
}

impl SimpleConnectionService {
    pub fn new(
        runtime: Arc<dyn SimpleRuntimeAdapter>,
        cutover: Arc<dyn SimpleCutoverAdapter>,
        pilot_store_path: PathBuf,
    ) -> Self {
        Self {
            runtime,
            cutover,
            connection_state_path: default_connection_state_path(&pilot_store_path),
            pilot_store_path,
        }
    }

    pub fn production(
        runtime: PilotRuntimeService,
        cutover: PilotCutoverService,
        pilot_store_path: PathBuf,
    ) -> Self {
        Self::new(
            Arc::new(ManagedSimpleRuntimeAdapter::new(runtime)),
            Arc::new(ManagedSimpleCutoverAdapter::new(cutover)),
            pilot_store_path,
        )
    }


    async fn ensure_clash_verge_not_running(&self) -> Result<(), String> {
        let runtime = self.runtime.runtime_response().await?;
        if runtime.clash_verge.running {
            return Err(CLASH_VERGE_CONFLICT_MESSAGE.to_string());
        }
        Ok(())
    }

    fn persist_state(&self, state: &str, store: &PilotStore) -> Result<(), String> {
        save_connection_state(
            &self.connection_state_path,
            state,
            Some(store.config.daily_failover.primary_id.clone()),
        )
        .map(|_| ())
    }


    async fn disable_persisted_takeover(&self) -> Result<(), String> {
        let settings = self.runtime.get_settings().await?;
        if !settings.tun.enabled && !settings.system_proxy {
            return Ok(());
        }
        let mut tun = settings.tun.clone();
        tun.enabled = false;
        self.runtime
            .update_settings(UpdatePilotRuntimeSettingsRequest {
                managed_mode: None,
                windows_autostart: None,
                system_proxy: Some(false),
                tun: Some(tun),
            })
            .await
    }

    pub async fn restore_last_connection(&self) -> Result<bool, String> {
        let Some(state) = load_connection_state(&self.connection_state_path)? else {
            self.disable_persisted_takeover().await?;
            return Ok(false);
        };
        if state.state != SIMPLE_CONNECTION_STATE_CONNECTED {
            self.disable_persisted_takeover().await?;
            return Ok(false);
        }
        match self.connect(None).await {
            Ok(_) => Ok(true),
            Err(error) => {
                let _ = self.disable_persisted_takeover().await;
                Err(error)
            }
        }
    }

    fn require_store(&self) -> Result<PilotStore, String> {
        load_pilot_store(&self.pilot_store_path)?
            .ok_or_else(|| "还没有导入配置，请先导入 Clash Verge 配置".to_string())
    }

    fn save_selected_node(&self, store: &PilotStore, node_id: &str) -> Result<PilotStore, String> {
        let node = store
            .config
            .nodes
            .iter()
            .find(|candidate| candidate.id == node_id)
            .ok_or_else(|| "这个节点不在已导入的列表里，请刷新后再试".to_string())?;
        if !is_simple_connectable_node(node) {
            return Err("这个节点现在不能作为出口，请换一个节点".to_string());
        }
        let mut candidate: PilotConfig = store.config.clone();
        candidate.daily_failover.primary_id = node.id.clone();
        candidate
            .daily_failover
            .backup_ids
            .retain(|backup_id| backup_id != &node.id);
        compile_pilot_config(&candidate).map_err(|error| error.to_string())?;
        let mut next = store.clone();
        next.config = candidate;
        save_pilot_store(&self.pilot_store_path, &next)
    }

    async fn apply_if_managed(&self, store: &PilotStore) -> Result<(), String> {
        let settings = self.runtime.get_settings().await?;
        if !settings.managed_mode {
            return Ok(());
        }
        let compiled = compile_pilot_config_with_tun(&store.config, &settings.tun)
            .map_err(|error| error.to_string())?;
        let applied = self.runtime.apply_managed_config(&compiled.yaml).await;
        if !applied.applied {
            return Err(applied
                .diagnostics
                .first()
                .map(|entry| entry.message.clone())
                .unwrap_or_else(|| "节点切换没有生效，请再试一次".to_string()));
        }
        Ok(())
    }

    async fn snapshot(&self, store: PilotStore) -> Result<SimpleConnectionSnapshot, String> {
        Ok(SimpleConnectionSnapshot {
            store,
            runtime: self.runtime.runtime_response().await?,
            cutover: self.cutover.status().await,
        })
    }

    pub async fn select_node(&self, node_id: &str) -> Result<SimpleConnectionSnapshot, String> {
        self.ensure_clash_verge_not_running().await?;
        let store = self.require_store()?;
        let selected = self.save_selected_node(&store, node_id)?;
        self.apply_if_managed(&selected).await?;
        let snapshot = self.snapshot(selected.clone()).await?;
        if snapshot.runtime.settings.tun.enabled && snapshot.runtime.supervisor.running {
            self.persist_state(SIMPLE_CONNECTION_STATE_CONNECTED, &selected)?;
        }
        Ok(snapshot)
    }

    pub async fn connect(&self, node_id: Option<&str>) -> Result<SimpleConnectionSnapshot, String> {
        self.ensure_clash_verge_not_running().await?;
        let store = self.require_store()?;
        let target_node_id = match node_id {
            Some(node_id) => node_id.to_string(),
            None => fastest_simple_node_id(&store.config.nodes, &store.statuses)
                .ok_or_else(|| "还没有测到能用的节点，请先点“刷新”".to_string())?,
        };
        let selected = self.save_selected_node(&store, &target_node_id)?;

        let mut settings = self.runtime.get_settings().await?;
        let mut restored_existing_managed_mode = false;
        if !settings.managed_mode {
            self.runtime
                .update_settings(UpdatePilotRuntimeSettingsRequest {
                    managed_mode: Some(true),
                    windows_autostart: None,
                    system_proxy: None,
                    tun: None,
                })
                .await
                .map_err(|error| format!("连接没有成功：{error}"))?;
        } else {
            self.runtime
                .restore_managed_mode()
                .await
                .map_err(|error| format!("连接没有成功：{error}"))?;
            restored_existing_managed_mode = true;
        }

        settings = self.runtime.get_settings().await?;
        if settings.tun.enabled {
            if !restored_existing_managed_mode {
                self.apply_if_managed(&selected).await?;
            }
        } else {
            let started = self
                .cutover
                .start(StartCutoverRequest {
                    timeout_sec: 30,
                    auto_confirm: true,
                })
                .await;
            if started.is_err() {
                return Err(connection_failure());
            }
            if !self.runtime.get_settings().await?.tun.enabled {
                return Err(connection_failure());
            }
        }
        self.persist_state(SIMPLE_CONNECTION_STATE_CONNECTED, &selected)?;
        self.snapshot(selected).await
    }

    pub async fn disconnect(&self) -> Result<SimpleConnectionSnapshot, String> {
        let store = self.require_store()?;
        let settings = self.runtime.get_settings().await?;
        if settings.tun.enabled || settings.system_proxy {
            let mut tun = settings.tun.clone();
            tun.enabled = false;
            self.runtime
                .update_settings(UpdatePilotRuntimeSettingsRequest {
                    managed_mode: None,
                    windows_autostart: None,
                    system_proxy: Some(false),
                    tun: Some(tun),
                })
                .await
                .map_err(|_| "断开没有完成，请再试一次".to_string())?;
        }
        self.persist_state(SIMPLE_CONNECTION_STATE_DISCONNECTED, &store)?;
        self.snapshot(store).await
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use crate::daemon::model::{
        ClashVergeDetection, CutoverAuditEntry, CutoverPhase, CutoverSelfCheck, LayerServiceMode,
        RuntimeProxyGroup, SupervisorHealth, SupervisorStatus, ValidateResponse,
    };
    use crate::daemon::util::now_iso;
    use serde_json::json;
    use std::path::Path;
    use std::sync::Mutex;
    use uuid::Uuid;

    pub(crate) struct MemorySimpleRuntime {
        settings: Mutex<PilotRuntimeSettings>,
        running: Mutex<bool>,
        applied_yamls: Mutex<Vec<String>>,
        clash_verge_running: Mutex<bool>,
    }

    impl MemorySimpleRuntime {
        pub(crate) fn new(settings: PilotRuntimeSettings) -> Self {
            Self {
                settings: Mutex::new(settings),
                running: Mutex::new(false),
                applied_yamls: Mutex::new(Vec::new()),
                clash_verge_running: Mutex::new(false),
            }
        }

        pub(crate) fn settings(&self) -> PilotRuntimeSettings {
            self.settings.lock().expect("settings lock").clone()
        }


        pub(crate) fn set_clash_verge_running(&self, running: bool) {
            *self.clash_verge_running.lock().expect("clash verge lock") = running;
        }

        pub(crate) fn applied_yamls(&self) -> Vec<String> {
            self.applied_yamls.lock().expect("applied lock").clone()
        }
    }

    impl SimpleRuntimeAdapter for MemorySimpleRuntime {
        fn get_settings<'a>(&'a self) -> BoxedDaemonFuture<'a, Result<PilotRuntimeSettings, String>> {
            Box::pin(async move { Ok(self.settings()) })
        }

        fn update_settings<'a>(
            &'a self,
            input: UpdatePilotRuntimeSettingsRequest,
        ) -> BoxedDaemonFuture<'a, Result<(), String>> {
            Box::pin(async move {
                let current = self.settings();
                let mut next = current.clone();
                if let Some(value) = input.managed_mode {
                    next.managed_mode = value;
                }
                if let Some(value) = input.windows_autostart {
                    next.windows_autostart = value;
                }
                if let Some(value) = input.system_proxy {
                    next.system_proxy = value;
                }
                if let Some(value) = input.tun {
                    next.tun = value;
                }
                if current.managed_mode && !next.managed_mode {
                    next.system_proxy = false;
                    next.tun.enabled = false;
                }
                if next.managed_mode != current.managed_mode {
                    *self.running.lock().expect("running lock") = next.managed_mode;
                }
                *self.settings.lock().expect("settings lock") = next;
                Ok(())
            })
        }

        fn apply_managed_config<'a>(&'a self, yaml: &'a str) -> BoxedDaemonFuture<'a, ApplyResponse> {
            Box::pin(async move {
                self.applied_yamls
                    .lock()
                    .expect("applied lock")
                    .push(yaml.to_string());
                ApplyResponse {
                    applied: true,
                    valid: true,
                    reloaded: true,
                    rolled_back: false,
                    target_path: "memory.yaml".to_string(),
                    backup_path: None,
                    validation: ValidateResponse {
                        valid: true,
                        exit_code: Some(0),
                        stdout: "ok".to_string(),
                        stderr: String::new(),
                        diagnostics: Vec::new(),
                    },
                    diagnostics: Vec::new(),
                }
            })
        }

        fn restore_managed_mode<'a>(&'a self) -> BoxedDaemonFuture<'a, Result<(), String>> {
            Box::pin(async move {
                if self.settings().managed_mode {
                    *self.running.lock().expect("running lock") = true;
                }
                Ok(())
            })
        }

        fn runtime_response<'a>(
            &'a self,
        ) -> BoxedDaemonFuture<'a, Result<PilotRuntimeResponse, String>> {
            Box::pin(async move {
                let running = *self.running.lock().expect("running lock");
                Ok(PilotRuntimeResponse {
                    generated_at: now_iso(),
                    service_mode: LayerServiceMode::ManagedSidecar,
                    settings: self.settings(),
                    clash_verge: ClashVergeDetection {
                        running: *self.clash_verge_running.lock().expect("clash verge lock"),
                        processes: Vec::new(),
                        notice: None,
                    },
                    supervisor: SupervisorStatus {
                        health: if running {
                            SupervisorHealth::Running
                        } else {
                            SupervisorHealth::Stopped
                        },
                        running,
                        pid: None,
                        runtime_dir: "memory-runtime".to_string(),
                        active_config_path: "memory.yaml".to_string(),
                        last_known_good_path: "memory-good.yaml".to_string(),
                        last_known_good_updated_at: None,
                        controller_url: "http://127.0.0.1:19090".to_string(),
                        mixed_port: 17890,
                        restart_count: 0,
                        consecutive_failure_count: 0,
                        recovery_count: 0,
                        last_recovery_reason: None,
                        last_recovery_at: None,
                        last_exit_reason: None,
                        last_error: None,
                        rollback_active: false,
                        notice: None,
                    },
                    system_proxy_owned: false,
                    notices: Vec::new(),
                    proxy_groups: Vec::<RuntimeProxyGroup>::new(),
                })
            })
        }
    }

    pub(crate) struct MemorySimpleCutover {
        runtime: Arc<MemorySimpleRuntime>,
        start_inputs: Mutex<Vec<StartCutoverRequest>>,
        status: Mutex<CutoverStatus>,
    }

    impl MemorySimpleCutover {
        pub(crate) fn new(runtime: Arc<MemorySimpleRuntime>) -> Self {
            Self {
                runtime,
                start_inputs: Mutex::new(Vec::new()),
                status: Mutex::new(CutoverStatus {
                    phase: CutoverPhase::Idle,
                    running: false,
                    started_at: None,
                    updated_at: now_iso(),
                    confirmation_deadline_at: None,
                    backup_dir: None,
                    timeout_sec: 30,
                    auto_confirm: false,
                    failure_reason: None,
                    self_check: None,
                    audit: Vec::new(),
                }),
            }
        }

        pub(crate) fn start_inputs(&self) -> Vec<(u64, bool)> {
            self.start_inputs
                .lock()
                .expect("start inputs lock")
                .iter()
                .map(|input| (input.timeout_sec, input.auto_confirm))
                .collect()
        }
    }

    impl SimpleCutoverAdapter for MemorySimpleCutover {
        fn start<'a>(
            &'a self,
            input: StartCutoverRequest,
        ) -> BoxedDaemonFuture<'a, Result<CutoverStatus, String>> {
            Box::pin(async move {
                self.start_inputs
                    .lock()
                    .expect("start inputs lock")
                    .push(input);
                let mut tun = self.runtime.settings().tun;
                tun.enabled = true;
                self.runtime
                    .update_settings(UpdatePilotRuntimeSettingsRequest {
                        managed_mode: None,
                        windows_autostart: None,
                        system_proxy: None,
                        tun: Some(tun),
                    })
                    .await?;
                let mut status = self.status.lock().expect("cutover status lock").clone();
                status.phase = CutoverPhase::Committed;
                status.running = false;
                status.updated_at = now_iso();
                status.self_check = Some(CutoverSelfCheck {
                    kernel_healthy: true,
                    controller_reachable: true,
                    exit_ip_probe: true,
                    detail: None,
                });

                status.audit.push(CutoverAuditEntry {
                    at: now_iso(),
                    step: "测试".to_string(),
                    message: "memory cutover committed".to_string(),
                });
                *self.status.lock().expect("cutover status lock") = status.clone();
                Ok(status)
            })
        }

        fn status<'a>(&'a self) -> BoxedDaemonFuture<'a, CutoverStatus> {
            Box::pin(async move { self.status.lock().expect("cutover status lock").clone() })
        }
    }

    pub(crate) fn temporary_directory(prefix: &str) -> PathBuf {
        let directory = std::env::temp_dir().join(format!(
            "{}-{}-{}",
            prefix,
            std::process::id(),
            Uuid::new_v4()
        ));
        std::fs::create_dir_all(&directory).expect("test directory should be created");
        directory
    }

    fn test_node(id: &str, name: &str, server: &str, port: u32) -> PilotNode {
        PilotNode {
            id: id.to_string(),
            name: name.to_string(),
            node_type: "ss".to_string(),
            server: server.to_string(),
            port,
            role: NodeRole::Direct,
            enabled: true,
            raw_config: json!({"cipher":"aes-128-gcm","password":"secret"}),
        }
    }

    pub(crate) fn simple_test_config() -> PilotConfig {
        PilotConfig {
            nodes: vec![
                test_node("direct-main", "香港 01", "main.example.test", 1443),
                test_node("direct-fast", "日本 02", "fast.example.test", 2443),
                test_node("info-traffic", "剩余流量：99 GB", "info.example.test", 3443),
            ],
            chains: Vec::new(),
            ai_lock: crate::daemon::model::AiLockPolicy {
                enabled: false,
                target_id: "direct-main".to_string(),
                domains: vec!["openai.com".to_string()],
                circuit_breaker: "REJECT".to_string(),
                pinned_exit_ip: None,
                pinned_exit_country: None,
                pinned_at: None,
                drifted_exit_ip: None,
                drifted_exit_country: None,
                drift_detected_at: None,
            },
            daily_failover: crate::daemon::model::DailyFailoverPolicy {
                primary_id: "direct-main".to_string(),
                backup_ids: Vec::new(),
                health_check_url: "http://www.gstatic.com/generate_204".to_string(),
                interval_sec: 60,
                tolerance_ms: 100,
            },
            base_config: json!({}),
        }
    }

    fn probe(name: &str, delay_ms: u64) -> NodeProbeResult {
        NodeProbeResult {
            name: name.to_string(),
            alive: true,
            delay_ms: Some(delay_ms),
            exit_ip: Some("203.0.113.20".to_string()),
            exit_country: Some("JP".to_string()),
            checked_at: now_iso(),
            error: None,
        }
    }

    pub(crate) fn seed_simple_store(directory: &Path, include_statuses: bool) -> PathBuf {
        let mut statuses = HashMap::new();
        if include_statuses {
            statuses.insert("direct-main".to_string(), probe("香港 01", 95));
            statuses.insert("direct-fast".to_string(), probe("日本 02", 38));
            statuses.insert("info-traffic".to_string(), probe("剩余流量：99 GB", 1));
        }
        let store = PilotStore {
            version: 1,
            imported_at: now_iso(),
            source_path: Some("fixture.yaml".to_string()),
            config: simple_test_config(),
            unsupported: Vec::new(),
            statuses,
        };
        let store_path = directory.join("pilot-model.json");
        save_pilot_store(&store_path, &store).expect("simple test store should be seeded");
        store_path
    }

    pub(crate) struct SimpleHarness {
        pub(crate) service: SimpleConnectionService,
        pub(crate) runtime: Arc<MemorySimpleRuntime>,
        pub(crate) cutover: Arc<MemorySimpleCutover>,
        pub(crate) store_path: PathBuf,
        pub(crate) directory: PathBuf,
    }

    impl Drop for SimpleHarness {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.directory);
        }
    }

    pub(crate) fn simple_harness(
        settings: PilotRuntimeSettings,
        include_statuses: bool,
    ) -> SimpleHarness {
        let directory = temporary_directory("stormpetrel-simple-rust-test");
        let store_path = seed_simple_store(&directory, include_statuses);
        let runtime = Arc::new(MemorySimpleRuntime::new(settings));
        let cutover = Arc::new(MemorySimpleCutover::new(runtime.clone()));
        let service = SimpleConnectionService::new(
            runtime.clone(),
            cutover.clone(),
            store_path.clone(),
        );
        SimpleHarness {
            service,
            runtime,
            cutover,
            store_path,
            directory,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::*;
    use super::*;
    use crate::daemon::store::{load_connection_state, load_pilot_store, save_connection_state};

    #[test]
    fn informational_filter_removes_subscription_noise_and_placeholder_servers() {
        assert!(is_informational_node_name("剩余流量：88.8 GB"));
        assert!(is_informational_node_name("套餐到期：2027-01-01"));
        assert!(is_informational_node_name("官网地址：example.com"));
        assert!(is_informational_node_name("新年优惠活动"));
        assert!(!is_informational_node_name("香港 01"));

        let mut node = simple_test_config().nodes.remove(0);
        assert!(is_simple_connectable_node(&node));
        node.server = "127.0.0.1".to_string();
        assert!(!is_simple_connectable_node(&node));
    }

    #[test]
    fn fastest_node_uses_measured_real_nodes_and_ignores_informational_entries() {
        let config = simple_test_config();
        let directory = temporary_directory("stormpetrel-simple-fastest-test");
        let store_path = seed_simple_store(&directory, true);
        let store = load_pilot_store(&store_path)
            .expect("store should load")
            .expect("store should exist");
        assert_eq!(
            fastest_simple_node_id(&config.nodes, &store.statuses),
            Some("direct-fast".to_string())
        );
        let _ = std::fs::remove_dir_all(directory);
    }

    #[tokio::test]
    async fn connect_selects_fastest_real_node_and_uses_auto_confirmed_cutover() {
        let harness = simple_harness(PilotRuntimeSettings::default(), true);

        let snapshot = harness
            .service
            .connect(None)
            .await
            .expect("simple connect should succeed");

        assert!(snapshot.runtime.settings.managed_mode);
        assert!(snapshot.runtime.settings.tun.enabled);
        assert!(snapshot.runtime.supervisor.running);
        assert_eq!(harness.cutover.start_inputs(), vec![(30, true)]);
        let store = load_pilot_store(&harness.store_path)
            .expect("store should load")
            .expect("store should exist");
        assert_eq!(store.config.daily_failover.primary_id, "direct-fast");
    }

    #[tokio::test]
    async fn select_reapplies_immediately_while_connected_without_dropping_takeover() {
        let harness = simple_harness(PilotRuntimeSettings::default(), true);
        harness
            .service
            .connect(None)
            .await
            .expect("connect should succeed");

        let snapshot = harness
            .service
            .select_node("direct-main")
            .await
            .expect("select should succeed");

        assert!(snapshot.runtime.settings.tun.enabled);
        assert!(snapshot.runtime.supervisor.running);
        let store = load_pilot_store(&harness.store_path)
            .expect("store should load")
            .expect("store should exist");
        assert_eq!(store.config.daily_failover.primary_id, "direct-main");
        let applied = harness.runtime.applied_yamls();
        let last = applied.last().expect("select should apply managed yaml");
        assert!(last.contains("tun:"));
        let document: serde_yaml::Value = serde_yaml::from_str(last).expect("applied yaml should parse");
        let groups = document["proxy-groups"]
            .as_sequence()
            .expect("proxy groups should be a sequence");
        let daily = groups
            .iter()
            .find(|group| group["name"].as_str() == Some("DAILY-AUTO"))
            .expect("daily group should exist");
        assert_eq!(
            daily["proxies"][0].as_str(),
            Some("香港 01"),
            "selected node must lead DAILY-AUTO"
        );
    }

    #[tokio::test]
    async fn disconnect_turns_off_takeover_and_proxy_without_stopping_managed_app_state() {
        let mut settings = PilotRuntimeSettings::default();
        settings.managed_mode = true;
        settings.system_proxy = true;
        settings.tun.enabled = true;
        let harness = simple_harness(settings, true);

        let snapshot = harness
            .service
            .disconnect()
            .await
            .expect("disconnect should succeed");

        assert!(snapshot.runtime.settings.managed_mode);
        assert!(!snapshot.runtime.settings.system_proxy);
        assert!(!snapshot.runtime.settings.tun.enabled);
    }

    #[tokio::test]
    async fn connect_fails_closed_when_no_usable_measured_node_exists() {
        let harness = simple_harness(PilotRuntimeSettings::default(), false);

        let error = harness
            .service
            .connect(None)
            .await
            .expect_err("connect without measured nodes must fail");

        assert!(error.contains("请先点“刷新”"));
        assert!(!harness.runtime.settings().managed_mode);
        assert!(harness.cutover.start_inputs().is_empty());
    }


    #[tokio::test]
    async fn connect_and_disconnect_persist_last_connection_state_on_disk() {
        let harness = simple_harness(PilotRuntimeSettings::default(), true);

        harness
            .service
            .connect(None)
            .await
            .expect("connect should succeed");
        let state = load_connection_state(&harness.directory.join("connection-state.json"))
            .expect("connection state should load")
            .expect("connection state should exist");
        assert_eq!(state.state, SIMPLE_CONNECTION_STATE_CONNECTED);
        assert_eq!(state.selected_node_id.as_deref(), Some("direct-fast"));

        harness
            .service
            .disconnect()
            .await
            .expect("disconnect should succeed");
        let state = load_connection_state(&harness.directory.join("connection-state.json"))
            .expect("connection state should load")
            .expect("connection state should exist");
        assert_eq!(state.state, SIMPLE_CONNECTION_STATE_DISCONNECTED);
        assert_eq!(state.selected_node_id.as_deref(), Some("direct-fast"));
    }

    #[tokio::test]
    async fn restore_last_connection_only_reconnects_a_persisted_connected_state() {
        let harness = simple_harness(PilotRuntimeSettings::default(), true);
        assert!(!harness
            .service
            .restore_last_connection()
            .await
            .expect("missing state means no automatic connection"));
        assert!(!harness.runtime.settings().managed_mode);

        save_connection_state(
            &harness.directory.join("connection-state.json"),
            SIMPLE_CONNECTION_STATE_DISCONNECTED,
            Some("direct-fast".to_string()),
        )
        .expect("disconnected state should save");
        assert!(!harness
            .service
            .restore_last_connection()
            .await
            .expect("disconnected state means no automatic connection"));
        assert!(!harness.runtime.settings().managed_mode);

        save_connection_state(
            &harness.directory.join("connection-state.json"),
            SIMPLE_CONNECTION_STATE_CONNECTED,
            Some("direct-fast".to_string()),
        )
        .expect("connected state should save");
        assert!(harness
            .service
            .restore_last_connection()
            .await
            .expect("connected state should restore"));
        assert!(harness.runtime.settings().managed_mode);
        assert!(harness.runtime.settings().tun.enabled);
    }



    #[tokio::test]
    async fn restore_connected_state_restarts_an_already_managed_kernel_before_connecting() {
        let mut settings = PilotRuntimeSettings::default();
        settings.managed_mode = true;
        let harness = simple_harness(settings, true);
        save_connection_state(
            &harness.directory.join("connection-state.json"),
            SIMPLE_CONNECTION_STATE_CONNECTED,
            Some("direct-fast".to_string()),
        )
        .expect("connected state should save");

        assert!(harness
            .service
            .restore_last_connection()
            .await
            .expect("connected state should restore"));
        let runtime = harness
            .runtime
            .runtime_response()
            .await
            .expect("runtime response should be available");
        assert!(runtime.supervisor.running);
        assert!(runtime.settings.tun.enabled);
    }

    #[tokio::test]
    async fn restore_without_connected_record_disables_legacy_persisted_takeover() {
        let mut settings = PilotRuntimeSettings::default();
        settings.managed_mode = true;
        settings.tun.enabled = true;
        let harness = simple_harness(settings, true);

        assert!(!harness
            .service
            .restore_last_connection()
            .await
            .expect("missing state means no automatic connection"));
        assert!(!harness.runtime.settings().tun.enabled);
    }

    #[tokio::test]
    async fn clash_verge_conflict_blocks_connect_select_and_restore_before_any_change() {
        let harness = simple_harness(PilotRuntimeSettings::default(), true);
        harness.runtime.set_clash_verge_running(true);

        let error = harness
            .service
            .connect(None)
            .await
            .expect_err("connect must stop while Clash Verge is running");
        assert_eq!(error, CLASH_VERGE_CONFLICT_MESSAGE);
        assert!(!harness.runtime.settings().managed_mode);
        assert!(harness.cutover.start_inputs().is_empty());
        assert!(load_connection_state(&harness.directory.join("connection-state.json"))
            .expect("state load should not fail")
            .is_none());

        let error = harness
            .service
            .select_node("direct-fast")
            .await
            .expect_err("select must stop while Clash Verge is running");
        assert_eq!(error, CLASH_VERGE_CONFLICT_MESSAGE);

        save_connection_state(
            &harness.directory.join("connection-state.json"),
            SIMPLE_CONNECTION_STATE_CONNECTED,
            Some("direct-fast".to_string()),
        )
        .expect("connected state should save");
        let error = harness
            .service
            .restore_last_connection()
            .await
            .expect_err("automatic restore must stop while Clash Verge is running");
        assert_eq!(error, CLASH_VERGE_CONFLICT_MESSAGE);
        assert!(!harness.runtime.settings().managed_mode);
    }
}
