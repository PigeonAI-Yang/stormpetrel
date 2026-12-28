#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    fs,
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, RunEvent, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_shell::{process::CommandChild, ShellExt};

const CONTROL_PLANE_ADDR: &str = "127.0.0.1:8787";
const CONTROL_PLANE_CLIENT_HEADER: &str = "x-stormpetrel-client: web/1";
const CONTROL_TOKEN_HEADER: &str = "x-stormpetrel-token";
const MANAGED_SERVER_WAIT: Duration = Duration::from_secs(12);
const MAIN_WINDOW_LABEL: &str = "main";

fn external_server_wait() -> Duration {
    if cfg!(debug_assertions) {
        Duration::from_secs(5)
    } else {
        Duration::from_millis(300)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LayerAExitPlan {
    PreserveAttachedControlPlane,
    StopOwnedSidecar,
}

fn layer_a_exit_plan(owns_sidecar: bool) -> LayerAExitPlan {
    if owns_sidecar {
        LayerAExitPlan::StopOwnedSidecar
    } else {
        LayerAExitPlan::PreserveAttachedControlPlane
    }
}

fn default_data_root() -> PathBuf {
    if let Ok(app_data) = std::env::var("APPDATA") {
        if !app_data.is_empty() {
            return PathBuf::from(app_data).join("stormpetrel");
        }
    }
    if let Ok(home) = std::env::var("USERPROFILE") {
        if !home.is_empty() {
            return PathBuf::from(home)
                .join(".local")
                .join("share")
                .join("stormpetrel");
        }
    }
    PathBuf::from(".stormpetrel")
}

fn control_plane_token_path() -> PathBuf {
    if let Ok(path) = std::env::var("STORMPETREL_CONTROL_TOKEN_PATH") {
        if !path.is_empty() {
            return PathBuf::from(path);
        }
    }
    default_data_root().join("control-plane-token")
}

fn read_control_plane_token() -> Option<String> {
    if let Ok(token) = std::env::var("STORMPETREL_CONTROL_TOKEN") {
        let token = token.trim().to_string();
        if token.len() >= 32 {
            return Some(token);
        }
    }
    fs::read_to_string(control_plane_token_path())
        .ok()
        .map(|token| token.trim().to_string())
        .filter(|token| token.len() >= 32)
}

#[derive(Default)]
struct ServerSupervisor {
    child: Mutex<Option<CommandChild>>,
}

#[derive(Default)]
struct MainWindowState {
    recreating: AtomicBool,
}

fn control_plane_addr() -> Result<SocketAddr, String> {
    CONTROL_PLANE_ADDR
        .parse()
        .map_err(|error| format!("invalid control-plane address {CONTROL_PLANE_ADDR}: {error}"))
}

fn read_http_response_head(stream: &mut TcpStream) -> Option<String> {
    let mut response = Vec::with_capacity(512);
    let mut buffer = [0_u8; 512];
    while !response.windows(4).any(|window| window == b"\r\n\r\n") {
        if response.len() >= 8192 {
            return None;
        }
        let read_count = stream.read(&mut buffer).ok()?;
        if read_count == 0 {
            break;
        }
        response.extend_from_slice(&buffer[..read_count]);
    }
    if !response.windows(4).any(|window| window == b"\r\n\r\n") {
        return None;
    }
    Some(String::from_utf8_lossy(&response).into_owned())
}

fn post_control_plane_shutdown_once_to_address(address: SocketAddr, token: Option<&str>) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(300)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(10000)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(800)));
    let token_header = token
        .map(|value| format!("{CONTROL_TOKEN_HEADER}: {value}\r\n"))
        .unwrap_or_default();
    let request = format!("POST /api/pilot/shutdown HTTP/1.1\r\nHost: {CONTROL_PLANE_ADDR}\r\n{CONTROL_PLANE_CLIENT_HEADER}\r\n{token_header}Content-Length: 0\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let Some(response) = read_http_response_head(&mut stream) else {
        return false;
    };
    response.starts_with("HTTP/1.1 204") || response.starts_with("HTTP/1.0 204")
}
fn post_control_plane_shutdown_once() -> bool {
    let Ok(address) = control_plane_addr() else {
        return false;
    };
    let token = read_control_plane_token();
    post_control_plane_shutdown_once_to_address(address, token.as_deref())
}

