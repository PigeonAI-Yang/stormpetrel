use crate::daemon::compiler::compile_pilot_config_with_tun;
use crate::daemon::mihomo::MihomoClient;
use crate::daemon::model::{
    ApplyResponse, CutoverAuditEntry, CutoverPhase, CutoverSelfCheck, CutoverStatus, PilotRuntimeSettings,
    PilotTunSettings,
    StartCutoverRequest, SupervisorHealth, UpdatePilotRuntimeSettingsRequest,
};
use crate::daemon::probe::MixedPortExitIpFetcher;
use crate::daemon::model::ValidateResponse;
use crate::daemon::reload::validate_config_yaml;
use crate::daemon::runtime::{detect_clash_verge, execute_command, PilotRuntimeService};
use crate::daemon::store::load_pilot_store;
use crate::daemon::util::now_iso;
use serde::{Deserialize, Serialize};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use tokio::sync::Mutex;
use uuid::Uuid;

pub type BoxedDaemonFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClashVergeCutoverSnapshot {
    pub running: bool,
    pub processes: Vec<String>,
    #[serde(rename = "capturedAt")]
    pub captured_at: String,
    #[serde(rename = "executablePath")]
    pub executable_path: Option<String>,
}

pub trait ClashVergeCutoverAdapter: Send + Sync {
    fn snapshot<'a>(&'a self) -> BoxedDaemonFuture<'a, Result<ClashVergeCutoverSnapshot, String>>;
    fn stop<'a>(
        &'a self,
        snapshot: &'a ClashVergeCutoverSnapshot,
    ) -> BoxedDaemonFuture<'a, Result<(), String>>;
    fn restore<'a>(
        &'a self,
        snapshot: &'a ClashVergeCutoverSnapshot,
    ) -> BoxedDaemonFuture<'a, Result<(), String>>;
}

pub trait CutoverConfigValidator: Send + Sync {
    fn validate<'a>(&'a self, yaml: &'a str) -> BoxedDaemonFuture<'a, ValidateResponse>;
}

pub trait CutoverSelfChecker: Send + Sync {
    fn check<'a>(&'a self) -> BoxedDaemonFuture<'a, CutoverSelfCheck>;
}

pub struct MihomoCutoverValidator;

impl CutoverConfigValidator for MihomoCutoverValidator {
    fn validate<'a>(&'a self, yaml: &'a str) -> BoxedDaemonFuture<'a, ValidateResponse> {
        Box::pin(async move { validate_config_yaml(yaml, None).await })
    }
}

pub struct WindowsClashVergeCutoverAdapter;

fn clash_verge_executable_path() -> Option<String> {
    if !cfg!(windows) {
        return None;
    }
    let mut candidates = Vec::new();
    if let Ok(root) = std::env::var("LOCALAPPDATA") {
        candidates.push(
            PathBuf::from(root)
                .join("Programs")
                .join("Clash Verge")
                .join("Clash Verge.exe"),
        );
    }
    if let Ok(root) = std::env::var("ProgramFiles") {
        candidates.push(
            PathBuf::from(root)
                .join("Clash Verge")
                .join("Clash Verge.exe"),
        );
    }
    if let Ok(root) = std::env::var("ProgramFiles(x86)") {
        candidates.push(
            PathBuf::from(root)
                .join("Clash Verge")
                .join("Clash Verge.exe"),
        );
    }
    candidates
        .into_iter()
        .find(|path| path.is_file())
        .map(|path| path.to_string_lossy().into_owned())
}

