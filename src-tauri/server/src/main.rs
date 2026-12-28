use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use stormpetrel_server::daemon::control_plane::{
    default_control_plane_token_path, load_or_create_control_token,
};
use stormpetrel_server::daemon::runtime::PilotRuntimeService;
use stormpetrel_server::daemon::server::{create_router, AppState};
use stormpetrel_server::daemon::util::default_pilot_store_path;
use stormpetrel_server::windows_service::{
    parse_service_cli, service_install_launch_arguments, service_web_root_candidates, ServiceCliCommand,
};

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("stormpetrel-server failed: {error}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    let args = std::env::args().collect::<Vec<_>>();
    match parse_service_cli(&args)? {
        None => {
            run_server_with_shutdown(async {
                let _ = tokio::signal::ctrl_c().await;
            })
            .await
        }
        Some(ServiceCliCommand::RunAsService) => run_as_windows_service(),
        Some(ServiceCliCommand::Status) => service_status_command(),
        Some(ServiceCliCommand::Install) => service_install_command(),
        Some(ServiceCliCommand::Uninstall) => service_uninstall_command(),
    }
}

async fn run_server_with_shutdown<F>(shutdown_signal: F) -> Result<(), String>
where
    F: Future<Output = ()> + Send + 'static,
{
    let port = std::env::var("STORMPETREL_PORT").unwrap_or_else(|_| "8787".to_string());
    let port = port
        .parse::<u16>()
        .map_err(|_| "STORMPETREL_PORT must be an integer from 1 to 65535".to_string())?;
    if port == 0 {
        return Err("STORMPETREL_PORT must be an integer from 1 to 65535".to_string());
    }

    let pilot_store_path = std::env::var("STORMPETREL_PILOT_STORE")
        .ok()
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(default_pilot_store_path);
    let pilot_config_path = std::env::var("STORMPETREL_PILOT_CONFIG")
        .ok()
        .filter(|path| !path.is_empty())
        .map(PathBuf::from);
    let web_root = std::env::var("STORMPETREL_WEB_ROOT")
        .ok()
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("dist/web"));

    let runtime_service = PilotRuntimeService::new(Some(pilot_store_path.clone()));
    let control_token_path = default_control_plane_token_path(&pilot_store_path);
    let control_token = load_or_create_control_token(&control_token_path)?;
    let state = AppState::new(
        pilot_store_path,
        pilot_config_path,
        runtime_service.clone(),
        web_root,
        control_token,
    );

    let simple_connection = state.simple.clone();
    let startup_runtime = runtime_service.clone();
    tokio::spawn(async move {
        if let Err(error) = simple_connection.restore_last_connection().await {
            eprintln!("automatic connection restore skipped: {error}");
        }
        if let Err(error) = startup_runtime.restore_startup_behavior().await {
            eprintln!("startup restore failed: {error}");
        }
    });

    let app = create_router(state);
    let address = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    let listener = tokio::net::TcpListener::bind(address)
        .await
        .map_err(|error| format!("unable to bind http://{address}: {error}"))?;
    println!("stormpetrel listening at http://{address}");

    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            shutdown_signal.await;
            println!("stormpetrel shutting down");
            if let Err(error) = runtime_service.shutdown().await {
                eprintln!("managed runtime cleanup failed: {error}");
            }
        })
        .await
        .map_err(|error| format!("stormpetrel server failed: {error}"))?;
    Ok(())
}

fn apply_service_entry_overrides(args: &[String]) {
    for pair in args[2..].chunks_exact(2) {
        let value = pair[1].as_str();
        match pair[0].as_str() {
            "--pilot-store" => std::env::set_var("STORMPETREL_PILOT_STORE", value),
            "--pilot-config" => std::env::set_var("STORMPETREL_PILOT_CONFIG", value),
            "--web-root" => std::env::set_var("STORMPETREL_WEB_ROOT", value),
            _ => {}
        }
    }
}

#[cfg(not(windows))]
fn run_as_windows_service() -> Result<(), String> {
    Err("Windows 服务模式只能在 Windows 上运行".to_string())
}

#[cfg(not(windows))]
fn service_status_command() -> Result<(), String> {
    Err("Windows 服务管理命令只能在 Windows 上运行".to_string())
}

#[cfg(not(windows))]
fn service_install_command() -> Result<(), String> {
    Err("Windows 服务安装只能在 Windows 上运行".to_string())
}

#[cfg(not(windows))]
fn service_uninstall_command() -> Result<(), String> {
    Err("Windows 服务卸载只能在 Windows 上运行".to_string())
}

#[cfg(windows)]
fn run_as_windows_service() -> Result<(), String> {
    let args = std::env::args().collect::<Vec<_>>();
    apply_service_entry_overrides(&args);
    windows_service_entry::run_dispatcher()
        .map_err(|error| format!("Windows SCM 服务入口失败: {error}"))
}