fn post_control_plane_shutdown() -> bool {
    for attempt in 0..3 {
        if post_control_plane_shutdown_once() {
            return true;
        }
        if attempt < 2 {
            std::thread::sleep(Duration::from_millis(150));
        }
    }
    false
}

fn control_plane_reachable_with_token(address: SocketAddr, token: Option<&str>) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(250)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    let token_header = token
        .map(|value| format!("{CONTROL_TOKEN_HEADER}: {value}\r\n"))
        .unwrap_or_default();
    let request = format!(
        "GET /api/desktop/ping HTTP/1.1\r\nHost: {CONTROL_PLANE_ADDR}\r\n{CONTROL_PLANE_CLIENT_HEADER}\r\n{token_header}Connection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }

    let mut response = Vec::with_capacity(1024);
    if stream.read_to_end(&mut response).is_err() {
        return false;
    }
    let response = String::from_utf8_lossy(&response);
    (response.starts_with("HTTP/1.1 200") || response.starts_with("HTTP/1.0 200"))
        && response.contains("\"application\":\"stormpetrel\"")
        && response.contains("\"protocol\":1")
}

fn control_plane_reachable() -> bool {
    let Ok(address) = control_plane_addr() else {
        return false;
    };
    let token = read_control_plane_token();
    control_plane_reachable_with_token(address, token.as_deref())
}

fn wait_for_control_plane(timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if control_plane_reachable() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn spawn_bundled_server(app: &AppHandle) -> Result<CommandChild, String> {
    let mut command = app
        .shell()
        .sidecar("stormpetrel-server")
        .map_err(|error| format!("bundled control-plane server is unavailable: {error}"))?
        .set_process_group(true)
        .kill_on_drop(true);

    command = command.env("STORMPETREL_LAYER_MODE", "managed-sidecar");
    if let Ok(resource_dir) = app.path().resource_dir() {
        command = command.env("STORMPETREL_WEB_ROOT", resource_dir.join("web").as_os_str());
    }
    if let Ok(executable) = std::env::current_exe() {
        if let Some(executable) = executable.to_str() {
            command = command.env("STORMPETREL_DESKTOP_EXECUTABLE", executable);
        }
    }

    let (mut events, child) = command
        .spawn()
        .map_err(|error| format!("failed to spawn bundled control-plane server: {error}"))?;

    tauri::async_runtime::spawn(async move {
        while let Some(event) = events.recv().await {
            use tauri_plugin_shell::process::CommandEvent;
            if let CommandEvent::Error(error) = event {
                eprintln!("stormpetrel control-plane sidecar error: {error}");
            }
        }
    });

    Ok(child)
}

fn ensure_control_plane(app: &AppHandle) -> Result<Option<CommandChild>, String> {
    if wait_for_control_plane(external_server_wait()) {
        return Ok(None);
    }

    let child = spawn_bundled_server(app)?;

    if wait_for_control_plane(MANAGED_SERVER_WAIT) {
        return Ok(Some(child));
    }

    let _ = child.kill();
    Err(format!(
        "control-plane server did not answer on http://{CONTROL_PLANE_ADDR} within {} seconds",
        MANAGED_SERVER_WAIT.as_secs()
    ))
}

fn stop_managed_server(app: &AppHandle) {
    if let Some(supervisor) = app.try_state::<ServerSupervisor>() {
        if let Ok(mut guard) = supervisor.child.lock() {
            if let Some(child) = guard.take() {
                debug_assert_eq!(layer_a_exit_plan(true), LayerAExitPlan::StopOwnedSidecar);
                let _ = post_control_plane_shutdown();
                std::thread::sleep(Duration::from_millis(350));
                let _ = child.kill();
            }
        }
    }
}

fn runtime_settings_path() -> PathBuf {
    default_data_root().join("runtime-settings.json")
}

fn json_boolean_field(source: &str, key: &str) -> Option<bool> {
    let quoted_key = format!("\"{key}\"");
    let key_start = source.find(&quoted_key)? + quoted_key.len();
    let rest = source[key_start..].trim_start();
    let value = rest.strip_prefix(':')?.trim_start();
    if value.starts_with("true") {
        return Some(true);
    }
    if value.starts_with("false") {
        return Some(false);
    }
    None
}

fn configured_windows_autostart_enabled() -> bool {
    fs::read_to_string(runtime_settings_path())
        .ok()
        .and_then(|source| json_boolean_field(&source, "windowsAutostart"))
        .unwrap_or(true)
}

fn reconcile_windows_autostart() {
    if !cfg!(windows) {
        return;
    }
    let enabled = configured_windows_autostart_enabled();
    let Ok(executable) = std::env::current_exe() else {
        return;
    };
    let Some(executable) = executable.to_str() else {
        return;
    };
    let command = if enabled {
        format!("\"{executable}\"")
    } else {
        String::new()
    };
    let result = if enabled {
        std::process::Command::new("reg.exe")
            .args([
                "add",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                "Stormpetrel",
                "/t",
                "REG_SZ",
                "/d",
                &command,
                "/f",
            ])
            .status()
    } else {
        std::process::Command::new("reg.exe")
            .args([
                "delete",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                "Stormpetrel",
                "/f",
            ])
            .status()
    };
    if let Err(error) = result {
        eprintln!(
            "stormpetrel desktop warning: unable to reconcile Windows startup entry: {error}"
        );
    }
}

fn configured_main_window(
    windows: &[tauri::utils::config::WindowConfig],
) -> Option<tauri::utils::config::WindowConfig> {
    windows
        .iter()
        .find(|window| window.label == MAIN_WINDOW_LABEL)
        .cloned()
}

fn recreate_main_window(app: &AppHandle) {
    if app.get_webview_window(MAIN_WINDOW_LABEL).is_some() {
        show_main_window(app);
        return;
    }
    let Some(config) = configured_main_window(&app.config().app.windows) else {
        eprintln!("stormpetrel desktop warning: main window config is missing");
        return;
    };
    let Some(state) = app.try_state::<MainWindowState>() else {
        return;
    };
    if state.recreating.swap(true, Ordering::SeqCst) {
        return;
    }

    let handle = app.clone();
    std::thread::spawn(move || {
        let built = WebviewWindowBuilder::from_config(&handle, &config)
            .and_then(WebviewWindowBuilder::build);
        match built {
            Ok(window) => {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            Err(error) => {
                eprintln!("stormpetrel desktop warning: unable to recreate main window: {error}");
            }
        }
        if let Some(state) = handle.try_state::<MainWindowState>() {
            state.recreating.store(false, Ordering::SeqCst);
        }
    });
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    } else {
        recreate_main_window(app);
    }
}

fn hide_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        if let Err(error) = window.destroy() {
            eprintln!("stormpetrel desktop warning: unable to destroy main window: {error}");
            let _ = window.hide();
        }
    }
}

