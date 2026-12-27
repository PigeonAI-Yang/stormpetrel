use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use stormpetrel_server::daemon::runtime::PilotRuntimeService;
use stormpetrel_server::daemon::server::{create_router, AppState};
use stormpetrel_server::daemon::util::default_pilot_store_path;

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("stormpetrel-server failed: {error}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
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
    let state = AppState::new(
        pilot_store_path,
        pilot_config_path,
        runtime_service.clone(),
        web_root,
    );

    if let Err(error) = runtime_service.restore_managed_mode().await {
        eprintln!("managed kernel startup failed: {error}");
    }

    let app = create_router(state);
    let address = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    let listener = tokio::net::TcpListener::bind(address)
        .await
        .map_err(|error| format!("unable to bind http://{address}: {error}"))?;
    println!("stormpetrel listening at http://{address}");

    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            let _ = tokio::signal::ctrl_c().await;
            println!("stormpetrel shutting down after SIGINT");
            if let Err(error) = runtime_service.shutdown().await {
                eprintln!("managed runtime cleanup failed: {error}");
            }
        })
        .await
        .map_err(|error| format!("stormpetrel server failed: {error}"))?;
    Ok(())
}
