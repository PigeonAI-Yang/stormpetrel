use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct UpstreamError {
    pub message: String,
    pub status: Option<u16>,
}

impl UpstreamError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            status: None,
        }
    }

    pub fn with_status(message: impl Into<String>, status: u16) -> Self {
        Self {
            message: message.into(),
            status: Some(status),
        }
    }
}

impl std::fmt::Display for UpstreamError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for UpstreamError {}

#[derive(Debug, Clone)]
pub struct ControllerTarget {
    pub base_url: String,
    pub secret: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MihomoVersion {
    pub meta: bool,
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MihomoConfig {
    pub mode: String,
    #[serde(rename = "log-level", default = "default_log_level")]
    pub log_level: String,
    #[serde(rename = "mixed-port", default)]
    pub mixed_port: Option<u16>,
    #[serde(rename = "allow-lan", default)]
    pub allow_lan: bool,
}

fn default_log_level() -> String {
    "info".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProxyHistory {
    pub time: String,
    pub delay: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProxyEntry {
    pub name: String,
    #[serde(rename = "type")]
    pub entry_type: String,
    pub udp: bool,
    pub alive: bool,
    pub history: Vec<ProxyHistory>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub now: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub all: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(rename = "providerName", skip_serializing_if = "Option::is_none")]
    pub provider_name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct UpstreamProxyEntry {
    name: String,
    #[serde(rename = "type")]
    entry_type: String,
    udp: bool,
    alive: bool,
    history: Vec<ProxyHistory>,
    now: Option<String>,
    all: Option<Vec<String>>,
    hidden: Option<bool>,
    icon: Option<String>,
    #[serde(rename = "provider-name")]
    provider_name: Option<String>,
}

impl From<UpstreamProxyEntry> for ProxyEntry {
    fn from(proxy: UpstreamProxyEntry) -> Self {
        Self {
            name: proxy.name,
            entry_type: proxy.entry_type,
            udp: proxy.udp,
            alive: proxy.alive,
            history: proxy.history,
            now: proxy.now,
            all: proxy.all,
            hidden: proxy.hidden,
            icon: proxy.icon,
            provider_name: proxy.provider_name,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuleEntry {
    pub index: u32,
    #[serde(rename = "type")]
    pub rule_type: String,
    pub payload: String,
    pub proxy: String,
    #[serde(default = "default_rule_size")]
    pub size: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extra: Option<Value>,
}

fn default_rule_size() -> i64 {
    -1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectionMetadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub network: Option<String>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub connection_type: Option<String>,
    #[serde(rename = "sourceIP", skip_serializing_if = "Option::is_none")]
    pub source_ip: Option<String>,
    #[serde(rename = "sourcePort", skip_serializing_if = "Option::is_none")]
    pub source_port: Option<String>,
    #[serde(rename = "destinationIP", skip_serializing_if = "Option::is_none")]
    pub destination_ip: Option<String>,
    #[serde(rename = "destinationPort", skip_serializing_if = "Option::is_none")]
    pub destination_port: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process: Option<String>,
    #[serde(rename = "processPath", skip_serializing_if = "Option::is_none")]
    pub process_path: Option<String>,
    #[serde(rename = "sniffHost", skip_serializing_if = "Option::is_none")]
    pub sniff_host: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectionEntry {
    pub id: String,
    pub metadata: ConnectionMetadata,
    pub upload: f64,
    pub download: f64,
    pub start: String,
    #[serde(default)]
    pub chains: Vec<String>,
    #[serde(rename = "providerChains", default)]
    pub provider_chains: Vec<String>,
    #[serde(default)]
    pub rule: String,
    #[serde(rename = "rulePayload", default)]
    pub rule_payload: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectionsResponse {
    #[serde(rename = "downloadTotal")]
    pub download_total: f64,
    #[serde(rename = "uploadTotal")]
    pub upload_total: f64,
    pub memory: f64,
    pub connections: Vec<ConnectionEntry>,
}

#[derive(Debug, Deserialize)]
struct DelayPayload {
    delay: u64,
}

#[derive(Clone)]
pub struct MihomoClient {
    target: ControllerTarget,
    client: reqwest::Client,
}

impl MihomoClient {
    pub fn new(target: ControllerTarget) -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_millis(5000))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self { target, client }
    }

    fn url(&self, path: &str) -> Result<reqwest::Url, UpstreamError> {
        reqwest::Url::parse(&format!(
            "{}{path}",
            self.target.base_url.trim_end_matches('/')
        ))
        .map_err(|error| UpstreamError::new(format!("mihomo controller URL is invalid: {error}")))
    }

    async fn request(
        &self,
        method: reqwest::Method,
        path: &str,
        query: &[(String, String)],
        body: Option<Value>,
    ) -> Result<Option<Value>, UpstreamError> {
        let mut url = self.url(path)?;
        {
            let mut pairs = url.query_pairs_mut();
            for (key, value) in query {
                pairs.append_pair(key, value);
            }
        }
        let mut request = self
            .client
            .request(method, url)
            .header("accept", "application/json");
        if let Some(secret) = &self.target.secret {
            request = request.bearer_auth(secret);
        }
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.map_err(|error| {
            UpstreamError::new(format!("mihomo controller is unreachable: {error}"))
        })?;
        let status = response.status();
        if !status.is_success() {
            return Err(UpstreamError::with_status(
                format!(
                    "mihomo controller rejected the request with HTTP {}",
                    status.as_u16()
                ),
                status.as_u16(),
            ));
        }
        if status == reqwest::StatusCode::NO_CONTENT {
            return Ok(None);
        }
        let text = response.text().await.map_err(|error| {
            UpstreamError::new(format!("mihomo returned an unreadable response: {error}"))
        })?;
        if text.trim().is_empty() {
            return Ok(None);
        }
        serde_json::from_str(&text)
            .map(Some)
            .map_err(|_| UpstreamError::new("mihomo returned non-JSON data"))
    }

    async fn json<T: for<'de> Deserialize<'de>>(
        &self,
        method: reqwest::Method,
        path: &str,
        query: &[(String, String)],
        body: Option<Value>,
        label: &str,
    ) -> Result<T, UpstreamError> {
        let payload = self.request(method, path, query, body).await?;
        serde_json::from_value(payload.unwrap_or(Value::Null))
            .map_err(|_| UpstreamError::new(format!("mihomo returned malformed {label} data")))
    }

    pub async fn version(&self) -> Result<MihomoVersion, UpstreamError> {
        self.json(reqwest::Method::GET, "/version", &[], None, "version")
            .await
    }

    pub async fn configs(&self) -> Result<MihomoConfig, UpstreamError> {
        self.json(reqwest::Method::GET, "/configs", &[], None, "configuration")
            .await
    }

    pub async fn proxies(&self) -> Result<Vec<ProxyEntry>, UpstreamError> {
        let payload = self
            .json::<Value>(reqwest::Method::GET, "/proxies", &[], None, "proxy")
            .await?;
        let proxies = payload
            .get("proxies")
            .and_then(Value::as_object)
            .ok_or_else(|| UpstreamError::new("mihomo returned malformed proxy data"))?;
        let mut output = Vec::new();
        for value in proxies.values() {
            let upstream = serde_json::from_value::<UpstreamProxyEntry>(value.clone())
                .map_err(|_| UpstreamError::new("mihomo returned malformed proxy data"))?;
            output.push(upstream.into());
        }
        Ok(output)
    }

    pub async fn rules(&self) -> Result<Vec<RuleEntry>, UpstreamError> {
        let payload = self
            .json::<Value>(reqwest::Method::GET, "/rules", &[], None, "rule")
            .await?;
        serde_json::from_value::<Vec<RuleEntry>>(
            payload
                .get("rules")
                .cloned()
                .unwrap_or(Value::Array(Vec::new())),
        )
        .map_err(|_| UpstreamError::new("mihomo returned malformed rule data"))
    }

    pub async fn connections(&self) -> Result<ConnectionsResponse, UpstreamError> {
        let payload = self
            .json::<Value>(
                reqwest::Method::GET,
                "/connections",
                &[],
                None,
                "connection",
            )
            .await?;
        normalize_connections(payload)
    }

    pub async fn select_proxy(
        &self,
        group_name: &str,
        proxy_name: &str,
    ) -> Result<(), UpstreamError> {
        let path = format!("/proxies/{}", urlencoding::encode(group_name));
        self.request(
            reqwest::Method::PUT,
            &path,
            &[],
            Some(serde_json::json!({"name": proxy_name})),
        )
        .await?;
        Ok(())
    }

    pub async fn test_delay(
        &self,
        name: &str,
        test_url: &str,
        timeout_ms: u64,
    ) -> Result<u64, UpstreamError> {
        let path = format!("/proxies/{}/delay", urlencoding::encode(name));
        let payload: DelayPayload = self
            .json(
                reqwest::Method::GET,
                &path,
                &[
                    ("url".to_string(), test_url.to_string()),
                    ("timeout".to_string(), timeout_ms.to_string()),
                ],
                None,
                "delay",
            )
            .await?;
        Ok(payload.delay)
    }

    pub async fn set_rule_disabled(&self, index: u32, disabled: bool) -> Result<(), UpstreamError> {
        self.request(
            reqwest::Method::PATCH,
            "/rules/disable",
            &[],
            Some(serde_json::json!({index.to_string(): disabled})),
        )
        .await?;
        Ok(())
    }

    pub async fn close_connection(&self, id: &str) -> Result<(), UpstreamError> {
        let path = format!("/connections/{}", urlencoding::encode(id));
        self.request(reqwest::Method::DELETE, &path, &[], None)
            .await?;
        Ok(())
    }

    pub async fn close_all_connections(&self) -> Result<(), UpstreamError> {
        self.request(reqwest::Method::DELETE, "/connections", &[], None)
            .await?;
        Ok(())
    }

    pub async fn update_mode(&self, mode: &str) -> Result<(), UpstreamError> {
        self.request(
            reqwest::Method::PATCH,
            "/configs",
            &[],
            Some(serde_json::json!({"mode": mode})),
        )
        .await?;
        Ok(())
    }

    pub async fn reload_config(&self, config_path: &str, force: bool) -> Result<(), UpstreamError> {
        self.request(
            reqwest::Method::PUT,
            "/configs",
            &[("force".to_string(), force.to_string())],
            Some(serde_json::json!({"path": config_path})),
        )
        .await?;
        Ok(())
    }
}

fn scalar_port(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

fn normalize_connections(payload: Value) -> Result<ConnectionsResponse, UpstreamError> {
    fn malformed<T>() -> Result<T, UpstreamError> {
        Err(UpstreamError::new(
            "mihomo returned malformed connection data",
        ))
    }

    let object = payload.as_object().ok_or_else(|| {
        UpstreamError::new("mihomo returned malformed connection data")
    })?;
    let entries = object
        .get("connections")
        .and_then(Value::as_array)
        .ok_or_else(|| UpstreamError::new("mihomo returned malformed connection data"))?;
    let mut connections = Vec::new();
    for entry in entries {
        let Some(entry_object) = entry.as_object() else {
            return malformed();
        };
        let id = match entry_object.get("id") {
            Some(Value::String(text)) if !text.is_empty() => text.clone(),
            Some(Value::Number(number)) => number.to_string(),
            _ => return malformed(),
        };
        let metadata_value = entry_object
            .get("metadata")
            .cloned()
            .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
        let Some(metadata_object) = metadata_value.as_object() else {
            return malformed();
        };
        let get_string = |key: &str| {
            metadata_object
                .get(key)
                .and_then(Value::as_str)
                .map(ToString::to_string)
        };
        let metadata = ConnectionMetadata {
            network: get_string("network"),
            connection_type: get_string("type"),
            source_ip: get_string("sourceIP"),
            source_port: scalar_port(metadata_object.get("sourcePort")),
            destination_ip: get_string("destinationIP"),
            destination_port: scalar_port(metadata_object.get("destinationPort")),
            host: get_string("host"),
            process: get_string("process"),
            process_path: get_string("processPath"),
            sniff_host: get_string("sniffHost"),
        };
        let number_field = |key: &str| {
            entry_object
                .get(key)
                .and_then(Value::as_f64)
                .filter(|value| *value >= 0.0)
                .ok_or_else(|| UpstreamError::new("mihomo returned malformed connection data"))
        };
        let string_array = |key: &str| -> Result<Vec<String>, UpstreamError> {
            let Some(values) = entry_object.get(key) else {
                return Ok(Vec::new());
            };
            let Some(items) = values.as_array() else {
                return malformed();
            };
            items
                .iter()
                .map(|item| {
                    item.as_str().map(ToString::to_string).ok_or_else(|| {
                        UpstreamError::new("mihomo returned malformed connection data")
                    })
                })
                .collect()
        };
        let optional_string = |key: &str| -> Result<String, UpstreamError> {
            match entry_object.get(key) {
                None => Ok(String::new()),
                Some(Value::String(text)) => Ok(text.clone()),
                _ => malformed(),
            }
        };
        connections.push(ConnectionEntry {
            id,
            metadata,
            upload: number_field("upload")?,
            download: number_field("download")?,
            start: match entry_object.get("start").and_then(Value::as_str) {
                Some(value) => value.to_string(),
                None => return malformed(),
            },
            chains: string_array("chains")?,
            provider_chains: string_array("providerChains")?,
            rule: optional_string("rule")?,
            rule_payload: optional_string("rulePayload")?,
        });
    }
    let total = |key: &str| {
        object
            .get(key)
            .and_then(Value::as_f64)
            .filter(|value| *value >= 0.0)
            .ok_or_else(|| UpstreamError::new("mihomo returned malformed connection data"))
    };
    Ok(ConnectionsResponse {
        download_total: total("downloadTotal")?,
        upload_total: total("uploadTotal")?,
        memory: total("memory")?,
        connections,
    })
}

pub fn sort_proxies(proxies: &[ProxyEntry]) -> Vec<ProxyEntry> {
    fn is_group(proxy: &ProxyEntry) -> bool {
        matches!(
            proxy.entry_type.as_str(),
            "Selector" | "URLTest" | "Fallback" | "LoadBalance" | "Relay"
        )
    }
    let mut sorted = proxies.to_vec();
    sorted.sort_by(|left, right| {
        usize::from(is_group(right))
            .cmp(&usize::from(is_group(left)))
            .then_with(|| left.name.cmp(&right.name))
    });
    sorted
}

pub type ProxyMap = HashMap<String, ProxyEntry>;