fn toggle_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        if window.is_visible().unwrap_or(false) {
            drop(window);
            hide_main_window(app);
        } else {
            drop(window);
            show_main_window(app);
        }
    } else {
        recreate_main_window(app);
    }
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let open_item = MenuItem::with_id(app, "open", "打开面板", true, None::<&str>)?;
    let hide_item = MenuItem::with_id(app, "hide", "隐藏到托盘", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出 Stormpetrel", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open_item, &hide_item, &separator, &quit_item])?;

    let mut builder = TrayIconBuilder::with_id("main")
        .menu(&menu)
        .tooltip("Stormpetrel 暴风海燕")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main_window(app),
            "hide" => hide_main_window(app),
            "quit" => {
                stop_managed_server(app);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_shell::init())
        .manage(ServerSupervisor::default())
        .manage(MainWindowState::default())
        .setup(|app| {
            reconcile_windows_autostart();
            match ensure_control_plane(app.handle()) {
                Ok(Some(child)) => {
                    if let Some(supervisor) = app.try_state::<ServerSupervisor>() {
                        if let Ok(mut guard) = supervisor.child.lock() {
                            *guard = Some(child);
                        }
                    }
                }
                Ok(None) => {}
                Err(error) => {
                    eprintln!("stormpetrel desktop startup warning: {error}");
                }
            }
            setup_tray(app.handle())?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != MAIN_WINDOW_LABEL {
                return;
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if let Err(error) = window.destroy() {
                    eprintln!(
                        "stormpetrel desktop warning: unable to destroy main window: {error}"
                    );
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building the Stormpetrel desktop application");

    app.run(|app, event| match event {
        RunEvent::ExitRequested { code, api, .. } => {
            if code.is_none() {
                api.prevent_exit();
            } else {
                stop_managed_server(app);
            }
        }
        RunEvent::Exit => {
            reconcile_windows_autostart();
            stop_managed_server(app);
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use std::{
        io::{BufRead, BufReader},
        net::TcpListener,
        sync::mpsc,
        thread,
    };

    use super::*;

    fn spawn_http_once(response: &'static str) -> (SocketAddr, mpsc::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("test listener should bind");
        let address = listener.local_addr().expect("listener address");
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let (stream, _) = listener.accept().expect("test connection should arrive");
            let mut reader = BufReader::new(stream);
            let mut request = String::new();
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    break;
                }
                if line == "\r\n" {
                    break;
                }
                request.push_str(&line);
            }
            let _ = tx.send(request);
            let mut stream = reader.into_inner();
            stream
                .write_all(response.as_bytes())
                .expect("test response should be written");
        });
        (address, rx)
    }

    #[test]
    fn main_window_can_be_recreated_from_embedded_config() {
        let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        let config = configured_main_window(&context.config().app.windows)
            .expect("main window config should exist");
        assert_eq!(config.label, MAIN_WINDOW_LABEL);
        assert_eq!(config.title, "Stormpetrel 暴风海燕");
        assert!(config.visible);
    }

    #[test]
    fn startup_setting_defaults_on_and_honors_an_explicit_disabled_value() {
        assert_eq!(
            json_boolean_field(r#"{"windowsAutostart":true}"#, "windowsAutostart"),
            Some(true)
        );
        assert_eq!(
            json_boolean_field("{\n  \"windowsAutostart\": false\n}", "windowsAutostart"),
            Some(false)
        );
        assert_eq!(json_boolean_field("{}", "windowsAutostart"), None);
    }

    #[test]
    fn shutdown_response_completes_without_waiting_for_connection_close() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("test listener should bind");
        let address = listener
            .local_addr()
            .expect("test listener should have an address");
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().expect("test client should connect");
            let mut request = [0_u8; 512];
            let _ = socket.read(&mut request);
            socket
                .write_all(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n")
                .expect("test response should be written");
            socket.flush().expect("test response should flush");
            thread::sleep(Duration::from_millis(750));
        });

        let started = Instant::now();
        assert!(post_control_plane_shutdown_once_to_address(address, None));
        assert!(started.elapsed() < Duration::from_secs(5));
        server.join().expect("test server should finish");
    }

    #[test]
    fn layer_a_exit_plan_preserves_attached_service_and_stops_owned_sidecar() {
        assert_eq!(
            layer_a_exit_plan(false),
            LayerAExitPlan::PreserveAttachedControlPlane
        );
        assert_eq!(layer_a_exit_plan(true), LayerAExitPlan::StopOwnedSidecar);
    }

    #[test]
    fn control_plane_ping_sends_token_and_accepts_only_valid_stormpetrel_response() {
        let response = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"application\":\"stormpetrel\",\"protocol\":1}";
        let (address, requests) = spawn_http_once(response);
        assert!(control_plane_reachable_with_token(
            address,
            Some("0123456789abcdef0123456789abcdef")
        ));
        let request = requests
            .recv_timeout(Duration::from_secs(2))
            .expect("request should be recorded");
        assert!(request.starts_with("GET /api/desktop/ping HTTP/1.1"));
        assert!(request.contains("x-stormpetrel-token: 0123456789abcdef0123456789abcdef"));

        let forbidden = "HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n";
        let (address, _) = spawn_http_once(forbidden);
        assert!(!control_plane_reachable_with_token(
            address,
            Some("wrong-token")
        ));
    }

    #[test]
    fn owned_sidecar_shutdown_is_a_distinct_explicit_post() {
        let response = "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n";
        let (address, requests) = spawn_http_once(response);
        assert!(post_control_plane_shutdown_once_to_address(
            address,
            Some("0123456789abcdef0123456789abcdef")
        ));
        let request = requests
            .recv_timeout(Duration::from_secs(2))
            .expect("shutdown request should be recorded");
        assert!(request.starts_with("POST /api/pilot/shutdown HTTP/1.1"));
        assert!(request.contains("x-stormpetrel-token: 0123456789abcdef0123456789abcdef"));
    }
}
