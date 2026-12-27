use std::ffi::OsString;
use std::path::{Path, PathBuf};

pub const SERVICE_NAME: &str = "Stormpetrel";
pub const SERVICE_DISPLAY_NAME: &str = "Stormpetrel 控制面常驻服务";
pub const SERVICE_DESCRIPTION: &str =
    "Stormpetrel loopback control plane and managed mihomo supervisor";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServiceCliCommand {
    RunAsService,
    Status,
    Install,
    Uninstall,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceInstallPlan {
    pub name: &'static str,
    pub display_name: &'static str,
    pub executable_path: PathBuf,
    pub launch_arguments: Vec<&'static str>,
    pub auto_start: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlannedServiceState {
    Running,
    Stopped,
    StartPending,
    StopPending,
    Paused,
    Unknown,
    NotInstalled,
}

pub fn parse_service_cli(args: &[String]) -> Result<Option<ServiceCliCommand>, String> {
    if args.len() >= 2 && args[1] == "--service" {
        let trailing = &args[2..];
        if !trailing.len().is_multiple_of(2) {
            return Err("用法: stormpetrel-server --service [--pilot-store PATH] [--pilot-config PATH] [--web-root PATH]".to_string());
        }
        let mut seen = Vec::new();
        for pair in trailing.chunks_exact(2) {
            if !matches!(pair[0].as_str(), "--pilot-store" | "--pilot-config" | "--web-root") {
                return Err(format!("未知的 service 参数: {}", pair[0]));
            }
            if pair[1].is_empty() || seen.contains(&pair[0].as_str()) {
                return Err("service 参数缺失路径或被重复传递".to_string());
            }
            seen.push(pair[0].as_str());
        }
        return Ok(Some(ServiceCliCommand::RunAsService));
    }
    if args.len() == 3 && args[1] == "service" {
        return match args[2].as_str() {
            "status" => Ok(Some(ServiceCliCommand::Status)),
            "install" => Ok(Some(ServiceCliCommand::Install)),
            "uninstall" => Ok(Some(ServiceCliCommand::Uninstall)),
            other => Err(format!("未知的 service 命令: {other}")),
        };
    }
    if args.len() > 1 {
        return Err("用法: stormpetrel-server [--service | service status|install|uninstall]".to_string());
    }
    Ok(None)
}

pub fn service_install_plan(executable_path: &Path) -> ServiceInstallPlan {
    ServiceInstallPlan {
        name: SERVICE_NAME,
        display_name: SERVICE_DISPLAY_NAME,
        executable_path: executable_path.to_path_buf(),
        launch_arguments: vec!["--service"],
        auto_start: true,
    }
}

pub fn service_install_launch_arguments(
    pilot_store_path: &Path,
    pilot_config_path: Option<&Path>,
    web_root: &Path,
) -> Vec<OsString> {
    let mut arguments = vec![
        OsString::from("--service"),
        OsString::from("--pilot-store"),
        pilot_store_path.as_os_str().to_os_string(),
    ];
    if let Some(path) = pilot_config_path {
        arguments.push(OsString::from("--pilot-config"));
        arguments.push(path.as_os_str().to_os_string());
    }
    arguments.push(OsString::from("--web-root"));
    arguments.push(web_root.as_os_str().to_os_string());
    arguments
}

pub fn service_web_root_candidates(executable_path: &Path) -> Vec<PathBuf> {
    let Some(parent) = executable_path.parent() else {
        return Vec::new();
    };
    vec![parent.join("web"), parent.join("resources").join("web")]
}

pub fn parse_sc_query_state(output: &str) -> PlannedServiceState {
    if output.contains("1060") || output.contains("does not exist") {
        return PlannedServiceState::NotInstalled;
    }
    for line in output.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with("STATE") {
            continue;
        }
        let upper = trimmed.to_ascii_uppercase();
        if upper.contains("RUNNING") {
            return PlannedServiceState::Running;
        }
        if upper.contains("STOP_PENDING") {
            return PlannedServiceState::StopPending;
        }
        if upper.contains("START_PENDING") {
            return PlannedServiceState::StartPending;
        }
        if upper.contains("PAUSED") {
            return PlannedServiceState::Paused;
        }
        if upper.contains("STOPPED") {
            return PlannedServiceState::Stopped;
        }
        return PlannedServiceState::Unknown;
    }
    PlannedServiceState::Unknown
}

pub fn service_state_name(state: PlannedServiceState) -> &'static str {
    match state {
        PlannedServiceState::Running => "running",
        PlannedServiceState::Stopped => "stopped",
        PlannedServiceState::StartPending => "start-pending",
        PlannedServiceState::StopPending => "stop-pending",
        PlannedServiceState::Paused => "paused",
        PlannedServiceState::Unknown => "unknown",
        PlannedServiceState::NotInstalled => "not-installed",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn service_cli_parsing_is_exact_and_fail_closed() {
        let exe = "stormpetrel-server.exe".to_string();
        assert_eq!(
            parse_service_cli(std::slice::from_ref(&exe)).expect("bare server invocation"),
            None
        );
        assert_eq!(
            parse_service_cli(&[exe.clone(), "--service".to_string()]).expect("service entry"),
            Some(ServiceCliCommand::RunAsService)
        );
        assert_eq!(
            parse_service_cli(&[exe.clone(), "service".to_string(), "status".to_string()])
                .expect("status command"),
            Some(ServiceCliCommand::Status)
        );
        assert!(parse_service_cli(&[exe.clone(), "service".to_string(), "start".to_string()]).is_err());
        assert_eq!(
            parse_service_cli(&[
                exe,
                "--service".to_string(),
                "--pilot-store".to_string(),
                r"C:\Users\demo\AppData\Roaming\stormpetrel\pilot-model.json".to_string(),
                "--web-root".to_string(),
                r"C:\Program Files\Stormpetrel\resources\web".to_string()
            ])
            .expect("service entry with explicit shared paths"),
            Some(ServiceCliCommand::RunAsService)
        );
    }

    #[test]
    fn install_launch_arguments_pin_user_data_and_web_root_without_shell() {
        let arguments = service_install_launch_arguments(
            Path::new(r"C:\Users\demo\AppData\Roaming\stormpetrel\pilot-model.json"),
            None,
            Path::new(r"C:\Program Files\Stormpetrel\resources\web"),
        );
        assert_eq!(arguments.first().map(|value| value.to_string_lossy()), Some("--service".into()));
        assert!(arguments.iter().any(|value| value.to_string_lossy().contains("pilot-model.json")));
        assert!(arguments.iter().any(|value| value.to_string_lossy().ends_with("web")));
        assert!(!arguments.iter().any(|value| value.to_string_lossy().contains("cmd.exe")));
    }

    #[test]
    fn web_root_candidates_cover_bundled_resource_layouts() {
        let candidates = service_web_root_candidates(Path::new(r"C:\Program Files\Stormpetrel\stormpetrel-server.exe"));
        assert!(candidates.iter().any(|path| path.ends_with("web")));
        assert!(candidates.iter().any(|path| path.to_string_lossy().contains("resources")));
    }

    #[test]
    fn install_plan_never_uses_shell_and_launches_service_entrypoint() {
        let plan = service_install_plan(Path::new(r"C:\Program Files\Stormpetrel\stormpetrel-server.exe"));
        assert_eq!(plan.name, "Stormpetrel");
        assert_eq!(plan.launch_arguments, vec!["--service"]);
        assert!(plan.auto_start);
        assert!(plan
            .executable_path
            .to_string_lossy()
            .ends_with("stormpetrel-server.exe"));
    }

    #[test]
    fn sc_query_state_parser_covers_running_stopped_and_missing_service() {
        assert_eq!(
            parse_sc_query_state("SERVICE_NAME: Stormpetrel\n        STATE              : 4  RUNNING\n"),
            PlannedServiceState::Running
        );
        assert_eq!(
            parse_sc_query_state("SERVICE_NAME: Stormpetrel\n        STATE              : 1  STOPPED\n"),
            PlannedServiceState::Stopped
        );
        assert_eq!(
            parse_sc_query_state("[SC] EnumQueryServicesStatus:OpenService FAILED 1060"),
            PlannedServiceState::NotInstalled
        );
    }
}