impl ClashVergeCutoverAdapter for WindowsClashVergeCutoverAdapter {
    fn snapshot<'a>(&'a self) -> BoxedDaemonFuture<'a, Result<ClashVergeCutoverSnapshot, String>> {
        Box::pin(async move {
            let detection = detect_clash_verge();
            Ok(ClashVergeCutoverSnapshot {
                running: detection.running,
                processes: detection.processes,
                captured_at: now_iso(),
                executable_path: clash_verge_executable_path(),
            })
        })
    }

    fn stop<'a>(
        &'a self,
        snapshot: &'a ClashVergeCutoverSnapshot,
    ) -> BoxedDaemonFuture<'a, Result<(), String>> {
        Box::pin(async move {
            if !snapshot.running {
                return Ok(());
            }
            if !cfg!(windows) {
                return Err("当前平台不能安全停止 Clash Verge，请手动停止后重试".to_string());
            }
            let mut unique = snapshot.processes.clone();
            unique.sort();
            unique.dedup();
            for process_name in unique.iter().take(16) {
                let result = execute_command("taskkill.exe", &["/IM", process_name, "/T"]);
                if let Some(error) = result.3 {
                    return Err(format!("停止 {process_name} 失败：{error}"));
                }
            }
            for _ in 0..40 {
                if !detect_clash_verge().running {
                    return Ok(());
                }
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            }
            if detect_clash_verge().running {
                return Err("Clash Verge 没有在限定时间内退出，已取消切换".to_string());
            }
            Ok(())
        })
    }

    fn restore<'a>(
        &'a self,
        snapshot: &'a ClashVergeCutoverSnapshot,
    ) -> BoxedDaemonFuture<'a, Result<(), String>> {
        Box::pin(async move {
            if !snapshot.running {
                return Ok(());
            }
            let Some(executable) = &snapshot.executable_path else {
                return Err("无法自动恢复 Clash Verge：未找到可执行文件，请手动启动".to_string());
            };
            if detect_clash_verge().running {
                return Ok(());
            }
            std::process::Command::new(executable)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .map(|_| ())
                .map_err(|error| format!("无法自动恢复 Clash Verge：{error}"))
        })
    }
}

pub trait CutoverRuntimeAdapter: Send + Sync {
    fn get_settings<'a>(&'a self) -> BoxedDaemonFuture<'a, Result<PilotRuntimeSettings, String>>;
    fn apply_managed_config<'a>(&'a self, yaml: &'a str) -> BoxedDaemonFuture<'a, ApplyResponse>;
    fn set_tun_settings<'a>(&'a self, tun: PilotTunSettings) -> BoxedDaemonFuture<'a, Result<(), String>>;
}

pub struct ManagedRuntimeCutoverAdapter {
    runtime: PilotRuntimeService,
}

impl ManagedRuntimeCutoverAdapter {
    pub fn new(runtime: PilotRuntimeService) -> Self {
        Self { runtime }
    }
}

impl CutoverRuntimeAdapter for ManagedRuntimeCutoverAdapter {
    fn get_settings<'a>(&'a self) -> BoxedDaemonFuture<'a, Result<PilotRuntimeSettings, String>> {
        Box::pin(async move { self.runtime.get_settings() })
    }

    fn apply_managed_config<'a>(&'a self, yaml: &'a str) -> BoxedDaemonFuture<'a, ApplyResponse> {
        Box::pin(async move { self.runtime.apply_managed_config(yaml).await })
    }

    fn set_tun_settings<'a>(&'a self, tun: PilotTunSettings) -> BoxedDaemonFuture<'a, Result<(), String>> {
        Box::pin(async move {
            self.runtime
                .update_settings(UpdatePilotRuntimeSettingsRequest {
                    managed_mode: None,
                    windows_autostart: None,
                    system_proxy: None,
                    tun: Some(tun),
                })
                .await
                .map(|_| ())
        })
    }
}

pub struct ManagedCutoverSelfChecker {
    runtime: PilotRuntimeService,
}

impl ManagedCutoverSelfChecker {
    pub fn new(runtime: PilotRuntimeService) -> Self {
        Self { runtime }
    }
}

impl CutoverSelfChecker for ManagedCutoverSelfChecker {
    fn check<'a>(&'a self) -> BoxedDaemonFuture<'a, CutoverSelfCheck> {
        Box::pin(async move {
            let supervisor = self.runtime.kernel_supervisor.status();
            let kernel_healthy =
                supervisor.running && supervisor.health != SupervisorHealth::Degraded && !supervisor.rollback_active;
            let mut controller_reachable = false;
            let mut exit_ip_probe = false;
            let mut details = Vec::new();
            if let Some(target) = self.runtime.managed_target().await {
                let client = MihomoClient::new(target);
                match client.version().await {
                    Ok(_) => {
                        controller_reachable = true;
                        match client.proxies().await {
                            Ok(proxies) => {
                                let group_types = ["Selector", "URLTest", "Fallback", "LoadBalance", "Relay"];
                                let probe_target = proxies
                                    .iter()
                                    .find(|proxy| !group_types.contains(&proxy.entry_type.as_str()))
                                    .map(|proxy| proxy.name.clone())
                                    .unwrap_or_else(|| "DIRECT".to_string());
                                match MixedPortExitIpFetcher::new(client).fetch(&probe_target).await {
                                    Ok(Some(_)) => exit_ip_probe = true,
                                    Ok(None) => details.push("出口探测没有返回结果".to_string()),
                                    Err(error) => details.push(format!("出口探测失败：{error}")),
                                }
                            }
                            Err(error) => details.push(format!("节点列表探测失败：{}", error.message)),
                        }
                    }
                    Err(error) => details.push(format!("控制器探测失败：{}", error.message)),
                }
            } else {
                details.push("托管控制器不可用".to_string());
            }
            if !kernel_healthy {
                details.push("托管内核未处于健康运行状态".to_string());
            }
            CutoverSelfCheck {
                kernel_healthy,
                controller_reachable,
                exit_ip_probe,
                detail: (!details.is_empty()).then(|| details.join("；")),
            }
        })
    }
}

