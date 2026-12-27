use crate::daemon::util::write_text_file_atomic;
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub const CONTROL_TOKEN_HEADER_NAME: &str = "x-stormpetrel-token";
const TOKEN_FILE_NAME: &str = "control-plane-token";

pub fn default_control_plane_token_path(pilot_store_path: &Path) -> PathBuf {
    if let Ok(path) = std::env::var("STORMPETREL_CONTROL_TOKEN_PATH") {
        if !path.is_empty() {
            return PathBuf::from(path);
        }
    }
    pilot_store_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(TOKEN_FILE_NAME)
}

fn generate_control_token() -> String {
    format!(
        "{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    )
}

pub fn control_token_from_env() -> Option<String> {
    std::env::var("STORMPETREL_CONTROL_TOKEN")
        .ok()
        .map(|token| token.trim().to_string())
        .filter(|token| token.len() >= 32)
}

pub fn load_or_create_control_token(path: &Path) -> Result<String, String> {
    if let Some(token) = control_token_from_env() {
        return Ok(token);
    }
    if let Ok(source) = fs::read_to_string(path) {
        let token = source.trim();
        if token.len() >= 32 && token.chars().all(|ch| ch.is_ascii_alphanumeric()) {
            return Ok(token.to_string());
        }
    }
    let token = generate_control_token();
    write_text_file_atomic(path, &format!("{token}\n"))
        .map_err(|error| format!("unable to persist the loopback control-plane token: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(token)
}

pub fn token_matches(expected: &str, presented: Option<&str>) -> bool {
    presented.is_some_and(|token| token.len() == expected.len() && token == expected)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_roundtrip_uses_existing_token_without_rotating_it() {
        let directory = std::env::temp_dir().join(format!(
            "stormpetrel-control-token-test-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&directory).expect("temp directory should be created");
        let path = directory.join("control-plane-token");
        let first = load_or_create_control_token(&path).expect("token should be created");
        let second = load_or_create_control_token(&path).expect("token should be reloaded");
        assert_eq!(first, second);
        assert!(first.len() >= 32);
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn token_match_requires_exact_token() {
        assert!(token_matches("abc", Some("abc")));
        assert!(!token_matches("abc", Some("abd")));
        assert!(!token_matches("abc", None));
    }
}
