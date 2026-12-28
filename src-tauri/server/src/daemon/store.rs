use crate::daemon::model::{PilotRuntimeSettings, PilotStore, SimpleConnectionState};
use crate::daemon::secrets::{
    decrypt_pilot_config_secrets, encrypt_pilot_config_secrets, AesGcmSecretCipher,
};
use crate::daemon::util::write_text_file_atomic;
use std::fs;
use std::path::Path;

pub fn load_pilot_store(file_path: &Path) -> Result<Option<PilotStore>, String> {
    let source = match fs::read_to_string(file_path) {
        Ok(source) => source,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("stored pilot model is unreadable".to_string()),
    };
    let encrypted_store = serde_json::from_str::<PilotStore>(&source)
        .map_err(|_| "stored pilot model does not match the pilot schema".to_string())?;
    let cipher = AesGcmSecretCipher::for_store(file_path)?;
    let mut store = encrypted_store;
    store.config = decrypt_pilot_config_secrets(&store.config, &cipher)?;
    Ok(Some(store))
}

pub fn save_pilot_store(file_path: &Path, store: &PilotStore) -> Result<PilotStore, String> {
    let cipher = AesGcmSecretCipher::for_store(file_path)?;
    let mut persisted = store.clone();
    persisted.config = encrypt_pilot_config_secrets(&store.config, &cipher)?;
    let serialized = serde_json::to_string_pretty(&persisted).map_err(|error| error.to_string())?;
    write_text_file_atomic(file_path, &format!("{serialized}\n"))
        .map_err(|error| error.to_string())?;
    Ok(store.clone())
}

pub fn load_runtime_settings(file_path: &Path) -> Result<PilotRuntimeSettings, String> {
    let source = match fs::read_to_string(file_path) {
        Ok(source) => source,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(PilotRuntimeSettings::default());
        }
        Err(_) => return Err("runtime settings are unreadable".to_string()),
    };
    serde_json::from_str(&source)
        .map_err(|_| "runtime settings do not match the runtime schema".to_string())
}

pub fn save_runtime_settings(
    file_path: &Path,
    settings: PilotRuntimeSettings,
) -> Result<PilotRuntimeSettings, String> {
    let serialized = serde_json::to_string_pretty(&settings).map_err(|error| error.to_string())?;
    write_text_file_atomic(file_path, &format!("{serialized}\n"))
        .map_err(|error| error.to_string())?;
    Ok(settings)
}

pub fn default_connection_state_path(pilot_store_path: &Path) -> std::path::PathBuf {
    if let Ok(path) = std::env::var("STORMPETREL_CONNECTION_STATE_PATH") {
        if !path.is_empty() {
            return std::path::PathBuf::from(path);
        }
    }
    pilot_store_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("connection-state.json")
}

pub fn load_connection_state(file_path: &Path) -> Result<Option<SimpleConnectionState>, String> {
    let source = match fs::read_to_string(file_path) {
        Ok(source) => source,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("connection state is unreadable".to_string()),
    };
    let state = serde_json::from_str::<SimpleConnectionState>(&source)
        .map_err(|_| "connection state does not match the connection schema".to_string())?;
    if state.version != 1 || !matches!(state.state.as_str(), "connected" | "disconnected") {
        return Err("connection state does not match the connection schema".to_string());
    }
    Ok(Some(state))
}

pub fn save_connection_state(
    file_path: &Path,
    state: &str,
    selected_node_id: Option<String>,
) -> Result<SimpleConnectionState, String> {
    let persisted = SimpleConnectionState {
        version: 1,
        state: state.to_string(),
        selected_node_id,
        updated_at: crate::daemon::util::now_iso(),
    };
    let serialized = serde_json::to_string_pretty(&persisted).map_err(|error| error.to_string())?;
    write_text_file_atomic(file_path, &format!("{serialized}\n"))
        .map_err(|error| error.to_string())?;
    Ok(persisted)
}