#[derive(Clone)]
struct RollbackContext {
    original_yaml: String,
    snapshot: ClashVergeCutoverSnapshot,
    settings_tun: PilotTunSettings,
}

struct PilotCutoverShared {
    runtime: Arc<dyn CutoverRuntimeAdapter>,
    pilot_store_path: PathBuf,
    backup_root: PathBuf,
    adapter: Arc<dyn ClashVergeCutoverAdapter>,
    validator: Arc<dyn CutoverConfigValidator>,
    self_checker: Arc<dyn CutoverSelfChecker>,
    state: Mutex<CutoverStatus>,
    rollback_context: Mutex<Option<RollbackContext>>,
    rollback_lock: Mutex<()>,
    timer_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

#[derive(Clone)]
pub struct PilotCutoverService {
    shared: Arc<PilotCutoverShared>,
}

fn initial_status() -> CutoverStatus {
    CutoverStatus {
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
    }
}

fn deadline_iso(timeout_sec: u64) -> String {
    (chrono::Utc::now() + chrono::Duration::seconds(timeout_sec as i64))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

impl PilotCutoverService {
    pub fn new(
        runtime: Arc<dyn CutoverRuntimeAdapter>,
        pilot_store_path: PathBuf,
        backup_root: PathBuf,
        adapter: Arc<dyn ClashVergeCutoverAdapter>,
        validator: Arc<dyn CutoverConfigValidator>,
        self_checker: Arc<dyn CutoverSelfChecker>,
    ) -> Self {
        Self {
            shared: Arc::new(PilotCutoverShared {
                runtime,
                pilot_store_path,
                backup_root,
                adapter,
                validator,
                self_checker,
                state: Mutex::new(initial_status()),
                rollback_context: Mutex::new(None),
                rollback_lock: Mutex::new(()),
                timer_task: Mutex::new(None),
            }),
        }
    }

    pub fn production(runtime: PilotRuntimeService, pilot_store_path: PathBuf) -> Self {
        let backup_root = pilot_store_path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join("cutover-backups");
        Self::new(
            Arc::new(ManagedRuntimeCutoverAdapter::new(runtime.clone())),
            pilot_store_path,
            backup_root,
            Arc::new(WindowsClashVergeCutoverAdapter),
            Arc::new(MihomoCutoverValidator),
            Arc::new(ManagedCutoverSelfChecker::new(runtime)),
        )
    }

    pub async fn status(&self) -> CutoverStatus {
        self.shared
            .state
            .lock().await
            .clone()
    }

    async fn set_phase(&self, phase: CutoverPhase) {
        let mut state = self
            .shared
            .state
            .lock().await;
        state.phase = phase;
        state.updated_at = now_iso();
    }

    async fn audit(&self, step: &str, message: impl Into<String>) {
        let mut state = self
            .shared
            .state
            .lock().await;
        state.updated_at = now_iso();
        state.audit.push(CutoverAuditEntry {
            at: now_iso(),
            step: step.to_string(),
            message: message.into(),
        });
        if state.audit.len() > 200 {
            let excess = state.audit.len() - 200;
            state.audit.drain(0..excess);
        }
    }

    async fn clear_timer(&self) {
        if let Some(task) = self
            .shared
            .timer_task
            .lock().await
            .take()
        {
            task.abort();
        }
    }

    pub async fn start(&self, input: StartCutoverRequest) -> Result<CutoverStatus, String> {
        {
            let current = self.status().await;
            if current.running || current.phase == CutoverPhase::AwaitingConfirmation {
                return Err("已有 TUN 接管切换正在进行，请先确认、回滚或等待超时".to_string());
            }
        }
        self.clear_timer().await;
        *self
            .shared
            .rollback_context
            .lock().await = None;
        let started_at = now_iso();
        {
            let mut state = self
                .shared
                .state
                .lock().await;
            *state = CutoverStatus {
                phase: CutoverPhase::Preflight,
                running: true,
                started_at: Some(started_at.clone()),
                updated_at: started_at.clone(),
                confirmation_deadline_at: None,
                backup_dir: None,
                timeout_sec: input.timeout_sec,
                auto_confirm: input.auto_confirm,
                failure_reason: None,
                self_check: None,
                audit: vec![CutoverAuditEntry {
                    at: started_at.clone(),
                    step: "预检".to_string(),
                    message: "开始 TUN 接管安全切换预检".to_string(),
                }],
            };
        }

        let result = self.start_inner(input).await;
        if let Err(error) = result {
            self.audit("失败", error.clone()).await;
            self.rollback_internal(error).await;
        }
        Ok(self.status().await)
    }

    async fn start_inner(&self, input: StartCutoverRequest) -> Result<(), String> {
        let settings = self.shared.runtime.get_settings().await?;
        if !settings.managed_mode {
            return Err("请先开启托管内核模式，再执行 TUN 接管切换".to_string());
        }
        if settings.tun.enabled {
            return Err("TUN 接管已经处于开启状态，无需重复切换".to_string());
        }
        let store = load_pilot_store(&self.shared.pilot_store_path)?
            .ok_or_else(|| "还没有导入机器，无法编译 TUN 接管配置".to_string())?;
        let original_yaml = compile_pilot_config_with_tun(&store.config, &settings.tun)
            .map_err(|error| error.to_string())?
            .yaml;
        let mut candidate_tun = settings.tun.clone();
        candidate_tun.enabled = true;
        let candidate_yaml = compile_pilot_config_with_tun(&store.config, &candidate_tun)
            .map_err(|error| error.to_string())?
            .yaml;
        let validation = self.shared.validator.validate(&candidate_yaml).await;
        if !validation.valid {
            let detail = validation
                .diagnostics
                .first()
                .map(|entry| entry.message.clone())
                .unwrap_or_else(|| "候选 TUN 配置未通过 mihomo -t 预检".to_string());
            return Err(format!("候选 TUN 配置预检失败：{detail}"));
        }
        self.audit("预检", "候选 TUN 配置已通过 mihomo -t 预检；尚未停止 Clash Verge")
            .await;

        self.set_phase(CutoverPhase::BackingUp).await;
        let snapshot = self.shared.adapter.snapshot().await?;
        let backup_dir = self
            .shared
            .backup_root
            .join(format!("cutover-{}-{}", started_at_file_part(), Uuid::new_v4()));
        tokio::fs::create_dir_all(&backup_dir)
            .await
            .map_err(|error| format!("无法创建切换备份目录：{error}"))?;
        let write_json = |name: &str, value: serde_json::Value| {
            let path = backup_dir.join(name);
            async move {
                tokio::fs::write(path, format!("{}\n", serde_json::to_string_pretty(&value).unwrap_or_default()))
                    .await
                    .map_err(|error| format!("无法写入切换备份：{error}"))
            }
        };
        write_json(
            "runtime-settings.json",
            serde_json::to_value(&settings).map_err(|error| error.to_string())?,
        )
        .await?;
        write_json(
            "pilot-config.json",
            serde_json::to_value(&store.config).map_err(|error| error.to_string())?,
        )
        .await?;
        write_json(
            "clash-verge.json",
            serde_json::to_value(&snapshot).map_err(|error| error.to_string())?,
        )
        .await?;
        tokio::fs::write(backup_dir.join("before.yaml"), &original_yaml)
            .await
            .map_err(|error| format!("无法写入切换前配置备份：{error}"))?;
        tokio::fs::write(backup_dir.join("candidate-tun.yaml"), &candidate_yaml)
            .await
            .map_err(|error| format!("无法写入候选 TUN 配置备份：{error}"))?;
        {
            let mut state = self
                .shared
                .state
                .lock().await;
            state.backup_dir = Some(backup_dir.to_string_lossy().into_owned());
        }
        *self
            .shared
            .rollback_context
            .lock().await = Some(RollbackContext {
            original_yaml,
            snapshot: snapshot.clone(),
            settings_tun: settings.tun.clone(),
        });
        self.audit(
            "备份",
            format!("已备份 Stormpetrel 配置和 Clash Verge 状态到 {}", backup_dir.display()),
        )
        .await;

        self.set_phase(CutoverPhase::StoppingClashVerge).await;
        self.shared.adapter.stop(&snapshot).await?;
        self.audit(
            "停止 Clash Verge",
            if snapshot.running {
                "Clash Verge 已停止"
            } else {
                "未检测到运行中的 Clash Verge，继续切换"
            },
        )
        .await;

        self.set_phase(CutoverPhase::ApplyingTun).await;
        let applied = self
            .shared
            .runtime
            .apply_managed_config(&candidate_yaml)
            .await;
        if !applied.applied {
            return Err(applied
                .diagnostics
                .first()
                .map(|entry| entry.message.clone())
                .unwrap_or_else(|| "候选 TUN 配置未能应用到托管内核".to_string()));
        }
        self.audit("启用 TUN", "候选 TUN 配置已应用到托管内核")
            .await;

        self.set_phase(CutoverPhase::SelfChecking).await;
        let self_check = self.shared.self_checker.check().await;
        {
            let mut state = self
                .shared
                .state
                .lock().await;
            state.self_check = Some(self_check.clone());
        }
        if !self_check.kernel_healthy || !self_check.controller_reachable || !self_check.exit_ip_probe {
            return Err(self_check
                .detail
                .unwrap_or_else(|| "限时自检未通过：内核、控制器或出口探测异常".to_string()));
        }
        self.audit("限时自检", "自检通过：托管内核、控制器和出口探测均正常")
            .await;

        if input.auto_confirm {
            self.commit_internal().await?;
        } else {
            self.set_phase(CutoverPhase::AwaitingConfirmation).await;
            {
                let mut state = self
                    .shared
                    .state
                    .lock().await;
                state.confirmation_deadline_at = Some(deadline_iso(input.timeout_sec));
            }
            self.audit(
                "等待确认",
                format!("请在 {} 秒内确认保留 TUN 接管；超时将自动还原", input.timeout_sec),
            )
            .await;
            let service = self.clone();
            let timeout_sec = input.timeout_sec;
            let task = tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(timeout_sec)).await;
                service.rollback_because_timeout().await;
            });
            *self
                .shared
                .timer_task
                .lock().await = Some(task);
        }
        Ok(())
    }

    async fn commit_internal(&self) -> Result<(), String> {
        self.clear_timer().await;
        self.set_phase(CutoverPhase::Committing).await;
        let mut tun = self.shared.runtime.get_settings().await?.tun;
        tun.enabled = true;
        self.shared.runtime.set_tun_settings(tun).await?;
        {
            let mut state = self
                .shared
                .state
                .lock().await;
            state.phase = CutoverPhase::Committed;
            state.running = false;
            state.confirmation_deadline_at = None;
            state.updated_at = now_iso();
        }
        self.audit("提交", "TUN 接管已确认并写入运行设置").await;
        Ok(())
    }

    pub async fn confirm(&self) -> Result<CutoverStatus, String> {
        let current = self.status().await;
        if current.phase != CutoverPhase::AwaitingConfirmation {
            return Err("当前没有等待确认的 TUN 接管切换".to_string());
        }
        if let Some(deadline) = &current.confirmation_deadline_at {
            if now_iso() > *deadline {
                self.rollback_internal("确认时限已过期，已自动还原".to_string())
                    .await;
                return Ok(self.status().await);
            }
        }
        if let Err(error) = self.commit_internal().await {
            self.rollback_internal(format!("确认提交失败：{error}")).await;
        }
        Ok(self.status().await)
    }

    async fn rollback_because_timeout(&self) {
        if self.status().await.phase == CutoverPhase::AwaitingConfirmation {
            self.rollback_internal("确认时限已到，系统已自动还原 TUN 接管".to_string())
                .await;
        }
    }

    async fn rollback_internal(&self, reason: String) {
        let _serialized = self
            .shared
            .rollback_lock
            .lock().await;
        let current_phase = self.status().await.phase;
        if matches!(current_phase, CutoverPhase::RolledBack | CutoverPhase::Failed) {
            return;
        }
        let was_committed = matches!(current_phase, CutoverPhase::Committed | CutoverPhase::Committing);
        self.clear_timer().await;
        self.set_phase(CutoverPhase::RollingBack).await;
        let context = self
            .shared
            .rollback_context
            .lock().await
            .clone();
        let mut errors = Vec::new();
        if let Some(context) = context {
            if was_committed {
                let mut tun = context.settings_tun.clone();
                tun.enabled = false;
                if let Err(error) = self.shared.runtime.set_tun_settings(tun).await {
                    errors.push(format!("还原 Stormpetrel 配置失败：{error}"));
                }
            } else {
                let applied = self
                    .shared
                    .runtime
                    .apply_managed_config(&context.original_yaml)
                    .await;
                if !applied.applied {
                    errors.push(
                        applied
                            .diagnostics
                            .first()
                            .map(|entry| entry.message.clone())
                            .unwrap_or_else(|| "还原配置未能应用".to_string()),
                    );
                }
            }
            match self.shared.adapter.restore(&context.snapshot).await {
                Ok(()) => {
                    self.audit(
                        "恢复 Clash Verge",
                        if context.snapshot.running {
                            "Clash Verge 已恢复"
                        } else {
                            "切换前 Clash Verge 未运行，无需恢复"
                        },
                    )
                    .await;
                }
                Err(error) => errors.push(error),
            }
        }
        let failure = [reason]
            .into_iter()
            .chain(errors.iter().cloned())
            .collect::<Vec<_>>()
            .join("；");
        {
            let mut state = self
                .shared
                .state
                .lock().await;
            state.phase = if errors.is_empty() {
                CutoverPhase::RolledBack
            } else {
                CutoverPhase::Failed
            };
            state.running = false;
            state.confirmation_deadline_at = None;
            state.failure_reason = Some(failure);
            state.updated_at = now_iso();
        }
        self.audit(
            "回滚",
            if errors.is_empty() {
                "已自动还原到切换前状态".to_string()
            } else {
                format!("回滚完成但存在残留风险：{}", errors.join("；"))
            },
        )
        .await;
    }

    pub async fn rollback(&self) -> Result<CutoverStatus, String> {
        let phase = self.status().await.phase;
        if phase == CutoverPhase::Idle {
            return Err("当前没有可回滚的 TUN 接管切换".to_string());
        }
        if matches!(phase, CutoverPhase::RolledBack | CutoverPhase::Failed) {
            return Ok(self.status().await);
        }
        self.rollback_internal("用户手动触发一键回滚".to_string()).await;
        Ok(self.status().await)
    }
}

