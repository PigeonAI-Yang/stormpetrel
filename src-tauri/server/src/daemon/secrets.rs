use crate::daemon::util::write_text_file_atomic;
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::{STANDARD as BASE64_STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fs;
use std::path::{Path, PathBuf};

pub const ENCRYPTED_SECRET_PREFIX: &str = "stormpetrel-enc:v1";

const SENSITIVE_NODE_KEYS: &[&str] = &["password", "uuid", "psk", "token", "private-key", "secret"];

#[derive(Debug, Serialize, Deserialize)]
struct ProtectedKeyFile {
    version: u32,
    protection: String,
    key: String,
}

#[cfg(windows)]
fn protect_key_dpapi(key: &[u8]) -> Result<String, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_LOCAL_MACHINE, CRYPT_INTEGER_BLOB,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: key.len() as u32,
        pbData: key.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    let ok = unsafe {
        CryptProtectData(
            &input,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null(),
            CRYPTPROTECT_LOCAL_MACHINE,
            &mut output,
        )
    };
    if ok == 0 {
        return Err("Windows DPAPI CryptProtectData failed".to_string());
    }
    let bytes =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    unsafe {
        let _ = LocalFree(output.pbData.cast());
    }
    Ok(BASE64_STANDARD.encode(bytes))
}

#[cfg(windows)]
fn unprotect_key_dpapi(protected_base64: &str) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptUnprotectData, CRYPT_INTEGER_BLOB};

    let protected = BASE64_STANDARD
        .decode(protected_base64)
        .map_err(|error| format!("Windows DPAPI key is not valid base64: {error}"))?;
    let input = CRYPT_INTEGER_BLOB {
        cbData: protected.len() as u32,
        pbData: protected.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null(),
            0,
            &mut output,
        )
    };
    if ok == 0 {
        return Err("Windows DPAPI CryptUnprotectData failed".to_string());
    }
    let bytes =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    unsafe {
        let _ = LocalFree(output.pbData.cast());
    }
    Ok(bytes)
}

#[cfg(not(windows))]
fn protect_key_dpapi(_key: &[u8]) -> Result<String, String> {
    Err("Windows DPAPI is unavailable on this platform".to_string())
}

#[cfg(not(windows))]
fn unprotect_key_dpapi(_protected_base64: &str) -> Result<Vec<u8>, String> {
    Err("Windows DPAPI is unavailable on this platform".to_string())
}

fn parse_key_file(source: &str) -> Option<ProtectedKeyFile> {
    let payload = serde_json::from_str::<ProtectedKeyFile>(source).ok()?;
    if payload.version != 1
        || !matches!(
            payload.protection.as_str(),
            "dpapi" | "dpapi-local-machine" | "local-file"
        )
    {
        return None;
    }
    Some(payload)
}

fn load_or_create_master_key(key_file_path: &Path) -> Result<Vec<u8>, String> {
    match fs::read_to_string(key_file_path) {
        Ok(source) => {
            let existing = parse_key_file(&source).ok_or_else(|| {
                "Stormpetrel secret key is malformed; refusing to overwrite it".to_string()
            })?;
            let key = if matches!(existing.protection.as_str(), "dpapi" | "dpapi-local-machine") {
                unprotect_key_dpapi(&existing.key)?
            } else {
                BASE64_STANDARD.decode(existing.key).map_err(|error| {
                    format!("Stormpetrel secret key is not valid base64: {error}")
                })?
            };
            if key.len() != 32 {
                return Err(
                    "Stormpetrel secret key has an invalid length; refusing to overwrite it"
                        .to_string(),
                );
            }
            if existing.protection == "dpapi" && cfg!(windows) {
                let migrated_key = ProtectedKeyFile {
                    version: 1,
                    protection: "dpapi-local-machine".to_string(),
                    key: protect_key_dpapi(&key)?,
                };
                let serialized = serde_json::to_string_pretty(&migrated_key)
                    .map_err(|serialize_error| serialize_error.to_string())?;
                write_text_file_atomic(key_file_path, &format!("{serialized}\n")).map_err(
                    |write_error| {
                        format!("unable to migrate the Stormpetrel secret key: {write_error}")
                    },
                )?;
            }
            Ok(key)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let mut key = vec![0_u8; 32];
            rand::rng().fill_bytes(&mut key);
            let protection = if cfg!(windows) {
                "dpapi-local-machine"
            } else {
                "local-file"
            };
            let stored_key = if protection == "dpapi-local-machine" {
                protect_key_dpapi(&key)?
            } else {
                BASE64_STANDARD.encode(&key)
            };
            let key_file = ProtectedKeyFile {
                version: 1,
                protection: protection.to_string(),
                key: stored_key,
            };
            let serialized = serde_json::to_string_pretty(&key_file)
                .map_err(|serialize_error| serialize_error.to_string())?;
            write_text_file_atomic(key_file_path, &format!("{serialized}\n")).map_err(
                |write_error| format!("unable to write the Stormpetrel secret key: {write_error}"),
            )?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(key_file_path, fs::Permissions::from_mode(0o600));
            }
            Ok(key)
        }
        Err(error) => Err(format!(
            "unable to read the Stormpetrel secret key: {error}"
        )),
    }
}

#[derive(Clone)]
pub struct AesGcmSecretCipher {
    key: [u8; 32],
}

