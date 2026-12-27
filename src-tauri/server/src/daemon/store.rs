use crate::daemon::model::{PilotRuntimeSettings, PilotStore};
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