fn started_at_file_part() -> String {
    now_iso().replace([':', '.'], "-")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::model::{PilotConfig, PilotStore};
    use crate::daemon::store::save_pilot_store;
    use std::collections::HashMap;

    struct MemoryCutoverRuntime {
        settings: std::sync::Mutex<PilotRuntimeSettings>,
        applied_yamls: std::sync::Mutex<Vec<String>>,
    }

    impl MemoryCutoverRuntime {
        fn new() -> Self {
            Self {
                settings: std::sync::Mutex::new(PilotRuntimeSettings {
                    managed_mode: true,
                    ..PilotRuntimeSettings::default()
                }),
                applied_yamls: std::sync::Mutex::new(Vec::new()),
            }
        }

        fn settings(&self) -> PilotRuntimeSettings {
            self.settings.lock().expect("settings lock").clone()
        }

        fn applied_yamls(&self) -> Vec<String> {
            self.applied_yamls.lock().expect("applied lock").clone()
        }
    }

    fn successful_validation() -> ValidateResponse {
        ValidateResponse {
            valid: true,
            exit_code: Some(0),
            stdout: "configuration test is successful".to_string(),
            stderr: String::new(),
            diagnostics: Vec::new(),
        }
    }

    impl CutoverRuntimeAdapter for MemoryCutoverRuntime {
        fn get_settings<'a>(&'a self) -> BoxedDaemonFuture<'a, Result<PilotRuntimeSettings, String>> {
            Box::pin(async move { Ok(self.settings()) })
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
                    validation: successful_validation(),
                    diagnostics: Vec::new(),
                }
            })
        }

        fn set_tun_settings<'a>(&'a self, tun: PilotTunSettings) -> BoxedDaemonFuture<'a, Result<(), String>> {
            Box::pin(async move {
                self.settings.lock().expect("settings lock").tun = tun;
                Ok(())
            })
        }
    }

    struct MockClashVergeAdapter {
        running: bool,
        snapshots: std::sync::Mutex<u32>,
        stops: std::sync::Mutex<u32>,
        restores: std::sync::Mutex<u32>,
    }

    impl MockClashVergeAdapter {
        fn new(running: bool) -> Self {
            Self {
                running,
                snapshots: std::sync::Mutex::new(0),
                stops: std::sync::Mutex::new(0),
                restores: std::sync::Mutex::new(0),
            }
        }

        fn counts(&self) -> (u32, u32, u32) {
            (
                *self.snapshots.lock().expect("snapshots lock"),
                *self.stops.lock().expect("stops lock"),
                *self.restores.lock().expect("restores lock"),
            )
        }
    }

    impl ClashVergeCutoverAdapter for MockClashVergeAdapter {
        fn snapshot<'a>(&'a self) -> BoxedDaemonFuture<'a, Result<ClashVergeCutoverSnapshot, String>> {
            Box::pin(async move {
                *self.snapshots.lock().expect("snapshots lock") += 1;
                Ok(ClashVergeCutoverSnapshot {
                    running: self.running,
                    processes: if self.running {
                        vec!["clash-verge.exe".to_string()]
                    } else {
                        Vec::new()
                    },
                    captured_at: now_iso(),
                    executable_path: Some("C:\\Test\\Clash Verge.exe".to_string()),
                })
            })
        }

        fn stop<'a>(
            &'a self,
            _snapshot: &'a ClashVergeCutoverSnapshot,
        ) -> BoxedDaemonFuture<'a, Result<(), String>> {
            Box::pin(async move {
                *self.stops.lock().expect("stops lock") += 1;
                Ok(())
            })
        }

        fn restore<'a>(
            &'a self,
            _snapshot: &'a ClashVergeCutoverSnapshot,
        ) -> BoxedDaemonFuture<'a, Result<(), String>> {
            Box::pin(async move {
                *self.restores.lock().expect("restores lock") += 1;
                Ok(())
            })
        }
    }

    struct MockValidator {
        valid: bool,
        yamls: std::sync::Mutex<Vec<String>>,
    }

    impl CutoverConfigValidator for MockValidator {
        fn validate<'a>(&'a self, yaml: &'a str) -> BoxedDaemonFuture<'a, ValidateResponse> {
            Box::pin(async move {
                self.yamls.lock().expect("validator lock").push(yaml.to_string());
                let mut validation = successful_validation();
                if !self.valid {
                    validation.valid = false;
                    validation.exit_code = Some(1);
                    validation.stderr = "bad tun config".to_string();
                    validation.diagnostics = vec![crate::daemon::model::PilotDiagnostic {
                        stage: "validate".to_string(),
                        message: "bad tun config".to_string(),
                    }];
                }
                validation
            })
        }
    }

    struct MockSelfChecker {
        result: CutoverSelfCheck,
    }

    impl CutoverSelfChecker for MockSelfChecker {
        fn check<'a>(&'a self) -> BoxedDaemonFuture<'a, CutoverSelfCheck> {
            Box::pin(async move { self.result.clone() })
        }
    }

    fn passing_self_check() -> CutoverSelfCheck {
        CutoverSelfCheck {
            kernel_healthy: true,
            controller_reachable: true,
            exit_ip_probe: true,
            detail: None,
        }
    }

    struct CutoverHarness {
        service: PilotCutoverService,
        runtime: Arc<MemoryCutoverRuntime>,
        adapter: Arc<MockClashVergeAdapter>,
        validator: Arc<MockValidator>,
        directory: PathBuf,
    }

    impl Drop for CutoverHarness {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.directory);
        }
    }

    fn seed_store(directory: &Path) -> PathBuf {
        let fixture_path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/parity-fixtures/basic-chain.input.json");
        let fixture = std::fs::read_to_string(fixture_path).expect("basic-chain fixture should exist");
        let config: PilotConfig = serde_json::from_str(&fixture).expect("fixture should parse as pilot config");
        let store = PilotStore {
            version: 1,
            imported_at: now_iso(),
            source_path: Some("fixture.yaml".to_string()),
            config,
            unsupported: Vec::new(),
            statuses: HashMap::new(),
        };
        let store_path = directory.join("pilot-model.json");
        save_pilot_store(&store_path, &store).expect("pilot store should be seeded");
        store_path
    }

    fn harness(valid_config: bool, self_check: CutoverSelfCheck) -> CutoverHarness {
        let directory = std::env::temp_dir().join(format!(
            "stormpetrel-cutover-rust-test-{}-{}",
            std::process::id(),
            Uuid::new_v4()
        ));
        std::fs::create_dir_all(&directory).expect("test directory should be created");
        let store_path = seed_store(&directory);
        let runtime = Arc::new(MemoryCutoverRuntime::new());
        let adapter = Arc::new(MockClashVergeAdapter::new(true));
        let validator = Arc::new(MockValidator {
            valid: valid_config,
            yamls: std::sync::Mutex::new(Vec::new()),
        });
        let checker = Arc::new(MockSelfChecker { result: self_check });
        let service = PilotCutoverService::new(
            runtime.clone(),
            store_path,
            directory.join("backups"),
            adapter.clone(),
            validator.clone(),
            checker,
        );
        CutoverHarness {
            service,
            runtime,
            adapter,
            validator,
            directory,
        }
    }

    fn input(timeout_sec: u64, auto_confirm: bool) -> StartCutoverRequest {
        StartCutoverRequest {
            timeout_sec,
            auto_confirm,
        }
    }

    #[tokio::test]
    async fn happy_path_commits_after_confirmation_without_restoring_clash_verge() {
        let harness = harness(true, passing_self_check());
        let started = harness
            .service
            .start(input(30, false))
            .await
            .expect("cutover start should complete");
        assert_eq!(started.phase, CutoverPhase::AwaitingConfirmation);
        assert!(started.backup_dir.is_some());
        assert_eq!(harness.adapter.counts(), (1, 1, 0));
        assert!(harness.validator.yamls.lock().expect("validator lock")[0].contains("tun:"));
        assert!(PathBuf::from(started.backup_dir.clone().expect("backup dir"))
            .join("candidate-tun.yaml")
            .is_file());

        let committed = harness.service.confirm().await.expect("confirm should commit");
        assert_eq!(committed.phase, CutoverPhase::Committed);
        assert!(harness.runtime.settings().tun.enabled);
        assert_eq!(harness.adapter.counts(), (1, 1, 0));
        assert!(harness
            .runtime
            .applied_yamls()
            .last()
            .expect("candidate should be applied")
            .contains("tun:"));
    }

    #[tokio::test]
    async fn self_check_failure_rolls_back_and_restores_clash_verge() {
        let harness = harness(
            true,
            CutoverSelfCheck {
                kernel_healthy: true,
                controller_reachable: true,
                exit_ip_probe: false,
                detail: Some("出口探测没有返回结果".to_string()),
            },
        );

        let status = harness
            .service
            .start(input(30, false))
            .await
            .expect("cutover start should complete");

        assert_eq!(status.phase, CutoverPhase::RolledBack);
        assert!(status
            .failure_reason
            .unwrap_or_default()
            .contains("出口探测没有返回结果"));
        assert_eq!(harness.adapter.counts(), (1, 1, 1));
        assert!(!harness.runtime.settings().tun.enabled);
        assert!(!harness
            .runtime
            .applied_yamls()
            .last()
            .expect("original config should be re-applied")
            .contains("tun:"));
    }

    #[tokio::test]
    async fn confirmation_timeout_rolls_back_automatically() {
        let harness = harness(true, passing_self_check());
        let started = harness
            .service
            .start(input(1, false))
            .await
            .expect("cutover start should complete");
        assert_eq!(started.phase, CutoverPhase::AwaitingConfirmation);

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            let phase = harness.service.status().await.phase;
            if matches!(phase, CutoverPhase::RolledBack | CutoverPhase::Failed) {
                break;
            }
            assert!(tokio::time::Instant::now() < deadline, "timed out waiting for automatic rollback");
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }

        let status = harness.service.status().await;
        assert_eq!(status.phase, CutoverPhase::RolledBack);
        assert!(status
            .failure_reason
            .unwrap_or_default()
            .contains("确认时限已到"));
        assert_eq!(harness.adapter.counts(), (1, 1, 1));
    }

    #[tokio::test]
    async fn invalid_candidate_fails_preflight_before_stopping_clash_verge() {
        let harness = harness(false, passing_self_check());

        let status = harness
            .service
            .start(input(30, false))
            .await
            .expect("preflight failure should be represented in status");

        assert!(status
            .failure_reason
            .unwrap_or_default()
            .contains("候选 TUN 配置预检失败"));
        assert_eq!(harness.adapter.counts(), (0, 0, 0));
        assert!(!harness.runtime.settings().tun.enabled);
    }
}
