use crate::daemon::model::{ApplyResponse, PilotDiagnostic, RollbackExecution, ValidateResponse};
use crate::daemon::util::{default_managed_core_path, write_text_file_atomic};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::process::Command;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct CoreTestExecution {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub error: Option<String>,
}

fn diagnostic(stage: &str, message: impl Into<String>) -> PilotDiagnostic {
    PilotDiagnostic {
        stage: stage.to_string(),
        message: message.into(),
    }
}

fn validation_from_execution(execution: CoreTestExecution) -> ValidateResponse {
    let valid = execution.error.is_none() && execution.exit_code == Some(0);
    let mut diagnostics = Vec::new();
    if !valid {
        let detail = [
            execution.error.clone().unwrap_or_default(),
            execution.stderr.trim().to_string(),
            execution.stdout.trim().to_string(),
        ]
        .into_iter()
        .find(|part| !part.is_empty())
        .unwrap_or_else(|| {
            format!(
                "mihomo config test failed with exit code {}",
                execution
                    .exit_code
                    .map_or("unknown".to_string(), |code| code.to_string())
            )
        });
        diagnostics.push(diagnostic("validate", detail));
    }
    ValidateResponse {
        valid,
        exit_code: execution.exit_code,
        stdout: execution.stdout,
        stderr: execution.stderr,
        diagnostics,
    }
}

fn validation_failure(message: impl Into<String>) -> ValidateResponse {
    ValidateResponse {
        valid: false,
        exit_code: None,
        stdout: String::new(),
        stderr: String::new(),
        diagnostics: vec![diagnostic("validate", message)],
    }
}

pub fn resolve_test_core_path() -> PathBuf {
    for name in ["STORMPETREL_MIHOMO_CORE_PATH", "MIHOMO_CORE_PATH"] {
        if let Ok(path) = std::env::var(name) {
            if !path.is_empty() {
                return PathBuf::from(path);
            }
        }
    }
    let managed = default_managed_core_path();
    if managed.exists() {
        managed
    } else {
        PathBuf::from(if cfg!(windows) {
            "mihomo.exe"
        } else {
            "mihomo"
        })
    }
}

pub async fn run_mihomo_core_test(config_path: &Path, timeout_ms: u64) -> CoreTestExecution {
    run_mihomo_core_test_with_directory(config_path, None, timeout_ms).await
}

pub async fn run_mihomo_core_test_with_directory(
    config_path: &Path,
    working_directory: Option<&Path>,
    timeout_ms: u64,
) -> CoreTestExecution {
    let core_path = resolve_test_core_path();
    let mut command = Command::new(core_path);
    command.arg("-t");
    if let Some(directory) = working_directory {
        command.arg("-d").arg(directory);
        command.current_dir(directory);
    }
    command
        .arg("-f")
        .arg(config_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return CoreTestExecution {
                exit_code: None,
                stdout: String::new(),
                stderr: String::new(),
                error: Some(format!("unable to start mihomo core test: {error}")),
            };
        }
    };
    match tokio::time::timeout(
        std::time::Duration::from_millis(timeout_ms),
        child.wait_with_output(),
    )
    .await
    {
        Ok(Ok(output)) => CoreTestExecution {
            exit_code: output.status.code(),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
            error: None,
        },
        Ok(Err(error)) => CoreTestExecution {
            exit_code: None,
            stdout: String::new(),
            stderr: String::new(),
            error: Some(format!("unable to start mihomo core test: {error}")),
        },
        Err(_) => CoreTestExecution {
            exit_code: None,
            stdout: String::new(),
            stderr: String::new(),
            error: Some(format!("mihomo config test timed out after {timeout_ms}ms")),
        },
    }
}

async fn with_temporary_config<T>(
    yaml: &str,
    directory: &Path,
    callback: impl AsyncFn(&Path) -> T,
) -> Result<T, String> {
    fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let config_path = directory.join(format!(
        ".stormpetrel-validate-{}-{}.yaml",
        std::process::id(),
        Uuid::new_v4()
    ));
    fs::write(&config_path, yaml).map_err(|error| error.to_string())?;
    let result = callback(&config_path).await;
    let _ = fs::remove_file(&config_path);
    Ok(result)
}

