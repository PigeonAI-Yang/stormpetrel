use crate::daemon::model::{
    ApplyResponse, PilotDiagnostic, RollbackExecution, SupervisorHealth, SupervisorStatus,
    ValidateResponse,
};
use crate::daemon::util::{
    default_managed_core_path, default_managed_runtime_dir, now_iso, write_text_file_atomic,
};
use crate::daemon::yamlutil::{emit_yaml, parse_yaml_to_json};
use serde_json::{Map, Value};
use std::fs;
use std::io::Read;
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

fn diagnostic(stage: &str, message: impl Into<String>) -> PilotDiagnostic {
    PilotDiagnostic {
        stage: stage.to_string(),
        message: message.into(),
    }
}

pub fn minimal_managed_config_yaml(
    controller_host: &str,
    controller_port: u16,
    mixed_port: u16,
) -> String {
    let mut document = Map::new();
    document.insert("mode".to_string(), Value::String("rule".to_string()));
    document.insert("log-level".to_string(), Value::String("info".to_string()));
    document.insert("allow-lan".to_string(), Value::Bool(false));
    document.insert(
        "external-controller".to_string(),
        Value::String(format!("{controller_host}:{controller_port}")),
    );
    document.insert("mixed-port".to_string(), Value::Number(mixed_port.into()));
    document.insert(
        "rules".to_string(),
        Value::Array(vec![Value::String("MATCH,DIRECT".to_string())]),
    );
    emit_yaml(&Value::Object(document))
}

pub fn prepare_managed_config_yaml(
    yaml: &str,
    controller_host: &str,
    controller_port: u16,
    mixed_port: u16,
) -> String {
    let Ok(document) = parse_yaml_to_json(yaml) else {
        return yaml.to_string();
    };
    let Value::Object(mut managed) = document else {
        return yaml.to_string();
    };
    for key in ["port", "socks-port", "redir-port", "tproxy-port"] {
        managed.remove(key);
    }
    managed.insert("allow-lan".to_string(), Value::Bool(false));
    managed.insert(
        "external-controller".to_string(),
        Value::String(format!("{controller_host}:{controller_port}")),
    );
    managed.insert("mixed-port".to_string(), Value::Number(mixed_port.into()));
    emit_yaml(&Value::Object(managed))
}

#[derive(Debug)]
struct KernelChild {
    child: Mutex<Child>,
    pid: u32,
    stderr: Arc<Mutex<String>>,
}

struct SupervisorShared {
    child: Option<Arc<KernelChild>>,
    expected_exits: Vec<u32>,
    health: SupervisorHealth,
    restart_count: u32,
    consecutive_failures: u32,
    recovery_count: u32,
    last_recovery_reason: Option<String>,
    last_recovery_at: Option<String>,
    last_exit_reason: Option<String>,
    last_error: Option<String>,
    rollback_active: bool,
    notice: Option<String>,
    last_known_good_updated_at: Option<String>,
    shutting_down: bool,
    watcher_generation: u64,
    last_recovery_check: SystemTime,
    network_fingerprint: Option<String>,
    last_boot_at: Option<Instant>,
}

impl Default for SupervisorShared {
    fn default() -> Self {
        Self {
            child: None,
            expected_exits: Vec::new(),
            health: SupervisorHealth::Stopped,
            restart_count: 0,
            consecutive_failures: 0,
            recovery_count: 0,
            last_recovery_reason: None,
            last_recovery_at: None,
            last_exit_reason: None,
            last_error: None,
            rollback_active: false,
            notice: None,
            last_known_good_updated_at: None,
            shutting_down: false,
            watcher_generation: 0,
            last_recovery_check: SystemTime::now(),
            network_fingerprint: None,
            last_boot_at: None,
        }
    }
}

