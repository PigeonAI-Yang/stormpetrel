use flate2::read::GzDecoder;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use uuid::Uuid;

pub const MIHOMO_CORE_VERSION: &str = "1.19.36";

struct CoreAsset {
    archive_kind: &'static str,
    archive_file_name: &'static str,
    extracted_file_name: Option<&'static str>,
    sha256: &'static str,
    url: String,
}

fn asset(
    file_name: &'static str,
    sha256: &'static str,
    archive_kind: &'static str,
    extracted: Option<&'static str>,
) -> CoreAsset {
    CoreAsset {
        archive_kind,
        archive_file_name: file_name,
        extracted_file_name: extracted,
        sha256,
        url: format!(
            "https://github.com/MetaCubeX/mihomo/releases/download/v{MIHOMO_CORE_VERSION}/{file_name}"
        ),
    }
}

fn asset_for_platform() -> Result<CoreAsset, String> {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        return Ok(asset(
            "mihomo-windows-amd64-compatible-v1.19.36.zip",
            "db4f54de11ebc2e8dcfeb1fe5bee722a4cdcafe66c5f79fc652a55ad98911609",
            "zip",
            Some("mihomo-windows-amd64-compatible.exe"),
        ));
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        return Ok(asset(
            "mihomo-linux-amd64-compatible-v1.19.36.gz",
            "fd5dffb1d8b3a9428fc63b42dc31c7620165cb46a76e0fe313eb1d41ef4d0f69",
            "gzip",
            None,
        ));
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        return Ok(asset(
            "mihomo-darwin-amd64-compatible-v1.19.36.gz",
            "36cd7990fe964a73fc17d0cfa7faf95e29e2d4cdfbd7c810bdb395f3e34c3f63",
            "gzip",
            None,
        ));
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        return Ok(asset(
            "mihomo-darwin-arm64-v1.19.36.gz",
            "49ef7ee8877093f645c1c3b233af7846411591fca2c02c95e9626ae558536acb",
            "gzip",
            None,
        ));
    }
    #[allow(unreachable_code)]
    Err(format!(
        "no pinned mihomo core asset is configured for {}/{}",
        std::env::consts::OS,
        std::env::consts::ARCH
    ))
}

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

fn executable_works(executable_path: &Path) -> bool {
    hidden_command(&executable_path.to_string_lossy())
        .arg("-v")
        .output()
        .is_ok_and(|output| output.status.success())
}

fn sha256_hex(content: &[u8]) -> String {
    let digest = Sha256::digest(content);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn extract_zip_archive(archive_path: &Path, destination: &Path) -> Result<(), String> {
    let tar = if cfg!(windows) {
        r"C:\Windows\System32\tar.exe"
    } else {
        "tar"
    };
    let output = hidden_command(tar)
        .arg("-xf")
        .arg(archive_path)
        .arg("-C")
        .arg(destination)
        .output()
        .map_err(|error| format!("unable to start zip extraction: {error}"))?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(format!(
            "zip extraction failed: {}",
            if detail.is_empty() {
                format!("exit {}", output.status.code().unwrap_or(-1))
            } else {
                detail
            }
        ));
    }
    Ok(())
}

fn install_executable(content: &[u8], executable_path: &Path) -> Result<(), String> {
    let parent = executable_path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let temporary_path: PathBuf = executable_path.with_file_name(format!(
        ".{}.{}.tmp",
        executable_path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("mihomo"),
        Uuid::new_v4()
    ));
    fs::write(&temporary_path, content).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&temporary_path, fs::Permissions::from_mode(0o755));
    }
    if executable_path.exists() {
        fs::remove_file(executable_path).map_err(|error| error.to_string())?;
    }
    fs::rename(&temporary_path, executable_path).map_err(|error| error.to_string())
}

pub async fn ensure_mihomo_core_executable(executable_path: &Path) -> Result<PathBuf, String> {
    if executable_path.exists() {
        if executable_works(executable_path) {
            return Ok(executable_path.to_path_buf());
        }
        fs::remove_file(executable_path).map_err(|error| error.to_string())?;
    }

    let asset = asset_for_platform()?;
    let response = reqwest::get(&asset.url)
        .await
        .map_err(|error| format!("unable to download mihomo core: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "unable to download mihomo core: HTTP {} from {}",
            response.status().as_u16(),
            asset.url
        ));
    }
    let archive = response
        .bytes()
        .await
        .map_err(|error| format!("unable to download mihomo core: {error}"))?
        .to_vec();
    let digest = sha256_hex(&archive);
    if digest != asset.sha256 {
        return Err(format!(
            "mihomo core SHA-256 mismatch: expected {}, got {digest}",
            asset.sha256
        ));
    }

    let executable_content = if asset.archive_kind == "gzip" {
        let mut decoder = GzDecoder::new(archive.as_slice());
        let mut output = Vec::new();
        decoder
            .read_to_end(&mut output)
            .map_err(|error| format!("unable to decompress mihomo core: {error}"))?;
        output
    } else {
        let Some(extracted_file_name) = asset.extracted_file_name else {
            return Err(
                "zip mihomo core asset must declare its extracted executable name".to_string(),
            );
        };
        let temporary_directory =
            std::env::temp_dir().join(format!("stormpetrel-mihomo-core-{}", Uuid::new_v4()));
        fs::create_dir_all(&temporary_directory).map_err(|error| error.to_string())?;
        let result = (|| {
            let archive_path = temporary_directory.join(asset.archive_file_name);
            fs::write(&archive_path, &archive).map_err(|error| error.to_string())?;
            extract_zip_archive(&archive_path, &temporary_directory)?;
            fs::read(temporary_directory.join(extracted_file_name))
                .map_err(|error| error.to_string())
        })();
        let _ = fs::remove_dir_all(&temporary_directory);
        result?
    };

    install_executable(&executable_content, executable_path)?;
    if !executable_works(executable_path) {
        return Err(format!(
            "downloaded mihomo core did not execute successfully: {}",
            executable_path.to_string_lossy()
        ));
    }
    Ok(executable_path.to_path_buf())
}