pub async fn validate_config_yaml(yaml: &str, temp_directory: Option<&Path>) -> ValidateResponse {
    let directory = temp_directory
        .map(Path::to_path_buf)
        .unwrap_or_else(std::env::temp_dir);
    match with_temporary_config(yaml, &directory, async |config_path| {
        validation_from_execution(run_mihomo_core_test(config_path, 10000).await)
    })
    .await
    {
        Ok(validation) => validation,
        Err(error) => validation_failure(format!(
            "unable to create temporary config for validation: {error}"
        )),
    }
}

struct ApplyResponseParts {
    applied: bool,
    valid: bool,
    reloaded: bool,
    rolled_back: bool,
    backup_path: Option<PathBuf>,
    validation: ValidateResponse,
    diagnostics: Vec<PilotDiagnostic>,
}

fn apply_response(target_path: &Path, parts: ApplyResponseParts) -> ApplyResponse {
    ApplyResponse {
        applied: parts.applied,
        valid: parts.valid,
        reloaded: parts.reloaded,
        rolled_back: parts.rolled_back,
        target_path: target_path.to_string_lossy().into_owned(),
        backup_path: parts
            .backup_path
            .map(|path| path.to_string_lossy().into_owned()),
        validation: parts.validation,
        diagnostics: parts.diagnostics,
    }
}

fn path_exists(path: &Path) -> bool {
    path.exists()
}

pub async fn apply_config_yaml(
    yaml: &str,
    target_path_input: &Path,
    reloader: impl AsyncFn(&Path) -> Result<(), String>,
) -> ApplyResponse {
    let target_path = target_path_input.to_path_buf();
    let target_directory = target_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf();
    let backup_path = PathBuf::from(format!("{}.bak", target_path.to_string_lossy()));
    let validation = validate_config_yaml(yaml, Some(&target_directory)).await;
    let mut diagnostics = Vec::new();

    if !validation.valid {
        return apply_response(
            &target_path,
            ApplyResponseParts {
                applied: false,
                valid: false,
                reloaded: false,
                rolled_back: false,
                backup_path: None,
                validation,
                diagnostics,
            },
        );
    }

    let mut had_existing_config = false;
    let mut backup_created = false;
    let write_result = async {
        fs::create_dir_all(&target_directory)?;
        had_existing_config = path_exists(&target_path);
        if had_existing_config {
            let existing = fs::read_to_string(&target_path)?;
            write_text_file_atomic(&backup_path, &existing)?;
            backup_created = true;
        }
        write_text_file_atomic(&target_path, yaml)
    }
    .await;
    if let Err(error) = write_result {
        diagnostics.push(diagnostic(
            "write",
            format!("unable to atomically write config with backup: {error}"),
        ));
        return apply_response(
            &target_path,
            ApplyResponseParts {
                applied: false,
                valid: true,
                reloaded: false,
                rolled_back: false,
                backup_path: backup_created.then_some(backup_path),
                validation,
                diagnostics,
            },
        );
    }

    match reloader(&target_path).await {
        Ok(()) => {
            return apply_response(
                &target_path,
                ApplyResponseParts {
                    applied: true,
                    valid: true,
                    reloaded: true,
                    rolled_back: false,
                    backup_path: backup_created.then_some(backup_path),
                    validation,
                    diagnostics,
                },
            );
        }
        Err(reload_error) => diagnostics.push(diagnostic(
            "reload",
            format!("mihomo hot reload failed: {reload_error}"),
        )),
    }

    let mut rolled_back = false;
    if had_existing_config && backup_created {
        match fs::read_to_string(&backup_path)
            .map_err(|error| error.to_string())
            .and_then(|backup| {
                write_text_file_atomic(&target_path, &backup).map_err(|error| error.to_string())
            }) {
            Ok(()) => {
                rolled_back = true;
                diagnostics.push(diagnostic(
                    "rollback",
                    "restored the previous config from the .bak backup",
                ));
                match reloader(&target_path).await {
                    Ok(()) => diagnostics.push(diagnostic(
                        "rollback",
                        "reloaded the restored previous config",
                    )),
                    Err(error) => diagnostics.push(diagnostic(
                        "rollback",
                        format!("previous config was restored but could not be reloaded: {error}"),
                    )),
                }
            }
            Err(error) => diagnostics.push(diagnostic(
                "rollback",
                format!("unable to restore the .bak backup: {error}"),
            )),
        }
    } else if let Err(error) = fs::remove_file(&target_path) {
        diagnostics.push(diagnostic(
            "rollback",
            format!("unable to remove the newly written config: {error}"),
        ));
    } else {
        rolled_back = true;
        diagnostics.push(diagnostic(
            "rollback",
            "removed the newly written config because there was no previous config to restore",
        ));
    }

    apply_response(
        &target_path,
        ApplyResponseParts {
            applied: false,
            valid: true,
            reloaded: false,
            rolled_back,
            backup_path: backup_created.then_some(backup_path),
            validation,
            diagnostics,
        },
    )
}