pub struct MihomoKernelSupervisor {
    runtime_dir: PathBuf,
    core_path: PathBuf,
    controller_host: String,
    controller_port: u16,
    mixed_port: u16,
    startup_grace: Duration,
    validation_timeout: Duration,
    stop_timeout: Duration,
    max_restarts: u32,
    base_backoff: Duration,
    max_backoff: Duration,
    active_config_path: PathBuf,
    candidate_config_path: PathBuf,
    last_known_good_path: PathBuf,
    shared: Arc<Mutex<SupervisorShared>>,
}

impl Default for MihomoKernelSupervisor {
    fn default() -> Self {
        Self::new(default_managed_runtime_dir(), default_managed_core_path())
    }
}

impl Clone for MihomoKernelSupervisor {
    fn clone(&self) -> Self {
        Self {
            runtime_dir: self.runtime_dir.clone(),
            core_path: self.core_path.clone(),
            controller_host: self.controller_host.clone(),
            controller_port: self.controller_port,
            mixed_port: self.mixed_port,
            startup_grace: self.startup_grace,
            validation_timeout: self.validation_timeout,
            stop_timeout: self.stop_timeout,
            max_restarts: self.max_restarts,
            base_backoff: self.base_backoff,
            max_backoff: self.max_backoff,
            active_config_path: self.active_config_path.clone(),
            candidate_config_path: self.candidate_config_path.clone(),
            last_known_good_path: self.last_known_good_path.clone(),
            shared: Arc::clone(&self.shared),
        }
    }
}

fn command_no_window(command: &str, args: &[String]) -> Command {
    let mut process = Command::new(command);
    process.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        process.creation_flags(CREATE_NO_WINDOW);
    }
    process
}

fn read_if_exists(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok()
}

fn network_fingerprint() -> Option<String> {
    let output = if cfg!(windows) {
        command_no_window("ipconfig.exe", &["/all".to_string()])
            .output()
            .ok()?
    } else {
        command_no_window("ip", &["addr".to_string()])
            .output()
            .ok()?
    };
    if !output.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn controller_health_probe(controller_host: &str, controller_port: u16) -> bool {
    let Ok(mut stream) = TcpStream::connect((controller_host, controller_port)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(1000)));
    let request = format!(
        "GET /version HTTP/1.1\r\nHost: {controller_host}:{controller_port}\r\nConnection: close\r\n\r\n"
    );
    use std::io::Write;
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = [0_u8; 128];
    let Ok(count) = stream.read(&mut response) else {
        return false;
    };
    let head = String::from_utf8_lossy(&response[..count]);
    head.starts_with("HTTP/1.1 200")
        || head.starts_with("HTTP/1.0 200")
        || head.starts_with("HTTP/1.1 401")
        || head.starts_with("HTTP/1.0 401")
        || head.starts_with("HTTP/1.1 403")
        || head.starts_with("HTTP/1.0 403")
}

impl MihomoKernelSupervisor {
    pub fn new(runtime_dir: PathBuf, core_path: PathBuf) -> Self {
        let active_config_path = runtime_dir.join("active.yaml");
        let candidate_config_path = runtime_dir.join("candidate.yaml");
        let last_known_good_path = runtime_dir.join("last-known-good.yaml");
        Self {
            runtime_dir,
            core_path,
            controller_host: "127.0.0.1".to_string(),
            controller_port: 19090,
            mixed_port: 17897,
            startup_grace: Duration::from_millis(2500),
            validation_timeout: Duration::from_millis(10000),
            stop_timeout: Duration::from_millis(3000),
            max_restarts: 5,
            base_backoff: Duration::from_millis(500),
            max_backoff: Duration::from_millis(8000),
            active_config_path,
            candidate_config_path,
            last_known_good_path,
            shared: Arc::new(Mutex::new(SupervisorShared::default())),
        }
    }

    pub fn controller_url(&self) -> String {
        format!("http://{}:{}", self.controller_host, self.controller_port)
    }

    pub fn mixed_port(&self) -> u16 {
        self.mixed_port
    }

