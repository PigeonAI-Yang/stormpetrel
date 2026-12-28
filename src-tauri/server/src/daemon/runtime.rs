use crate::daemon::compiler::{compile_pilot_config_with_tun, validate_pilot_tun_settings};
use crate::daemon::core_installer::ensure_mihomo_core_executable;
use crate::daemon::model::{
    ClashVergeDetection, LayerServiceMode, PilotRuntimeResponse, PilotRuntimeSettings,
    PilotRuntimeSettingsResponse, RollbackExecution, UpdatePilotRuntimeSettingsRequest,
    CLASH_VERGE_CONFLICT_MESSAGE,
};
use crate::daemon::store::{load_pilot_store, load_runtime_settings, save_runtime_settings};
use crate::daemon::supervisor::MihomoKernelSupervisor;
use crate::daemon::util::{
    default_managed_core_path, default_runtime_settings_path, now_iso, write_text_file_atomic,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use tokio::sync::Mutex as AsyncMutex;

const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
const INTERNET_SETTINGS_KEY: &str =
    r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings";

fn hidden_command(program: &str) -> Command {
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

pub fn execute_command(program: &str, args: &[&str]) -> (Option<i32>, String, String, Option<String>) {
    match hidden_command(program).args(args).output() {
        Ok(output) => (
            output.status.code(),
            String::from_utf8_lossy(&output.stdout).into_owned(),
            String::from_utf8_lossy(&output.stderr).into_owned(),
            None,
        ),
        Err(error) => (None, String::new(), String::new(), Some(error.to_string())),
    }
}

fn require_command_success(
    result: (Option<i32>, String, String, Option<String>),
    label: &str,
) -> Result<(), String> {
    let (exit_code, stdout, stderr, error) = result;
    if error.is_none() && exit_code == Some(0) {
        return Ok(());
    }
    let detail = [
        error.unwrap_or_default(),
        stderr.trim().to_string(),
        stdout.trim().to_string(),
    ]
    .into_iter()
    .find(|part| !part.is_empty())
    .unwrap_or_else(|| format!("exit code {}", exit_code.unwrap_or(-1)));
    Err(format!("{label}失败：{detail}"))
}

pub struct WindowsAutostartController {
    pub supported: bool,
    executable_path: String,
    value_name: String,
}

impl WindowsAutostartController {
    pub fn new() -> Self {
        let executable_path = std::env::var("STORMPETREL_DESKTOP_EXECUTABLE").unwrap_or_default();
        Self {
            supported: cfg!(windows) && !executable_path.trim().is_empty(),
            executable_path,
            value_name: "Stormpetrel".to_string(),
        }
    }

    pub fn set_enabled(&self, enabled: bool) -> Result<(), String> {
        if !self.supported {
            return Err("Windows 开机自启只在 Windows 桌面环境可用".to_string());
        }
        if enabled {
            let command = format!("\"{}\"", self.executable_path);
            return require_command_success(
                execute_command(
                    "reg.exe",
                    &[
                        "add",
                        RUN_KEY,
                        "/v",
                        &self.value_name,
                        "/t",
                        "REG_SZ",
                        "/d",
                        &command,
                        "/f",
                    ],
                ),
                "写入 Windows 开机自启",
            );
        }
        let existing = execute_command("reg.exe", &["query", RUN_KEY, "/v", &self.value_name]);
        if existing.3.is_none() && existing.0 == Some(0) {
            require_command_success(
                execute_command(
                    "reg.exe",
                    &["delete", RUN_KEY, "/v", &self.value_name, "/f"],
                ),
                "移除 Windows 开机自启",
            )?;
        }
        Ok(())
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct ProxyOwnership {
    version: u32,
    #[serde(rename = "previousEnable")]
    previous_enable: bool,
    #[serde(rename = "previousServer")]
    previous_server: Option<String>,
}

fn parse_dword(output: &str, value_name: &str) -> bool {
    output.lines().any(|line| {
        let upper = line.to_ascii_uppercase();
        if !upper.contains(&value_name.to_ascii_uppercase()) || !upper.contains("REG_DWORD") {
            return false;
        }
        upper
            .split("REG_DWORD")
            .nth(1)
            .and_then(|tail| tail.split_whitespace().next())
            .and_then(|hex| hex.strip_prefix("0X").map(str::to_string))
            .and_then(|digits| u32::from_str_radix(&digits, 16).ok())
            .is_some_and(|value| value != 0)
    })
}

fn parse_string_value(output: &str, value_name: &str) -> Option<String> {
    for line in output.lines() {
        let upper = line.to_ascii_uppercase();
        if upper.contains(&value_name.to_ascii_uppercase()) && upper.contains("REG_SZ") {
            if let Some(index) = upper.find("REG_SZ") {
                let value = line[index + "REG_SZ".len()..].trim();
                if !value.is_empty() {
                    return Some(value.to_string());
                }
            }
        }
    }
    None
}

impl Default for WindowsAutostartController {
    fn default() -> Self {
        Self::new()
    }
}

pub struct WindowsSystemProxyController {
    pub supported: bool,
    ownership_path: PathBuf,
}

impl WindowsSystemProxyController {
    pub fn new(ownership_path: PathBuf) -> Self {
        Self {
            supported: cfg!(windows),
            ownership_path,
        }
    }

    pub fn is_owned(&self) -> bool {
        fs::read_to_string(&self.ownership_path)
            .ok()
            .and_then(|source| serde_json::from_str::<ProxyOwnership>(&source).ok())
            .is_some()
    }

    fn query_current(&self) -> (bool, Option<String>) {
        let result = execute_command("reg.exe", &["query", INTERNET_SETTINGS_KEY]);
        if result.3.is_some() || result.0 != Some(0) {
            return (false, None);
        }
        (
            parse_dword(&result.1, "ProxyEnable"),
            parse_string_value(&result.1, "ProxyServer"),
        )
    }

    pub fn enable(&self, port: u16) -> Result<(), String> {
        if !self.supported {
            return Err("Windows 系统代理只在 Windows 桌面环境可用".to_string());
        }
        let (previous_enable, previous_server) = self.query_current();
        let ownership = ProxyOwnership {
            version: 1,
            previous_enable,
            previous_server: previous_server.clone(),
        };
        let serialized =
            serde_json::to_string_pretty(&ownership).map_err(|error| error.to_string())?;
        write_text_file_atomic(&self.ownership_path, &format!("{serialized}\n"))
            .map_err(|error| error.to_string())?;
        let server = format!("127.0.0.1:{port}");
        let result = require_command_success(
            execute_command(
                "reg.exe",
                &[
                    "add",
                    INTERNET_SETTINGS_KEY,
                    "/v",
                    "ProxyServer",
                    "/t",
                    "REG_SZ",
                    "/d",
                    &server,
                    "/f",
                ],
            ),
            "写入 Windows 系统代理地址",
        )
        .and_then(|()| {
            require_command_success(
                execute_command(
                    "reg.exe",
                    &[
                        "add",
                        INTERNET_SETTINGS_KEY,
                        "/v",
                        "ProxyEnable",
                        "/t",
                        "REG_DWORD",
                        "/d",
                        "1",
                        "/f",
                    ],
                ),
                "启用 Windows 系统代理",
            )
        });
        if result.is_err() {
            let _ = fs::remove_file(&self.ownership_path);
        }
        result
    }

    pub fn disable_if_owned(&self) -> Result<bool, String> {
        let Ok(source) = fs::read_to_string(&self.ownership_path) else {
            return Ok(false);
        };
        let Ok(ownership) = serde_json::from_str::<ProxyOwnership>(&source) else {
            return Ok(false);
        };
        if let Some(previous_server) = ownership.previous_server {
            let _ = execute_command(
                "reg.exe",
                &[
                    "add",
                    INTERNET_SETTINGS_KEY,
                    "/v",
                    "ProxyServer",
                    "/t",
                    "REG_SZ",
                    "/d",
                    &previous_server,
                    "/f",
                ],
            );
        } else {
            let _ = execute_command(
                "reg.exe",
                &["delete", INTERNET_SETTINGS_KEY, "/v", "ProxyServer", "/f"],
            );
        }
        let enable = if ownership.previous_enable { "1" } else { "0" };
        let _ = execute_command(
            "reg.exe",
            &[
                "add",
                INTERNET_SETTINGS_KEY,
                "/v",
                "ProxyEnable",
                "/t",
                "REG_DWORD",
                "/d",
                enable,
                "/f",
            ],
        );
        let _ = fs::remove_file(&self.ownership_path);
        Ok(true)
    }
}

fn base_name(value: &str) -> String {
    let normalized = value.replace('\\', "/").trim().to_lowercase();
    normalized
        .rsplit('/')
        .next()
        .unwrap_or(normalized.as_str())
        .to_string()
}

fn is_clash_verge_process(name: &str, command_line: &str) -> bool {
    let names = HashSet::from([
        "verge-mihomo.exe",
        "verge-mihomo",
        "clash-verge.exe",
        "clash-verge",
        "clash verge.exe",
        "clash verge",
        "clash-verge-service.exe",
        "clash-verge-service",
    ]);
    let process_name = base_name(name);
    if names.contains(process_name.as_str()) {
        return true;
    }
    let executable = base_name(command_line.split_whitespace().next().unwrap_or_default());
    names.contains(executable.as_str())
}

fn windows_service_output_is_running(output: &str) -> bool {
    output.lines().any(|line| {
        let upper = line.trim().to_ascii_uppercase();
        upper.starts_with("STATE") && upper.contains(": 4")
    })
}

pub fn detect_clash_verge() -> ClashVergeDetection {
    let mut processes = Vec::new();
    if cfg!(windows) {
        let result = execute_command("tasklist.exe", &["/FO", "CSV", "/NH"]);
        if result.3.is_none() && result.0 == Some(0) {
            for line in result.1.lines() {
                let trimmed = line.trim();
                if !trimmed.starts_with('"') {
                    continue;
                }
                if let Some(end) = trimmed.find("\",") {
                    if end > 1 {
                        let name = &trimmed[1..end];
                        if is_clash_verge_process(name, name)
                            && !processes.contains(&name.to_string())
                        {
                            processes.push(name.to_string());
                        }
                    }
                }
            }
        }
        let service = execute_command("sc.exe", &["query", "clash_verge_service"]);
        if service.3.is_none()
            && service.0 == Some(0)
            && windows_service_output_is_running(&service.1)
            && !processes.contains(&"clash-verge-service.exe".to_string())
        {
            processes.push("clash-verge-service.exe".to_string());
        }
    } else {
        let result = execute_command("ps", &["-eo", "comm=,args="]);
        if result.3.is_none() && result.0 == Some(0) {
            for line in result.1.lines() {
                let mut parts = line.split_whitespace();
                let Some(name) = parts.next() else { continue };
                let command_line = parts.collect::<Vec<_>>().join(" ");
                if is_clash_verge_process(name, &command_line)
                    && !processes.contains(&name.to_string())
                {
                    processes.push(name.to_string());
                }
            }
        }
    }
    processes.truncate(32);
    let running = !processes.is_empty();
    ClashVergeDetection {
        running,
        processes,
        notice: running.then(|| CLASH_VERGE_CONFLICT_MESSAGE.to_string()),
    }
}

pub fn managed_core_path_is_externally_provided() -> bool {
    std::env::var("STORMPETREL_MIHOMO_CORE_PATH").is_ok_and(|value| !value.is_empty())
        || std::env::var("MIHOMO_CORE_PATH").is_ok_and(|value| !value.is_empty())
}


pub fn layer_service_mode_from_env() -> LayerServiceMode {
    if std::env::var("STORMPETREL_LAYER_MODE").is_ok_and(|value| value == "managed-sidecar") {
        LayerServiceMode::ManagedSidecar
    } else {
        LayerServiceMode::AttachedService
    }
}

#[derive(Clone)]
pub struct PilotRuntimeService {
    settings_path: PathBuf,
    pilot_store_path: Option<PathBuf>,
    pub kernel_supervisor: MihomoKernelSupervisor,
    autostart: Arc<WindowsAutostartController>,
    system_proxy: Arc<WindowsSystemProxyController>,
    settings_cache: Arc<Mutex<Option<PilotRuntimeSettings>>>,
    queue: Arc<AsyncMutex<()>>,
}

impl PilotRuntimeService {
    pub fn new(pilot_store_path: Option<PathBuf>) -> Self {
        let settings_path = default_runtime_settings_path(
            pilot_store_path
                .as_deref()
                .unwrap_or_else(|| Path::new("pilot-model.json")),
        );
        Self::with_settings_path(pilot_store_path, settings_path)
    }

    pub fn with_settings_path(pilot_store_path: Option<PathBuf>, settings_path: PathBuf) -> Self {
        let ownership_path = settings_path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join("system-proxy-owner.json");
        Self {
            settings_path,
            pilot_store_path,
            kernel_supervisor: MihomoKernelSupervisor::default(),
            autostart: Arc::new(WindowsAutostartController::new()),
            system_proxy: Arc::new(WindowsSystemProxyController::new(ownership_path)),
            settings_cache: Arc::new(Mutex::new(None)),
            queue: Arc::new(AsyncMutex::new(())),
        }
    }

    pub fn get_settings(&self) -> Result<PilotRuntimeSettings, String> {
        {
            let cache = self
                .settings_cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(settings) = cache.as_ref() {
                return Ok(settings.clone());
            }
        }
        let settings = load_runtime_settings(&self.settings_path)?;
        let mut cache = self
            .settings_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *cache = Some(settings.clone());
        Ok(settings)
    }

    pub fn settings_response(&self) -> Result<PilotRuntimeSettingsResponse, String> {
        Ok(PilotRuntimeSettingsResponse {
            settings: self.get_settings()?,
            windows_autostart_supported: self.autostart.supported,
            system_proxy_supported: self.system_proxy.supported,
        })
    }

    async fn start_managed_kernel(&self) -> Result<(), String> {
        if !managed_core_path_is_externally_provided() {
            ensure_mihomo_core_executable(&default_managed_core_path()).await?;
        }
        if let Some(store_path) = &self.pilot_store_path {
            if let Some(store) = load_pilot_store(store_path)? {
                let settings = self.get_settings()?;
                let compiled = compile_pilot_config_with_tun(&store.config, &settings.tun)
                    .map_err(|error| error.to_string())?;
                self.kernel_supervisor.apply_config(&compiled.yaml).await;
                return Ok(());
            }
        }
        self.kernel_supervisor.start().await;
        Ok(())
    }

    pub async fn update_settings(
        &self,
        input: UpdatePilotRuntimeSettingsRequest,
    ) -> Result<PilotRuntimeSettingsResponse, String> {
        let _serialized = self.queue.lock().await;
        let current = self.get_settings()?;
        let mut next = PilotRuntimeSettings {
            managed_mode: input.managed_mode.unwrap_or(current.managed_mode),
            windows_autostart: input.windows_autostart.unwrap_or(current.windows_autostart),
            system_proxy: input.system_proxy.unwrap_or(current.system_proxy),
            tun: input.tun.clone().unwrap_or_else(|| current.tun.clone()),
        };
        if current.managed_mode && !next.managed_mode {
            next.system_proxy = false;
            next.tun.enabled = false;
        }
        if next.system_proxy && !next.managed_mode {
            return Err("请先开启托管内核模式，再启用 Windows 系统代理".to_string());
        }
        if next.tun.enabled && !next.managed_mode {
            return Err("请先开启托管内核模式，再启用 TUN 接管".to_string());
        }
        let enables_connection = input.system_proxy == Some(true)
            || input.tun.as_ref().is_some_and(|tun| tun.enabled);
        if enables_connection && detect_clash_verge().running {
            return Err(CLASH_VERGE_CONFLICT_MESSAGE.to_string());
        }
        let tun_errors = validate_pilot_tun_settings(&next.tun);
        if !tun_errors.is_empty() {
            return Err(format!("TUN 设置不符合受支持的范围：{}", tun_errors.join("；")));
        }

        if next.managed_mode != current.managed_mode {
            if next.managed_mode {
                self.start_managed_kernel().await?;
            } else {
                self.system_proxy.disable_if_owned()?;
                self.kernel_supervisor.stop().await;
            }
        }
        if next.system_proxy != current.system_proxy {
            if next.system_proxy {
                if !self.kernel_supervisor.status().running {
                    return Err("请先开启并等待托管内核运行，再启用 Windows 系统代理".to_string());
                }
                self.system_proxy
                    .enable(self.kernel_supervisor.mixed_port())?;
            } else {
                self.system_proxy.disable_if_owned()?;
            }
        }
        if next.windows_autostart != current.windows_autostart && self.autostart.supported {
            self.autostart.set_enabled(next.windows_autostart)?;
        }
        let tun_changed = next.tun != current.tun;
        if tun_changed && next.managed_mode {
            if let Some(store_path) = &self.pilot_store_path {
                if let Some(store) = load_pilot_store(store_path)? {
                    let compiled = compile_pilot_config_with_tun(&store.config, &next.tun)
                        .map_err(|error| error.to_string())?;
                    self.kernel_supervisor.apply_config(&compiled.yaml).await;
                }
            }
        }
        let saved = save_runtime_settings(&self.settings_path, next)?;
        let mut cache = self
            .settings_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *cache = Some(saved);
        drop(cache);
        self.settings_response()
    }

    pub async fn managed_target(&self) -> Option<crate::daemon::mihomo::ControllerTarget> {
        let settings = self.get_settings().ok()?;
        settings
            .managed_mode
            .then(|| crate::daemon::mihomo::ControllerTarget {
                base_url: self.kernel_supervisor.controller_url(),
                secret: None,
            })
    }

    pub async fn apply_managed_config(&self, yaml: &str) -> crate::daemon::model::ApplyResponse {
        let _serialized = self.queue.lock().await;
        self.kernel_supervisor.apply_config(yaml).await
    }

    pub async fn rollback_managed_config(&self) -> RollbackExecution {
        let _serialized = self.queue.lock().await;
        self.kernel_supervisor.rollback_to_last_known_good().await
    }

    pub fn runtime_response(&self) -> Result<PilotRuntimeResponse, String> {
        let settings = self.get_settings()?;
        let clash_verge = detect_clash_verge();
        let system_proxy_owned = self.system_proxy.is_owned();
        let supervisor = self.kernel_supervisor.status();
        let mut notices = Vec::new();
        if let Some(notice) = &clash_verge.notice {
            notices.push(notice.clone());
        }
        if let Some(notice) = &supervisor.notice {
            notices.push(notice.clone());
        }
        if settings.managed_mode
            && !supervisor.running
            && !matches!(
                supervisor.health,
                crate::daemon::model::SupervisorHealth::Starting
                    | crate::daemon::model::SupervisorHealth::BackingOff
            )
        {
            notices.push(
                "托管内核模式已开启，但内核当前未运行。请查看下方错误信息或重新应用配置。"
                    .to_string(),
            );
        }
        Ok(PilotRuntimeResponse {
            generated_at: now_iso(),
            service_mode: layer_service_mode_from_env(),
            settings,
            clash_verge,
            supervisor,
            system_proxy_owned,
            notices,
            proxy_groups: Vec::new(),
        })
    }


    pub async fn restore_startup_behavior(&self) -> Result<(), String> {
        let settings = self.get_settings()?;
        if settings.windows_autostart && self.autostart.supported {
            self.autostart.set_enabled(true)?;
        }
        self.restore_managed_mode().await
    }

    pub async fn restore_managed_mode(&self) -> Result<(), String> {
        let settings = self.get_settings()?;
        if !settings.managed_mode {
            return Ok(());
        }
        self.start_managed_kernel().await?;
        if settings.system_proxy && self.kernel_supervisor.status().running {
            self.system_proxy
                .enable(self.kernel_supervisor.mixed_port())?;
        }
        Ok(())
    }

    pub async fn shutdown(&self) -> Result<(), String> {
        let mut errors = Vec::new();
        if let Err(error) = self.system_proxy.disable_if_owned() {
            errors.push(error);
        }
        self.kernel_supervisor.shutdown().await;
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clash_verge_detection_includes_ui_core_and_service_process_names() {
        assert!(is_clash_verge_process("verge-mihomo.exe", "verge-mihomo.exe -d cfg"));
        assert!(is_clash_verge_process("clash-verge.exe", "clash-verge.exe"));
        assert!(is_clash_verge_process(
            "clash-verge-service.exe",
            r"C:\Program Files\Clash Verge\clash-verge-service.exe"
        ));
        assert!(!is_clash_verge_process("mihomo.exe", "mihomo.exe -d stormpetrel"));
    }

    #[test]
    fn clash_verge_service_query_parser_only_treats_state_four_as_running() {
        assert!(windows_service_output_is_running(
            "SERVICE_NAME: clash_verge_service
        STATE              : 4  RUNNING
"
        ));
        assert!(!windows_service_output_is_running(
            "SERVICE_NAME: clash_verge_service
        STATE              : 1  STOPPED
"
        ));
    }
}