fn rollback_result(
    rolled_back: bool,
    restored: bool,
    reloaded: bool,
    target_path: &Path,
    backup_path: Option<PathBuf>,
    validation: Option<ValidateResponse>,
    diagnostics: Vec<PilotDiagnostic>,
) -> RollbackExecution {
    RollbackExecution {
        rolled_back,
        restored,
        reloaded,
        target_path: target_path.to_string_lossy().into_owned(),
        backup_path: backup_path.map(|path| path.to_string_lossy().into_owned()),
        validation,
        diagnostics,
    }
}

pub async fn rollback_config_file(
    target_path_input: &Path,
    reloader: impl AsyncFn(&Path) -> Result<(), String>,
) -> RollbackExecution {
    let target_path = target_path_input.to_path_buf();
    let target_directory = target_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf();
    let backup_path = PathBuf::from(format!("{}.bak", target_path.to_string_lossy()));
    let mut diagnostics = Vec::new();

    if !backup_path.exists() {
        diagnostics.push(diagnostic("rollback", "没有找到可回退的 .bak 安全备份"));
        return rollback_result(false, false, false, &target_path, None, None, diagnostics);
    }

    let backup_yaml = match fs::read_to_string(&backup_path) {
        Ok(content) => content,
        Err(error) => {
            diagnostics.push(diagnostic("rollback", format!("无法读取安全备份：{error}")));
            return rollback_result(
                false,
                false,
                false,
                &target_path,
                Some(backup_path),
                None,
                diagnostics,
            );
        }
    };

    let validation = validate_config_yaml(&backup_yaml, Some(&target_directory)).await;
    if !validation.valid {
        diagnostics.push(diagnostic(
            "rollback",
            "安全备份本身没有通过 mihomo 预检，已拒绝写入",
        ));
        return rollback_result(
            false,
            false,
            false,
            &target_path,
            Some(backup_path),
            Some(validation),
            diagnostics,
        );
    }

    if let Err(error) = write_text_file_atomic(&target_path, &backup_yaml) {
        diagnostics.push(diagnostic("rollback", format!("无法恢复安全备份：{error}")));
        return rollback_result(
            false,
            false,
            false,
            &target_path,
            Some(backup_path),
            Some(validation),
            diagnostics,
        );
    }

    match reloader(&target_path).await {
        Ok(()) => {
            diagnostics.push(diagnostic("rollback", "已恢复 .bak 安全备份并重新加载"));
            rollback_result(
                true,
                true,
                true,
                &target_path,
                Some(backup_path),
                Some(validation),
                diagnostics,
            )
        }
        Err(error) => {
            diagnostics.push(diagnostic(
                "rollback",
                format!("备份文件已恢复，但热重载失败：{error}"),
            ));
            rollback_result(
                false,
                true,
                false,
                &target_path,
                Some(backup_path),
                Some(validation),
                diagnostics,
            )
        }
    }
}