    pub fn status(&self) -> SupervisorStatus {
        let shared = self
            .shared
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        SupervisorStatus {
            health: shared.health,
            running: shared.child.is_some(),
            pid: shared.child.as_ref().map(|child| child.pid),
            runtime_dir: self.runtime_dir.to_string_lossy().into_owned(),
            active_config_path: self.active_config_path.to_string_lossy().into_owned(),
            last_known_good_path: self.last_known_good_path.to_string_lossy().into_owned(),
            last_known_good_updated_at: shared.last_known_good_updated_at.clone(),
            controller_url: self.controller_url(),
            mixed_port: self.mixed_port,
            restart_count: shared.restart_count,
            consecutive_failure_count: shared.consecutive_failures,
            recovery_count: shared.recovery_count,
            last_recovery_reason: shared.last_recovery_reason.clone(),
            last_recovery_at: shared.last_recovery_at.clone(),
            last_exit_reason: shared.last_exit_reason.clone(),
            last_error: shared.last_error.clone(),
            rollback_active: shared.rollback_active,
            notice: shared.notice.clone(),
        }
    }

    fn validation_from_execution(
        exit_code: Option<i32>,
        stdout: String,
        stderr: String,
        error: Option<String>,
    ) -> ValidateResponse {
        let valid = error.is_none() && exit_code == Some(0);
        let mut diagnostics = Vec::new();
        if !valid {
            let detail = [
                error.unwrap_or_default(),
                stderr.trim().to_string(),
                stdout.trim().to_string(),
            ]
            .into_iter()
            .find(|part| !part.is_empty())
            .unwrap_or_else(|| "mihomo 配置预检失败".to_string());
            diagnostics.push(diagnostic("validate", detail));
        }
        ValidateResponse {
            valid,
            exit_code,
            stdout,
            stderr,
            diagnostics,
        }
    }

