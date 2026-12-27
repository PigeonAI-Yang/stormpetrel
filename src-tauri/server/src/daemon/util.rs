use chrono::{SecondsFormat, Utc};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn write_text_file_atomic(path: &Path, content: &str) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let temporary = path.with_file_name(format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("stormpetrel"),
        Uuid::new_v4()
    ));
    fs::write(&temporary, content)?;
    match fs::rename(&temporary, path) {
        Ok(()) => Ok(()),
        Err(error) => {
            let _ = fs::remove_file(&temporary);
            Err(error)
        }
    }
}

pub fn path_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

pub fn default_data_root() -> PathBuf {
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

pub fn default_pilot_store_path() -> PathBuf {
    if let Ok(path) = std::env::var("STORMPETREL_DATA_PATH") {
        if !path.is_empty() {
            return PathBuf::from(path);
        }
    }
    default_data_root().join("pilot-model.json")
}

pub fn default_runtime_settings_path(pilot_store_path: &Path) -> PathBuf {
    if let Ok(path) = std::env::var("STORMPETREL_RUNTIME_SETTINGS_PATH") {
        if !path.is_empty() {
            return PathBuf::from(path);
        }
    }
    pilot_store_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("runtime-settings.json")
}

pub fn default_managed_runtime_dir() -> PathBuf {
    if let Ok(path) = std::env::var("STORMPETREL_RUNTIME_DIR") {
        if !path.is_empty() {
            return PathBuf::from(path);
        }
    }
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        if !local_app_data.is_empty() {
            return PathBuf::from(local_app_data)
                .join("Stormpetrel")
                .join("runtime");
        }
    }
    default_data_root().join("runtime")
}

pub fn default_managed_core_path() -> PathBuf {
    for name in ["STORMPETREL_MIHOMO_CORE_PATH", "MIHOMO_CORE_PATH"] {
        if let Ok(path) = std::env::var(name) {
            if !path.is_empty() {
                return PathBuf::from(path);
            }
        }
    }
    let executable = if cfg!(windows) {
        "mihomo.exe"
    } else {
        "mihomo"
    };
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        if !local_app_data.is_empty() {
            return PathBuf::from(local_app_data)
                .join("Stormpetrel")
                .join("core")
                .join(executable);
        }
    }
    PathBuf::from(executable)
}

pub fn explicit_paths_required() -> bool {
    std::env::var("BUN_ENV").is_ok_and(|value| value == "test")
        || std::env::var("NODE_ENV").is_ok_and(|value| value == "test")
        || std::env::var("STORMPETREL_REQUIRE_EXPLICIT_PATHS").is_ok_and(|value| value == "1")
}

pub fn default_pilot_config_path() -> Result<PathBuf, String> {
    if let Ok(path) = std::env::var("STORMPETREL_PILOT_CONFIG") {
        if !path.is_empty() {
            return Ok(PathBuf::from(path));
        }
    }
    if let Ok(path) = std::env::var("MIHOMO_CONFIG_PATH") {
        if !path.is_empty() {
            return Ok(PathBuf::from(path));
        }
    }
    if explicit_paths_required() {
        return Err("test/smoke mode requires an explicit pilot config path; refusing to use the real default mihomo config path".to_string());
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map_err(|_| "unable to resolve the user home directory".to_string())?;
    Ok(PathBuf::from(home)
        .join(".config")
        .join("mihomo")
        .join("config.yaml"))
}