#[cfg(windows)]
mod windows_service_entry {
    use std::ffi::OsString;
    use std::sync::mpsc;
    use std::time::Duration;
    use windows_service::service::{
        ServiceControl, ServiceControlAccept, ServiceExitCode, ServiceState, ServiceStatus,
        ServiceType,
    };
    use windows_service::service_control_handler::{self, ServiceControlHandlerResult};
    use windows_service::{define_windows_service, service_dispatcher, Result};

    use crate::run_server_with_shutdown;
    use stormpetrel_server::windows_service::SERVICE_NAME;

    pub fn run_dispatcher() -> Result<()> {
        service_dispatcher::start(SERVICE_NAME, ffi_service_main)
    }

    define_windows_service!(ffi_service_main, stormpetrel_service_main);

    fn stormpetrel_service_main(_arguments: Vec<OsString>) {
        if let Err(error) = run_service() {
            eprintln!("Stormpetrel Windows service failed: {error}");
        }
    }

    fn run_service() -> std::result::Result<(), String> {
        let (shutdown_tx, shutdown_rx) = mpsc::channel::<()>();
        let event_handler = move |control_event| -> ServiceControlHandlerResult {
            match control_event {
                ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
                ServiceControl::Stop => {
                    let _ = shutdown_tx.send(());
                    ServiceControlHandlerResult::NoError
                }
                _ => ServiceControlHandlerResult::NotImplemented,
            }
        };
        let status_handle = service_control_handler::register(SERVICE_NAME, event_handler)
            .map_err(|error| format!("无法注册 Windows 服务控制处理器: {error}"))?;
        status_handle
            .set_service_status(ServiceStatus {
                service_type: ServiceType::OWN_PROCESS,
                current_state: ServiceState::Running,
                controls_accepted: ServiceControlAccept::STOP,
                exit_code: ServiceExitCode::Win32(0),
                checkpoint: 0,
                wait_hint: Duration::default(),
                process_id: None,
            })
            .map_err(|error| format!("无法报告 Windows 服务运行状态: {error}"))?;

        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .map_err(|error| format!("无法创建 Windows 服务 Tokio runtime: {error}"))?;
        let result = runtime.block_on(run_server_with_shutdown(async move {
            let _ = tokio::task::spawn_blocking(move || shutdown_rx.recv()).await;
        }));
        drop(runtime);

        status_handle
            .set_service_status(ServiceStatus {
                service_type: ServiceType::OWN_PROCESS,
                current_state: ServiceState::Stopped,
                controls_accepted: ServiceControlAccept::empty(),
                exit_code: ServiceExitCode::Win32(if result.is_ok() { 0 } else { 1 }),
                checkpoint: 0,
                wait_hint: Duration::default(),
                process_id: None,
            })
            .map_err(|error| format!("无法报告 Windows 服务停止状态: {error}"))?;
        result
    }
}

#[cfg(windows)]
fn service_manager(
    access: windows_service::service_manager::ServiceManagerAccess,
) -> Result<windows_service::service_manager::ServiceManager, String> {
    windows_service::service_manager::ServiceManager::local_computer(None::<&str>, access)
        .map_err(|error| format!("无法连接 Windows 服务控制管理器: {error}"))
}

#[cfg(windows)]
fn windows_service_state_name(state: windows_service::service::ServiceState) -> &'static str {
    use windows_service::service::ServiceState;
    match state {
        ServiceState::Running => "running",
        ServiceState::Stopped => "stopped",
        ServiceState::StartPending => "start-pending",
        ServiceState::StopPending => "stop-pending",
        ServiceState::Paused => "paused",
        ServiceState::ContinuePending => "continue-pending",
        ServiceState::PausePending => "pause-pending",
    }
}

#[cfg(windows)]
fn service_status_command() -> Result<(), String> {
    use windows_service::service::ServiceAccess;
    use windows_service::service_manager::ServiceManagerAccess;
    use windows_sys::Win32::Foundation::ERROR_SERVICE_DOES_NOT_EXIST;

    let manager = service_manager(ServiceManagerAccess::CONNECT)?;
    match manager.open_service(
        stormpetrel_server::windows_service::SERVICE_NAME,
        ServiceAccess::QUERY_STATUS,
    ) {
        Ok(service) => {
            let status = service
                .query_status()
                .map_err(|error| format!("无法查询 Stormpetrel 服务状态: {error}"))?;
            println!(
                "service={}\ninstalled=true\nstate={}",
                stormpetrel_server::windows_service::SERVICE_NAME,
                windows_service_state_name(status.current_state)
            );
        }
        Err(windows_service::Error::Winapi(error))
            if error.raw_os_error() == Some(ERROR_SERVICE_DOES_NOT_EXIST as i32) =>
        {
            println!(
                "service={}\ninstalled=false\nstate=not-installed",
                stormpetrel_server::windows_service::SERVICE_NAME
            );
        }
        Err(error) => return Err(format!("无法查询 Stormpetrel 服务状态: {error}")),
    }
    Ok(())
}