    fn run_core_validation(&self, candidate_path: &Path) -> ValidateResponse {
        let args = vec![
            "-t".to_string(),
            "-d".to_string(),
            self.runtime_dir.to_string_lossy().into_owned(),
            "-f".to_string(),
            candidate_path.to_string_lossy().into_owned(),
        ];
        let mut command = command_no_window(&self.core_path.to_string_lossy(), &args);
        let child = command
            .current_dir(&self.runtime_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();
        let mut child = match child {
            Ok(child) => child,
            Err(error) => {
                return Self::validation_from_execution(
                    None,
                    String::new(),
                    String::new(),
                    Some(format!("unable to start mihomo validation: {error}")),
                );
            }
        };
        let started = Instant::now();
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    let mut stdout = String::new();
                    let mut stderr = String::new();
                    if let Some(mut pipe) = child.stdout.take() {
                        let _ = pipe.read_to_string(&mut stdout);
                    }
                    if let Some(mut pipe) = child.stderr.take() {
                        let _ = pipe.read_to_string(&mut stderr);
                    }
                    return Self::validation_from_execution(status.code(), stdout, stderr, None);
                }
                Ok(None) => {
                    if started.elapsed() > self.validation_timeout {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Self::validation_from_execution(
                            None,
                            String::new(),
                            String::new(),
                            Some(format!(
                                "mihomo config validation timed out after {}ms",
                                self.validation_timeout.as_millis()
                            )),
                        );
                    }
                    thread::sleep(Duration::from_millis(30));
                }
                Err(error) => {
                    return Self::validation_from_execution(
                        None,
                        String::new(),
                        String::new(),
                        Some(format!("unable to start mihomo validation: {error}")),
                    );
                }
            }
        }
    }

    fn validate_yaml(&self, yaml: &str) -> ValidateResponse {
        if let Err(error) = fs::create_dir_all(&self.runtime_dir) {
            return ValidateResponse {
                valid: false,
                exit_code: None,
                stdout: String::new(),
                stderr: String::new(),
                diagnostics: vec![diagnostic(
                    "validate",
                    format!("mihomo 配置预检无法完成：{error}"),
                )],
            };
        }
        if let Err(error) = write_text_file_atomic(&self.candidate_config_path, yaml) {
            return ValidateResponse {
                valid: false,
                exit_code: None,
                stdout: String::new(),
                stderr: String::new(),
                diagnostics: vec![diagnostic(
                    "validate",
                    format!("mihomo 配置预检无法完成：{error}"),
                )],
            };
        }
        self.run_core_validation(&self.candidate_config_path)
    }

    fn preferred_config_yaml(&self) -> String {
        read_if_exists(&self.active_config_path)
            .or_else(|| read_if_exists(&self.last_known_good_path))
            .unwrap_or_else(|| {
                minimal_managed_config_yaml(
                    &self.controller_host,
                    self.controller_port,
                    self.mixed_port,
                )
            })
    }

    fn spawn_kernel(&self) -> Result<Arc<KernelChild>, String> {
        let args = vec![
            "-d".to_string(),
            self.runtime_dir.to_string_lossy().into_owned(),
            "-f".to_string(),
            self.active_config_path.to_string_lossy().into_owned(),
        ];
        let mut command = command_no_window(&self.core_path.to_string_lossy(), &args);
        let mut child = command
            .current_dir(&self.runtime_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| format!("unable to start managed mihomo kernel: {error}"))?;
        let stderr_buffer = Arc::new(Mutex::new(String::new()));
        if let Some(mut stderr) = child.stderr.take() {
            let buffer = Arc::clone(&stderr_buffer);
            thread::spawn(move || {
                let mut chunk = [0_u8; 1024];
                loop {
                    match stderr.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(count) => {
                            let mut guard = buffer
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                            guard.push_str(&String::from_utf8_lossy(&chunk[..count]));
                            if guard.len() > 4096 {
                                let mut cut = guard.len() - 4096;
                                while cut < guard.len() && !guard.is_char_boundary(cut) {
                                    cut += 1;
                                }
                                guard.drain(..cut);
                            }
                        }
                    }
                }
            });
        }
        let pid = child.id();
        Ok(Arc::new(KernelChild {
            child: Mutex::new(child),
            pid,
            stderr: stderr_buffer,
        }))
    }

    fn start_exit_watcher(&self, kernel: Arc<KernelChild>) {
        let shared = Arc::clone(&self.shared);
        let supervisor = self.clone();
        thread::spawn(move || {
            let exit_reason = loop {
                let result = {
                    let mut child = kernel
                        .child
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    child.try_wait()
                };
                match result {
                    Ok(Some(status)) => {
                        break format!(
                            "exit code {}",
                            status
                                .code()
                                .map_or("unknown".to_string(), |code| code.to_string())
                        )
                    }
                    Ok(None) => thread::sleep(Duration::from_millis(100)),
                    Err(error) => break format!("process wait error: {error}"),
                }
            };
            let stderr = kernel
                .stderr
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .trim()
                .to_string();
            let reason = if stderr.is_empty() {
                exit_reason
            } else {
                format!("{exit_reason}; {stderr}")
            };
            let mut guard = shared
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.expected_exits.contains(&kernel.pid) {
                guard.expected_exits.retain(|pid| *pid != kernel.pid);
                if guard
                    .child
                    .as_ref()
                    .is_some_and(|child| child.pid == kernel.pid)
                {
                    guard.child = None;
                }
                return;
            }
            if guard
                .child
                .as_ref()
                .is_none_or(|child| child.pid != kernel.pid)
            {
                return;
            }
            guard.child = None;
            guard.last_exit_reason = Some(reason.clone());
            if guard.shutting_down {
                return;
            }
            supervisor.handle_crash_locked(&mut guard, &reason);
        });
    }

    fn stop_child_locked(&self, shared: &mut SupervisorShared) {
        let Some(kernel) = shared.child.take() else {
            return;
        };
        if !shared.expected_exits.contains(&kernel.pid) {
            shared.expected_exits.push(kernel.pid);
        }
        {
            let mut child = kernel
                .child
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let _ = child.kill();
            let started = Instant::now();
            loop {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        shared.last_exit_reason = Some(format!(
                            "exit code {}",
                            status
                                .code()
                                .map_or("unknown".to_string(), |code| code.to_string())
                        ));
                        break;
                    }
                    Ok(None) => {
                        if started.elapsed() > self.stop_timeout {
                            let _ = child.kill();
                            let _ = child.wait();
                            break;
                        }
                        thread::sleep(Duration::from_millis(30));
                    }
                    Err(error) => {
                        shared.last_exit_reason = Some(format!("process wait error: {error}"));
                        break;
                    }
                }
            }
        }
    }

    fn boot_validated_yaml(
        &self,
        shared: &mut SupervisorShared,
        yaml: &str,
        preserve_rollback_notice: bool,
    ) -> bool {
        if fs::create_dir_all(&self.runtime_dir).is_err() {
            shared.last_error = Some("无法创建托管内核运行目录".to_string());
            return false;
        }
        self.stop_child_locked(shared);
        if write_text_file_atomic(&self.active_config_path, yaml).is_err() {
            shared.last_error = Some("无法写入托管内核活动配置".to_string());
            return false;
        }
        shared.health = SupervisorHealth::Starting;
        let kernel = match self.spawn_kernel() {
            Ok(kernel) => kernel,
            Err(error) => {
                shared.last_error = Some(error);
                shared.health = SupervisorHealth::Stopped;
                return false;
            }
        };
        shared.child = Some(Arc::clone(&kernel));
        self.start_exit_watcher(Arc::clone(&kernel));
        let started = Instant::now();
        loop {
            let exited = {
                let mut child = kernel
                    .child
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                child.try_wait().ok().flatten()
            };
            if let Some(status) = exited {
                if shared
                    .child
                    .as_ref()
                    .is_some_and(|child| child.pid == kernel.pid)
                {
                    shared.child = None;
                }
                let stderr = kernel
                    .stderr
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .trim()
                    .to_string();
                let reason = format!(
                    "exit code {}{}",
                    status
                        .code()
                        .map_or("unknown".to_string(), |code| code.to_string()),
                    if stderr.is_empty() {
                        String::new()
                    } else {
                        format!("; {stderr}")
                    }
                );
                shared.last_exit_reason = Some(reason.clone());
                shared.last_error = Some(format!("托管内核在启动宽限期内退出：{reason}"));
                return false;
            }
            if started.elapsed() >= self.startup_grace {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        shared.health = SupervisorHealth::Running;
        shared.last_boot_at = Some(Instant::now());
        shared.last_error = None;
        if write_text_file_atomic(&self.last_known_good_path, yaml).is_ok() {
            shared.last_known_good_updated_at = Some(now_iso());
        }
        if !preserve_rollback_notice {
            shared.rollback_active = false;
            shared.notice = None;
        }
        self.start_recovery_watcher(shared);
        true
    }

    fn start_recovery_watcher(&self, shared: &mut SupervisorShared) {
        shared.watcher_generation += 1;
        let generation = shared.watcher_generation;
        shared.last_recovery_check = SystemTime::now();
        shared.network_fingerprint = None;
        let shared_arc = Arc::clone(&self.shared);
        let supervisor = self.clone();
        thread::spawn(move || loop {
            thread::sleep(Duration::from_secs(5));
            let mut guard = shared_arc
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.watcher_generation != generation
                || guard.child.is_none()
                || guard.shutting_down
            {
                return;
            }
            let now = SystemTime::now();
            let elapsed = now
                .duration_since(guard.last_recovery_check)
                .unwrap_or_default();
            let backwards = guard
                .last_recovery_check
                .duration_since(now)
                .unwrap_or_default();
            guard.last_recovery_check = now;
            let mut reason = None;
            if elapsed > Duration::from_secs(15) || backwards > Duration::from_secs(10) {
                reason = Some("sleep-wake");
            }
            let fingerprint = network_fingerprint();
            if let Some(fingerprint) = fingerprint {
                if guard.network_fingerprint.is_none() {
                    guard.network_fingerprint = Some(fingerprint);
                } else if guard.network_fingerprint.as_ref() != Some(&fingerprint) {
                    reason = reason.or(Some("network-change"));
                    guard.network_fingerprint = Some(fingerprint);
                }
            }
            if let Some(reason) = reason {
                if !controller_health_probe(&supervisor.controller_host, supervisor.controller_port)
                {
                    supervisor.recover_after_environment_change_locked(&mut guard, reason);
                }
            }
        });
    }

    fn recover_after_environment_change_locked(&self, shared: &mut SupervisorShared, reason: &str) {
        shared.recovery_count += 1;
        shared.restart_count += 1;
        shared.last_recovery_reason = Some(reason.to_string());
        shared.last_recovery_at = Some(now_iso());
        let yaml = read_if_exists(&self.last_known_good_path)
            .unwrap_or_else(|| self.preferred_config_yaml());
        let validation = self.validate_yaml(&yaml);
        if !validation.valid {
            shared.health = SupervisorHealth::Degraded;
            shared.notice = Some(
                "检测到休眠唤醒或网络变化，但最近可用配置未通过预检，托管内核恢复失败。"
                    .to_string(),
            );
            shared.last_error = shared.notice.clone();
            return;
        }
        if self.boot_validated_yaml(shared, &yaml, true) {
            shared.health = SupervisorHealth::Running;
            shared.notice = Some("检测到休眠唤醒或网络变化，已恢复托管内核连接。".to_string());
            shared.last_error = None;
        } else {
            shared.health = SupervisorHealth::Degraded;
            shared.notice = Some(
                "检测到休眠唤醒或网络变化，托管内核使用最近可用配置重启失败。".to_string(),
            );
            shared.last_error = shared.notice.clone();
        }
    }

    fn rollback_execution(
        &self,
        rolled_back: bool,
        restored: bool,
        reloaded: bool,
        backup_path: Option<PathBuf>,
        validation: Option<ValidateResponse>,
        diagnostics: Vec<PilotDiagnostic>,
    ) -> RollbackExecution {
        RollbackExecution {
            rolled_back,
            restored,
            reloaded,
            target_path: self.active_config_path.to_string_lossy().into_owned(),
            backup_path: backup_path.map(|path| path.to_string_lossy().into_owned()),
            validation,
            diagnostics,
        }
    }

    fn explicit_rollback_locked(&self, shared: &mut SupervisorShared) -> RollbackExecution {
        let Some(last_known_good) = read_if_exists(&self.last_known_good_path) else {
            return self.rollback_execution(
                false,
                false,
                false,
                None,
                None,
                vec![diagnostic(
                    "rollback",
                    "没有找到最近可用配置 last-known-good.yaml",
                )],
            );
        };
        shared.rollback_active = true;
        shared.health = SupervisorHealth::RollingBack;
        let validation = self.validate_yaml(&last_known_good);
        if !validation.valid {
            shared.health = SupervisorHealth::Degraded;
            shared.notice = Some(
                "最近可用配置本身无法通过 mihomo 预检，已拒绝手动回滚。请重新导入或修正节点配置。"
                    .to_string(),
            );
            shared.last_error = shared.notice.clone();
            return self.rollback_execution(
                false,
                false,
                false,
                Some(self.last_known_good_path.clone()),
                Some(validation),
                vec![diagnostic(
                    "rollback",
                    "最近可用配置未通过 mihomo 预检，已拒绝回滚",
                )],
            );
        }
        let booted = self.boot_validated_yaml(shared, &last_known_good, true);
        if !booted {
            shared.health = SupervisorHealth::Degraded;
            shared.notice = Some("手动回滚到最近可用配置时内核仍然崩溃，托管内核已停止。请检查 mihomo 内核和节点配置。".to_string());
            shared.last_error = shared.notice.clone();
            return self.rollback_execution(
                false,
                true,
                false,
                Some(self.last_known_good_path.clone()),
                Some(validation),
                vec![diagnostic(
                    "rollback",
                    "最近可用配置已写回，但托管内核启动失败",
                )],
            );
        }
        shared.health = SupervisorHealth::Running;
        shared.rollback_active = true;
        shared.notice = Some("已按你的确认回退到最近可用配置，并重启托管内核。".to_string());
        self.rollback_execution(
            true,
            true,
            true,
            Some(self.last_known_good_path.clone()),
            Some(validation),
            vec![diagnostic("rollback", "已回退到最近可用配置并重启托管内核")],
        )
    }

    fn rollback_locked(&self, shared: &mut SupervisorShared, reason: &str) -> bool {
        shared.rollback_active = true;
        shared.health = SupervisorHealth::RollingBack;
        let Some(last_known_good) = read_if_exists(&self.last_known_good_path) else {
            shared.health = SupervisorHealth::Degraded;
            shared.notice = Some(format!(
                "新配置不可用（{reason}），但还没有可回滚的最近可用配置。请检查节点配置。"
            ));
            shared.last_error = shared.notice.clone();
            return false;
        };
        let validation = self.validate_yaml(&last_known_good);
        if !validation.valid {
            shared.health = SupervisorHealth::Degraded;
            shared.notice = Some("最近可用配置本身也无法通过 mihomo 预检，托管内核已停止。请重新导入或修正节点配置。".to_string());
            shared.last_error = shared.notice.clone();
            return false;
        }
        shared.restart_count += 1;
        if !self.boot_validated_yaml(shared, &last_known_good, true) {
            shared.health = SupervisorHealth::Degraded;
            shared.notice = Some(
                "回滚到最近可用配置时内核仍然崩溃，托管内核已停止。请检查 mihomo 内核和节点配置。"
                    .to_string(),
            );
            shared.last_error = shared.notice.clone();
            return false;
        }
        shared.health = SupervisorHealth::Running;
        shared.rollback_active = true;
        shared.notice = Some(format!(
            "新配置无效或在启动后崩溃，已自动回滚到最近可用配置并重启托管内核。原因：{reason}"
        ));
        true
    }

    fn make_apply_response(
        &self,
        applied: bool,
        valid: bool,
        reloaded: bool,
        rolled_back: bool,
        validation: ValidateResponse,
        diagnostics: Vec<PilotDiagnostic>,
    ) -> ApplyResponse {
        ApplyResponse {
            applied,
            valid,
            reloaded,
            rolled_back,
            target_path: self.active_config_path.to_string_lossy().into_owned(),
            backup_path: self
                .last_known_good_path
                .exists()
                .then(|| self.last_known_good_path.to_string_lossy().into_owned()),
            validation,
            diagnostics,
        }
    }

    pub async fn start(&self) {
        let mut shared = self
            .shared
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if shared.child.is_some() {
            return;
        }
        shared.shutting_down = false;
        shared.consecutive_failures = 0;
        let yaml = self.preferred_config_yaml();
        let validation = self.validate_yaml(&yaml);
        if !validation.valid {
            let _ = self.rollback_locked(&mut shared, "现有配置未通过启动前预检");
            return;
        }
        if !self.boot_validated_yaml(&mut shared, &yaml, false) {
            let _ = self.rollback_locked(&mut shared, "启动时内核在宽限期内退出");
        }
    }

    pub async fn apply_config(&self, input_yaml: &str) -> ApplyResponse {
        let yaml = prepare_managed_config_yaml(
            input_yaml,
            &self.controller_host,
            self.controller_port,
            self.mixed_port,
        );
        let mut shared = self
            .shared
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let validation = self.validate_yaml(&yaml);
        if !validation.valid {
            let reason = validation
                .diagnostics
                .first()
                .map(|entry| entry.message.clone())
                .unwrap_or_else(|| "配置未通过 mihomo 预检".to_string());
            shared.last_error = Some(reason);
            let rolled_back = self.rollback_locked(&mut shared, "配置未通过 mihomo 预检");
            let mut diagnostics = validation.diagnostics.clone();
            diagnostics.push(diagnostic(
                "rollback",
                if rolled_back {
                    "已回滚到最近可用配置并重启托管内核"
                } else {
                    "没有可用回滚配置或回滚失败"
                },
            ));
            return self.make_apply_response(
                false,
                false,
                false,
                rolled_back,
                validation,
                diagnostics,
            );
        }
        if self.boot_validated_yaml(&mut shared, &yaml, false) {
            return self.make_apply_response(true, true, true, false, validation, Vec::new());
        }
        let crash_message = shared
            .last_error
            .clone()
            .unwrap_or_else(|| "托管内核在启动宽限期内退出".to_string());
        let rolled_back = self.rollback_locked(&mut shared, "新配置在启动宽限期内导致内核崩溃");
        self.make_apply_response(
            false,
            true,
            false,
            rolled_back,
            validation,
            vec![
                diagnostic("reload", crash_message),
                diagnostic(
                    "rollback",
                    if rolled_back {
                        "已回滚到最近可用配置并重启托管内核"
                    } else {
                        "没有可用回滚配置或回滚失败"
                    },
                ),
            ],
        )
    }

    pub async fn rollback_to_last_known_good(&self) -> RollbackExecution {
        let mut shared = self
            .shared
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.explicit_rollback_locked(&mut shared)
    }

    pub async fn stop(&self) {
        let mut shared = self
            .shared
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        shared.watcher_generation += 1;
        self.stop_child_locked(&mut shared);
        shared.health = SupervisorHealth::Stopped;
        shared.notice = None;
    }

    pub async fn shutdown(&self) {
        let mut shared = self
            .shared
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        shared.shutting_down = true;
        shared.watcher_generation += 1;
        self.stop_child_locked(&mut shared);
        shared.health = SupervisorHealth::Stopped;
    }

    fn handle_crash_locked(&self, shared: &mut SupervisorShared, reason: &str) {
        if shared.shutting_down || shared.child.is_some() {
            return;
        }
        if shared.consecutive_failures >= self.max_restarts {
            shared.health = SupervisorHealth::Degraded;
            shared.notice = Some(format!(
                "托管内核连续异常退出，已达到自动重启上限。最后退出原因：{reason}"
            ));
            shared.last_error = shared.notice.clone();
            return;
        }
        if shared
            .last_boot_at
            .is_some_and(|booted_at| booted_at.elapsed() >= Duration::from_secs(10))
        {
            shared.consecutive_failures = 0;
        }
        shared.consecutive_failures += 1;
        shared.restart_count += 1;
        let multiplier = 1_u32
            .checked_shl(shared.consecutive_failures.saturating_sub(1))
            .unwrap_or(16);
        let backoff = (self.base_backoff * multiplier).min(self.max_backoff);
        shared.health = SupervisorHealth::BackingOff;
        shared.notice = Some(format!(
            "托管内核意外退出（{reason}），将在 {:.1} 秒后自动重启。",
            backoff.as_secs_f64()
        ));
        thread::sleep(backoff);
        if shared.shutting_down {
            return;
        }
        let yaml = self.preferred_config_yaml();
        let validation = self.validate_yaml(&yaml);
        if !validation.valid {
            let _ = self.rollback_locked(shared, "重启前配置未通过 mihomo 预检");
            return;
        }
        if self.boot_validated_yaml(shared, &yaml, false) {
            shared.notice = Some("托管内核意外退出后已自动重启。".to_string());
        } else {
            let _ = self.rollback_locked(shared, "自动重启后内核仍在启动宽限期内退出");
        }
    }
}