impl AesGcmSecretCipher {
    pub fn new(key: &[u8]) -> Result<Self, String> {
        if key.len() != 32 {
            return Err("Stormpetrel secret encryption requires a 32-byte key".to_string());
        }
        let mut owned = [0_u8; 32];
        owned.copy_from_slice(key);
        Ok(Self { key: owned })
    }

    pub fn for_store(store_path: &Path) -> Result<Self, String> {
        let key = load_or_create_master_key(&secret_key_path_for_store(store_path))?;
        Self::new(&key)
    }

    fn cipher(&self) -> Result<Aes256Gcm, String> {
        Aes256Gcm::new_from_slice(&self.key).map_err(|error| error.to_string())
    }

    pub fn encrypt_json(&self, value: &Value) -> Result<String, String> {
        let plaintext = serde_json::to_vec(value).map_err(|error| error.to_string())?;
        let mut iv = [0_u8; 12];
        rand::rng().fill_bytes(&mut iv);
        let encrypted = self
            .cipher()?
            .encrypt(Nonce::from_slice(&iv), plaintext.as_slice())
            .map_err(|error| error.to_string())?;
        if encrypted.len() < 16 {
            return Err("AES-GCM produced a malformed ciphertext".to_string());
        }
        let split = encrypted.len() - 16;
        let ciphertext = &encrypted[..split];
        let tag = &encrypted[split..];
        Ok([
            ENCRYPTED_SECRET_PREFIX.to_string(),
            URL_SAFE_NO_PAD.encode(iv),
            URL_SAFE_NO_PAD.encode(tag),
            URL_SAFE_NO_PAD.encode(ciphertext),
        ]
        .join("."))
    }

    pub fn decrypt_json(&self, value: &str) -> Result<Value, String> {
        let parts = value.split('.').collect::<Vec<_>>();
        if parts.len() != 4 || parts[0] != ENCRYPTED_SECRET_PREFIX {
            return Err("encrypted secret payload is malformed".to_string());
        }
        let iv = URL_SAFE_NO_PAD
            .decode(parts[1])
            .map_err(|error| format!("unable to decrypt a stored node credential: {error}"))?;
        let tag = URL_SAFE_NO_PAD
            .decode(parts[2])
            .map_err(|error| format!("unable to decrypt a stored node credential: {error}"))?;
        let ciphertext = URL_SAFE_NO_PAD
            .decode(parts[3])
            .map_err(|error| format!("unable to decrypt a stored node credential: {error}"))?;
        if iv.len() != 12 || tag.len() != 16 {
            return Err(
                "unable to decrypt a stored node credential: malformed AES-GCM payload".to_string(),
            );
        }
        let mut combined = ciphertext;
        combined.extend_from_slice(&tag);
        let plaintext = self
            .cipher()?
            .decrypt(Nonce::from_slice(&iv), combined.as_slice())
            .map_err(|error| format!("unable to decrypt a stored node credential: {error}"))?;
        serde_json::from_slice(&plaintext)
            .map_err(|error| format!("unable to decrypt a stored node credential: {error}"))
    }
}

pub fn is_encrypted_secret(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|text| text.starts_with(&format!("{ENCRYPTED_SECRET_PREFIX}.")))
}

fn transform_secrets(
    value: &Value,
    cipher: &AesGcmSecretCipher,
    encrypt: bool,
    key_name: Option<&str>,
) -> Result<Value, String> {
    match value {
        Value::Array(items) => Ok(Value::Array(
            items
                .iter()
                .map(|item| transform_secrets(item, cipher, encrypt, None))
                .collect::<Result<Vec<_>, _>>()?,
        )),
        Value::Object(object) => {
            let mut output = Map::new();
            for (key, item) in object {
                output.insert(
                    key.clone(),
                    transform_secrets(item, cipher, encrypt, Some(key))?,
                );
            }
            Ok(Value::Object(output))
        }
        scalar => {
            let sensitive = key_name
                .map(|key| SENSITIVE_NODE_KEYS.contains(&key.to_ascii_lowercase().as_str()))
                .unwrap_or(false);
            if !sensitive {
                return Ok(scalar.clone());
            }
            if encrypt {
                if is_encrypted_secret(scalar) {
                    Ok(scalar.clone())
                } else {
                    cipher.encrypt_json(scalar).map(Value::String)
                }
            } else if is_encrypted_secret(scalar) {
                cipher.decrypt_json(scalar.as_str().unwrap_or_default())
            } else {
                Ok(scalar.clone())
            }
        }
    }
}

pub fn encrypt_pilot_config_secrets(
    config: &crate::daemon::model::PilotConfig,
    cipher: &AesGcmSecretCipher,
) -> Result<crate::daemon::model::PilotConfig, String> {
    let value = serde_json::to_value(config).map_err(|error| error.to_string())?;
    let transformed = transform_secrets(&value, cipher, true, None)?;
    serde_json::from_value(transformed).map_err(|error| error.to_string())
}

pub fn decrypt_pilot_config_secrets(
    config: &crate::daemon::model::PilotConfig,
    cipher: &AesGcmSecretCipher,
) -> Result<crate::daemon::model::PilotConfig, String> {
    let value = serde_json::to_value(config).map_err(|error| error.to_string())?;
    let transformed = transform_secrets(&value, cipher, false, None)?;
    serde_json::from_value(transformed).map_err(|error| error.to_string())
}

pub fn secret_key_path_for_store(store_path: &Path) -> PathBuf {
    store_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("stormpetrel-secrets.key.json")
}