#[cfg(windows)]
fn service_install_command() -> Result<(), String> {
    use std::ffi::OsString;
    use windows_service::service::{
        ServiceAccess, ServiceErrorControl, ServiceInfo, ServiceStartType, ServiceType,
    };
    use windows_service::service_manager::ServiceManagerAccess;

    let executable = std::env::current_exe()
        .map_err(|error| format!("无法定位 stormpetrel-server.exe: {error}"))?;
    let plan = stormpetrel_server::windows_service::service_install_plan(&executable);
    let pilot_store_path = std::env::var("STORMPETREL_PILOT_STORE")
        .ok()
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(stormpetrel_server::daemon::util::default_pilot_store_path);
    let pilot_config_path = std::env::var("STORMPETREL_PILOT_CONFIG")
        .ok()
        .filter(|path| !path.is_empty())
        .map(PathBuf::from);
    let web_root = std::env::var("STORMPETREL_WEB_ROOT")
        .ok()
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .filter(|path| path.is_dir())
        .or_else(|| {
            service_web_root_candidates(&executable)
                .into_iter()
                .find(|path| path.is_dir())
        })
        .ok_or_else(|| {
            "无法定位随应用打包的 web 目录；请从桌面版安装目录运行 service install".to_string()
        })?;
    if pilot_store_path.is_file() {
        if let Err(error) = stormpetrel_server::daemon::store::load_pilot_store(&pilot_store_path) {
            eprintln!("无法把已保存的节点密钥迁移成常驻服务可读格式：{error}");
        }
    }
    let launch_arguments = service_install_launch_arguments(
        &pilot_store_path,
        pilot_config_path.as_deref(),
        &web_root,
    );
    let manager = service_manager(
        ServiceManagerAccess::CONNECT | ServiceManagerAccess::CREATE_SERVICE,
    )?;
    let service_info = || ServiceInfo {
        name: OsString::from(plan.name),
        display_name: OsString::from(plan.display_name),
        service_type: ServiceType::OWN_PROCESS,
        start_type: if plan.auto_start {
            ServiceStartType::AutoStart
        } else {
            ServiceStartType::OnDemand
        },
        error_control: ServiceErrorControl::Normal,
        executable_path: plan.executable_path.clone(),
        launch_arguments: launch_arguments.clone(),
        dependencies: vec![],
        account_name: None,
        account_password: None,
    };
    let service = match manager.open_service(
        stormpetrel_server::windows_service::SERVICE_NAME,
        ServiceAccess::CHANGE_CONFIG | ServiceAccess::START,
    ) {
        Ok(existing) => {
            existing
                .change_config(&service_info())
                .map_err(|error| format!("无法更新 Stormpetrel Windows 服务配置（需要管理员权限）: {error}"))?;
            existing
        }
        Err(_) => manager
            .create_service(
                &service_info(),
                ServiceAccess::CHANGE_CONFIG | ServiceAccess::START,
            )
            .map_err(|error| format!("无法安装 Stormpetrel Windows 服务（需要管理员权限）: {error}"))?,
    };
    service
        .set_description(stormpetrel_server::windows_service::SERVICE_DESCRIPTION)
        .map_err(|error| format!("无法写入 Stormpetrel 服务描述: {error}"))?;
    match service.start::<OsString>(&[]) {
        Ok(()) => {}
        Err(windows_service::Error::Winapi(error)) if error.raw_os_error() == Some(1056) => {}
        Err(error) => {
            return Err(format!("Stormpetrel Windows 服务已安装，但启动失败: {error}"));
        }
    }
    println!("Stormpetrel Windows 服务已安装并启动；它将在系统启动时自动运行。");
    Ok(())
}

#[cfg(windows)]
fn service_uninstall_command() -> Result<(), String> {
    use windows_service::service::{ServiceAccess, ServiceState};
    use windows_service::service_manager::ServiceManagerAccess;

    let manager = service_manager(ServiceManagerAccess::CONNECT)?;
    let service = manager
        .open_service(
            stormpetrel_server::windows_service::SERVICE_NAME,
            ServiceAccess::QUERY_STATUS | ServiceAccess::STOP | ServiceAccess::DELETE,
        )
        .map_err(|error| format!("无法打开 Stormpetrel Windows 服务（需要管理员权限）: {error}"))?;
    if service
        .query_status()
        .map_err(|error| format!("无法查询 Stormpetrel 服务状态: {error}"))?
        .current_state
        != ServiceState::Stopped
    {
        service
            .stop()
            .map_err(|error| format!("无法停止 Stormpetrel Windows 服务: {error}"))?;
    }
    service
        .delete()
        .map_err(|error| format!("无法卸载 Stormpetrel Windows 服务: {error}"))?;
    println!("Stormpetrel Windows 服务已卸载。");
    Ok(())
}
