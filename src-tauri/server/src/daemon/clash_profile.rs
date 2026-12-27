use crate::daemon::yamlutil::parse_yaml_to_json;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

pub struct ClashProfileSource {
    pub path: PathBuf,
    pub yaml: String,
}

fn clash_verge_roots() -> Vec<PathBuf> {
    let app_data = std::env::var("APPDATA")
        .map(PathBuf::from)
        .or_else(|_| {
            std::env::var("USERPROFILE")
                .map(|home| PathBuf::from(home).join("AppData").join("Roaming"))
        })
        .unwrap_or_else(|_| PathBuf::from("."));
    [
        "io.github.clash-verge-rev.clash-verge-rev",
        "io.github.clash-verge-rev.clash-verge",
        "clash-verge",
        "Clash Verge",
    ]
    .iter()
    .map(|name| app_data.join(name))
    .collect()
}

fn is_inside_directory(directory: &Path, candidate: &Path) -> bool {
    candidate
        .strip_prefix(directory)
        .is_ok_and(|relative| !relative.as_os_str().is_empty())
}

fn canonicalize_existing(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

fn read_profile_file(file_path: &Path) -> Option<ClashProfileSource> {
    let metadata = fs::metadata(file_path).ok()?;
    if !metadata.is_file() || metadata.len() > 20 * 1024 * 1024 {
        return None;
    }
    let yaml = fs::read_to_string(file_path).ok()?;
    Some(ClashProfileSource {
        path: file_path.to_path_buf(),
        yaml,
    })
}

fn indexed_profile(root: &Path) -> Option<ClashProfileSource> {
    let index_path = root.join("profiles.yaml");
    let source = fs::read_to_string(index_path).ok()?;
    let metadata = parse_yaml_to_json(&source).ok()?;
    let object = metadata.as_object()?;
    let current = object.get("current")?.as_str()?;
    let items = object.get("items")?.as_array()?;
    let current_item = items.iter().find_map(|item| {
        let record = item.as_object()?;
        (record.get("uid")?.as_str()? == current).then_some(record)
    })?;
    let file_value = current_item
        .get("file")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("{current}.yaml"));
    let profiles_directory = canonicalize_existing(&root.join("profiles"));
    let profile_path = canonicalize_existing(&root.join("profiles").join(file_value));
    if !is_inside_directory(&profiles_directory, &profile_path) {
        return None;
    }
    read_profile_file(&profile_path)
}

fn modified_ms(path: &Path) -> u128 {
    fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .ok()
        .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis())
        .unwrap_or(0)
}

fn newest_profile_file(root: &Path) -> Option<ClashProfileSource> {
    let profiles_directory = root.join("profiles");
    let entries = fs::read_dir(profiles_directory).ok()?;
    let mut candidates = Vec::new();
    for entry in entries.flatten() {
        let file_type = entry.file_type().ok()?;
        if !file_type.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if !(name.to_ascii_lowercase().ends_with(".yaml")
            || name.to_ascii_lowercase().ends_with(".yml"))
        {
            continue;
        }
        let path = entry.path();
        candidates.push((
            path.clone(),
            modified_ms(&path),
            name.eq_ignore_ascii_case("merge.yaml"),
        ));
    }
    candidates.sort_by(|left, right| left.2.cmp(&right.2).then_with(|| right.1.cmp(&left.1)));
    candidates
        .into_iter()
        .find_map(|(path, _, _)| read_profile_file(&path))
}

pub fn resolve_clash_profile(requested_path: Option<&str>) -> Result<ClashProfileSource, String> {
    if let Some(requested) = requested_path.filter(|path| !path.is_empty()) {
        let explicit_path = PathBuf::from(requested);
        return read_profile_file(&explicit_path).ok_or_else(|| {
            "找不到指定的 Clash 配置文件，或文件不是可读取的 YAML 文件".to_string()
        });
    }
    let roots = clash_verge_roots();
    for root in &roots {
        if let Some(indexed) = indexed_profile(root) {
            return Ok(indexed);
        }
    }
    for root in &roots {
        if let Some(generated) = read_profile_file(&root.join("config.yaml")) {
            return Ok(generated);
        }
    }
    for root in &roots {
        if let Some(newest) = newest_profile_file(root) {
            return Ok(newest);
        }
    }
    Err("没有找到 Clash Verge 配置；请先打开 Clash Verge，或手动指定配置文件路径".to_string())
}
