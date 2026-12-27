use serde_json::Value;
use std::path::{Path, PathBuf};
use stormpetrel_server::daemon::compiler::compile_pilot_config_with_tun;
use stormpetrel_server::daemon::importer::import_clash_profile;
use stormpetrel_server::daemon::model::{PilotConfig, PilotStore, PilotTunSettings, UpdatePilotChainRequest};
use stormpetrel_server::daemon::redaction::redact_yaml_secrets;
use stormpetrel_server::daemon::reload::run_mihomo_core_test;
use stormpetrel_server::daemon::store::{load_pilot_store, save_pilot_store};

fn fixture_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/parity-fixtures")
}

fn read_fixture(name: &str) -> String {
    let source = std::fs::read_to_string(fixture_root().join(name))
        .unwrap_or_else(|error| panic!("unable to read fixture {name}: {error}"));
    let crlf = format!("{}{}", char::from(13), char::from(10));
    source.replace(&crlf, &char::from(10).to_string())
}

fn stabilize(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(stabilize).collect()),
        Value::Object(object) => {
            let mut keys = object.keys().cloned().collect::<Vec<_>>();
            keys.sort();
            let mut output = serde_json::Map::new();
            for key in keys {
                output.insert(key.clone(), stabilize(&object[&key]));
            }
            Value::Object(output)
        }
        scalar => scalar.clone(),
    }
}

fn canonical_json(text: &str) -> Value {
    stabilize(&serde_json::from_str::<Value>(text).expect("fixture must be valid JSON"))
}

fn compile_fixture_names() -> [&'static str; 6] {
    [
        "basic-chain",
        "ai-lock-match",
        "ai-lock-drift",
        "ai-lock-offline-failclosed",
        "daily-failover",
        "tun-enabled",
    ]
}

