use crate::daemon::mihomo::MihomoClient;
use crate::daemon::model::{NodeProbeResult, EXIT_IP_PROBE_GROUP_NAME, EXIT_IP_PROBE_HOST};
use crate::daemon::util::now_iso;
use serde::Deserialize;
use std::collections::HashSet;
use std::sync::Arc;
use tokio::sync::{Mutex, Semaphore};

#[derive(Debug, Clone)]
pub struct ExitIpInfo {
    pub ip: Option<String>,
    pub country: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ExitIpPayload {
    ip: Option<String>,
    query: Option<String>,
    country_code: Option<String>,
    #[serde(rename = "countryCode")]
    country_code_camel: Option<String>,
    country: Option<String>,
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.and_then(|text| {
        let trimmed = text.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    })
}

pub async fn query_exit_ip_through_http_proxy(
    proxy_host: &str,
    proxy_port: u16,
    timeout_ms: u64,
) -> Result<Option<ExitIpInfo>, String> {
    let proxy_url = format!("http://{proxy_host}:{proxy_port}");
    let proxy = reqwest::Proxy::all(&proxy_url)
        .map_err(|error| format!("unable to configure HTTP proxy CONNECT probe: {error}"))?;
    let client = reqwest::Client::builder()
        .proxy(proxy)
        .timeout(std::time::Duration::from_millis(timeout_ms))
        .build()
        .map_err(|error| format!("unable to create exit IP probe client: {error}"))?;
    let response = client
        .get(format!("https://{EXIT_IP_PROBE_HOST}/json/"))
        .header("user-agent", "stormpetrel-exit-probe/1")
        .send()
        .await
        .map_err(|error| format!("exit IP probe failed: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "exit IP probe endpoint rejected the request with HTTP {}",
            response.status().as_u16()
        ));
    }
    let payload = response
        .json::<ExitIpPayload>()
        .await
        .map_err(|error| format!("exit IP probe endpoint returned non-JSON data: {error}"))?;
    let ip = non_empty(payload.ip).or_else(|| non_empty(payload.query));
    let country = non_empty(payload.country_code)
        .or_else(|| non_empty(payload.country_code_camel))
        .or_else(|| non_empty(payload.country));
    Ok(ip.map(|ip| ExitIpInfo {
        ip: Some(ip),
        country,
    }))
}

pub struct MixedPortExitIpFetcher {
    client: MihomoClient,
    proxy_host: String,
    timeout_ms: u64,
    queue: Mutex<()>,
}

impl MixedPortExitIpFetcher {
    pub fn new(client: MihomoClient) -> Self {
        Self {
            client,
            proxy_host: "127.0.0.1".to_string(),
            timeout_ms: 4500,
            queue: Mutex::new(()),
        }
    }

    pub async fn fetch(&self, proxy_name: &str) -> Result<Option<ExitIpInfo>, String> {
        let _serialized = self.queue.lock().await;
        let config = self.client.configs().await.map_err(|error| error.message)?;
        let Some(mixed_port) = config.mixed_port else {
            return Ok(None);
        };
        if mixed_port == 0 {
            return Ok(None);
        }
        let proxies = self.client.proxies().await.map_err(|error| error.message)?;
        let Some(probe_group) = proxies
            .iter()
            .find(|proxy| proxy.name == EXIT_IP_PROBE_GROUP_NAME)
        else {
            return Ok(None);
        };
        let previous_selection = probe_group.now.clone();
        self.client
            .select_proxy(EXIT_IP_PROBE_GROUP_NAME, proxy_name)
            .await
            .map_err(|error| error.message)?;
        let result =
            query_exit_ip_through_http_proxy(&self.proxy_host, mixed_port, self.timeout_ms).await;
        if let Some(previous) = previous_selection {
            if previous != proxy_name {
                let _ = self
                    .client
                    .select_proxy(EXIT_IP_PROBE_GROUP_NAME, &previous)
                    .await;
            }
        }
        result
    }
}

async fn probe_one(
    client: MihomoClient,
    exit_ip_fetcher: Option<Arc<MixedPortExitIpFetcher>>,
    name: String,
    test_url: String,
    timeout_ms: u64,
) -> NodeProbeResult {
    let mut alive = false;
    let mut delay_ms = None;
    let mut error = None;
    match client.test_delay(&name, &test_url, timeout_ms).await {
        Ok(delay) => {
            delay_ms = Some(delay);
            alive = true;
        }
        Err(caught) => error = Some(caught.message),
    }

    let mut exit_ip = None;
    let mut exit_country = None;
    if alive {
        if let Some(fetcher) = exit_ip_fetcher {
            if let Ok(Some(info)) = fetcher.fetch(&name).await {
                exit_ip = non_empty(info.ip);
                exit_country = non_empty(info.country);
            }
        }
    }
    NodeProbeResult {
        name,
        alive,
        delay_ms,
        exit_ip,
        exit_country,
        checked_at: now_iso(),
        error,
    }
}

pub async fn probe_nodes(
    client: &MihomoClient,
    names: &[String],
    test_url: &str,
    timeout_ms: u64,
    concurrency: usize,
    exit_ip_fetcher: Option<Arc<MixedPortExitIpFetcher>>,
) -> Vec<NodeProbeResult> {
    let mut seen = HashSet::new();
    let unique_names = names
        .iter()
        .filter(|name| seen.insert((*name).clone()))
        .cloned()
        .collect::<Vec<_>>();
    if unique_names.is_empty() {
        return Vec::new();
    }
    let semaphore = Arc::new(Semaphore::new(concurrency.max(1).min(unique_names.len())));
    let mut join_set = tokio::task::JoinSet::new();
    for (index, name) in unique_names.iter().cloned().enumerate() {
        let permit = Arc::clone(&semaphore);
        let client = client.clone();
        let fetcher = exit_ip_fetcher.clone();
        let test_url = test_url.to_string();
        join_set.spawn(async move {
            let _permit = permit.acquire_owned().await.ok();
            (
                index,
                probe_one(client, fetcher, name, test_url, timeout_ms).await,
            )
        });
    }
    let mut results = vec![None; unique_names.len()];
    while let Some(joined) = join_set.join_next().await {
        if let Ok((index, result)) = joined {
            results[index] = Some(result);
        }
    }
    results.into_iter().flatten().collect()
}