#[test]
fn nullable_chain_update_distinguishes_missing_null_and_string() {
    let missing: UpdatePilotChainRequest = serde_json::from_str("{}").expect("empty patch parses");
    assert_eq!(missing.relay_node_id, None);
    let null: UpdatePilotChainRequest =
        serde_json::from_str(r#"{"relayNodeId":null}"#).expect("null patch parses");
    assert_eq!(null.relay_node_id, Some(None));
    let string: UpdatePilotChainRequest =
        serde_json::from_str(r#"{"relayNodeId":"node-relay"}"#).expect("string patch parses");
    assert_eq!(string.relay_node_id, Some(Some("node-relay".to_string())));
}

fn compile_fixture_input(fixture: &str) -> (PilotConfig, PilotTunSettings) {
    let source = read_fixture(&format!("{fixture}.input.json"));
    let value: Value = serde_json::from_str(&source)
        .unwrap_or_else(|error| panic!("invalid JSON fixture {fixture}: {error}"));
    if value.get("config").is_some() {
        let config: PilotConfig = serde_json::from_value(
            value
                .get("config")
                .cloned()
                .unwrap_or_else(|| panic!("fixture {fixture} is missing config")),
        )
        .unwrap_or_else(|error| panic!("invalid config fixture {fixture}: {error}"));
        let tun = value
            .get("tun")
            .cloned()
            .map(serde_json::from_value::<PilotTunSettings>)
            .transpose()
            .unwrap_or_else(|error| panic!("invalid tun fixture {fixture}: {error}"))
            .unwrap_or_default();
        (config, tun)
    } else {
        let config: PilotConfig = serde_json::from_value(value)
            .unwrap_or_else(|error| panic!("invalid input fixture {fixture}: {error}"));
        (config, PilotTunSettings::default())
    }
}

#[test]
fn compiler_matches_typescript_golden_yaml_and_diagnostics() {
    for fixture in compile_fixture_names() {
        let (input, tun) = compile_fixture_input(fixture);
        let compiled = compile_pilot_config_with_tun(&input, &tun).unwrap_or_else(|error| {
            panic!(
                "Rust compiler rejected {fixture}: {}",
                error.issues.join("; ")
            )
        });
        let expected_yaml = read_fixture(&format!("{fixture}.expected.yaml"));
        assert_eq!(
            compiled.yaml, expected_yaml,
            "compiler YAML differs for {fixture}"
        );
        let actual_diagnostics = serde_json::json!({ "diagnostics": compiled.diagnostics });
        let expected_diagnostics =
            canonical_json(&read_fixture(&format!("{fixture}.expected.json")));
        assert_eq!(
            stabilize(&actual_diagnostics),
            expected_diagnostics,
            "compiler diagnostics differ for {fixture}"
        );
    }
}

#[test]
fn importer_matches_typescript_golden_model() {
    let imported = import_clash_profile(&read_fixture("clash-import.input.yaml"))
        .unwrap_or_else(|error| panic!("Rust importer rejected fixture: {error}"));
    let actual = canonical_json(
        &serde_json::to_string(&serde_json::json!({
            "config": imported.config,
            "unsupported": imported.unsupported,
        }))
        .expect("import result must serialize"),
    );
    let expected = canonical_json(&read_fixture("clash-import.expected.json"));
    assert_eq!(actual, expected);
}


#[test]
fn encrypted_store_roundtrip_preserves_node_credentials_without_plaintext_on_disk() {
    let imported = import_clash_profile(&read_fixture("clash-import.input.yaml"))
        .expect("fixture import must succeed");
    let temporary = std::env::temp_dir().join(format!(
        "stormpetrel-store-roundtrip-{}",
        std::process::id()
    ));
    std::fs::create_dir_all(&temporary).expect("unable to create store roundtrip temp directory");
    let store_path = temporary.join("pilot-model.json");
    let store = PilotStore {
        version: 1,
        imported_at: "2026-01-02T03:04:05.000Z".to_string(),
        source_path: None,
        config: imported.config,
        unsupported: imported.unsupported,
        statuses: Default::default(),
    };
    save_pilot_store(&store_path, &store).expect("store save must succeed");
    let persisted = std::fs::read_to_string(&store_path).expect("saved store must be readable");
    assert!(persisted.contains("stormpetrel-enc:v1"));
    assert!(!persisted.contains("relay-password"));
    assert!(!persisted.contains("direct-password"));
    assert!(!persisted.contains("12345678-1234-4234-8234-123456789abc"));

    let loaded = load_pilot_store(&store_path)
        .expect("store load must succeed")
        .expect("saved store must exist");
    assert_eq!(
        serde_json::to_value(&loaded.config).expect("loaded config serializes"),
        serde_json::to_value(&store.config).expect("original config serializes")
    );
    let compiled = compile_pilot_config_with_tun(&loaded.config, &PilotTunSettings::default()).expect("loaded config compiles");
    assert!(compiled.yaml.contains("relay-password"));
    assert!(compiled.yaml.contains("direct-password"));
    assert!(compiled
        .yaml
        .contains("12345678-1234-4234-8234-123456789abc"));
    let _ = std::fs::remove_dir_all(&temporary);
}

#[test]
fn redaction_matches_typescript_golden_yaml() {
    let actual = redact_yaml_secrets(&read_fixture("redaction.input.yaml"));
    let expected = read_fixture("redaction.expected.yaml");
    assert_eq!(actual, expected);
}

fn cached_mihomo_core() -> PathBuf {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.cache/mihomo-core/v1.19.36");
    let platform = if cfg!(windows) {
        "win32-x64"
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        "linux-x64"
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        "darwin-x64"
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        "darwin-arm64"
    } else {
        panic!("unsupported parity test platform")
    };
    root.join(platform).join(if cfg!(windows) {
        "mihomo.exe"
    } else {
        "mihomo"
    })
}

#[tokio::test]
async fn rust_compiled_yaml_passes_real_mihomo_validation() {
    let core = cached_mihomo_core();
    assert!(
        core.exists(),
        "pinned mihomo core is missing at {}; run bun run core:install first",
        core.display()
    );
    std::env::set_var("STORMPETREL_MIHOMO_CORE_PATH", &core);
    let temporary =
        std::env::temp_dir().join(format!("stormpetrel-parity-test-{}", std::process::id()));
    std::fs::create_dir_all(&temporary).expect("unable to create parity temp directory");
    for fixture in compile_fixture_names() {
        let yaml = read_fixture(&format!("{fixture}.expected.yaml"));
        let config_path = temporary.join(format!("{fixture}.yaml"));
        std::fs::write(&config_path, yaml).expect("unable to write mihomo validation fixture");
        let execution = run_mihomo_core_test(&config_path, 10000).await;
        assert_eq!(
            execution.exit_code,
            Some(0),
            "mihomo -t failed for {fixture}: error={:?}\nstdout={}\nstderr={}",
            execution.error,
            execution.stdout,
            execution.stderr
        );
    }
    let _ = std::fs::remove_dir_all(&temporary);
}
