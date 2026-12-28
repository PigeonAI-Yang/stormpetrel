use crate::daemon::ailock::{
    reconcile_ai_lock_exit_ip, repin_ai_lock_exit_ip, reset_ai_lock_exit_ip_pin,
};
use crate::daemon::clash_profile::resolve_clash_profile;
use crate::daemon::compiler::{compile_pilot_config, compile_pilot_config_with_tun, PilotConfigError};
use crate::daemon::control_plane::{token_matches, CONTROL_TOKEN_HEADER_NAME};
use crate::daemon::cutover::PilotCutoverService;
use crate::daemon::importer::{import_clash_profile, ClashImportFormatError};
use crate::daemon::mihomo::{sort_proxies, ControllerTarget, MihomoClient, UpstreamError};
use crate::daemon::model::*;
use crate::daemon::preview::create_pilot_preview;
use crate::daemon::probe::{probe_nodes, MixedPortExitIpFetcher};
use crate::daemon::reload::{apply_config_yaml, rollback_config_file, validate_config_yaml};
use crate::daemon::runtime::PilotRuntimeService;
use crate::daemon::simple::{SimpleConnectionService, SimpleConnectionSnapshot};
use crate::daemon::store::{load_pilot_store, save_pilot_store};
use crate::daemon::util::{default_pilot_config_path, now_iso};
use axum::body::Bytes;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use serde::de::DeserializeOwned;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::Mutex;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct ApiError {
    status: StatusCode,
    title: String,
    detail: String,
}

impl ApiError {
    pub fn new(status: StatusCode, title: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            status,
            title: title.into(),
            detail: detail.into(),
        }
    }

    pub fn input(detail: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "invalid request", detail)
    }

    pub fn internal(detail: impl Into<String>) -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal control-plane failure",
            detail,
        )
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            [(header::CONTENT_TYPE, "application/problem+json")],
            Json(json!({
                "type": "about:blank",
                "title": self.title,
                "status": self.status.as_u16(),
                "detail": self.detail,
            })),
        )
            .into_response()
    }
}

impl From<PilotConfigError> for ApiError {
    fn from(error: PilotConfigError) -> Self {
        Self::new(
            StatusCode::BAD_REQUEST,
            "invalid pilot config",
            error.issues.join("; "),
        )
    }
}

impl From<ClashImportFormatError> for ApiError {
    fn from(error: ClashImportFormatError) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "invalid clash profile", error.0)
    }
}

impl From<UpstreamError> for ApiError {
    fn from(error: UpstreamError) -> Self {
        let status = if error.status == Some(404) {
            StatusCode::NOT_FOUND
        } else {
            StatusCode::BAD_GATEWAY
        };
        Self::new(status, "mihomo upstream failure", error.message)
    }
}

type ApiResult<T> = Result<T, ApiError>;

#[derive(Clone)]
pub struct AppState {
    pub default_base_url: String,
    pub default_secret: Option<String>,
    pub pilot_store_path: PathBuf,
    pub pilot_config_path: Option<PathBuf>,
    pub runtime: PilotRuntimeService,
    pub cutover: PilotCutoverService,
    pub simple: SimpleConnectionService,
    pub web_root: PathBuf,
    control_token: String,
    exit_ip_fetcher: Arc<Mutex<Option<Arc<MixedPortExitIpFetcher>>>>,
}

impl AppState {
    pub fn new(
        pilot_store_path: PathBuf,
        pilot_config_path: Option<PathBuf>,
        runtime: PilotRuntimeService,
        web_root: PathBuf,
        control_token: String,
    ) -> Self {
        let cutover = PilotCutoverService::production(runtime.clone(), pilot_store_path.clone());
        let simple = SimpleConnectionService::production(
            runtime.clone(),
            cutover.clone(),
            pilot_store_path.clone(),
        );
        Self {
            default_base_url: std::env::var("MIHOMO_CONTROLLER_URL")
                .unwrap_or_else(|_| "http://127.0.0.1:9090".to_string()),
            default_secret: std::env::var("MIHOMO_SECRET")
                .ok()
                .filter(|secret| !secret.is_empty()),
            pilot_store_path,
            pilot_config_path,
            runtime,
            cutover,
            simple,
            web_root,
            control_token,
            exit_ip_fetcher: Arc::new(Mutex::new(None)),
        }
    }
}

fn parse_json_body<T: DeserializeOwned>(body: &Bytes) -> ApiResult<T> {
    serde_json::from_slice(body)
        .map_err(|_| ApiError::input("request body does not match the API contract"))
}

fn is_loopback_hostname(hostname: &str) -> bool {
    let normalized = hostname.trim_matches(['[', ']']).to_ascii_lowercase();
    normalized == "localhost"
        || normalized.ends_with(".localhost")
        || normalized.starts_with("127.")
        || normalized == "::1"
}

fn contract_error() -> ApiError {
    ApiError::input("request body does not match the API contract")
}

fn valid_identifier(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= 128
}

fn valid_short_text(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && value.len() <= max
}

fn valid_http_url(value: &str) -> bool {
    reqwest::Url::parse(value).is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
}

fn validate_pilot_config_contract(config: &PilotConfig) -> ApiResult<()> {
    if config.nodes.len() > 500 || config.chains.len() > 200 {
        return Err(contract_error());
    }
    if config.ai_lock.circuit_breaker != "REJECT" || !config.base_config.is_object() {
        return Err(contract_error());
    }
    for node in &config.nodes {
        if !valid_identifier(&node.id)
            || !valid_short_text(&node.name, 256)
            || !valid_short_text(&node.node_type, 64)
            || !valid_short_text(&node.server, 512)
            || !(1..=65535).contains(&node.port)
            || !node.raw_config.is_object()
        {
            return Err(contract_error());
        }
    }
    for chain in &config.chains {
        if !valid_identifier(&chain.id)
            || !valid_short_text(&chain.name, 256)
            || chain
                .relay_node_id
                .as_ref()
                .is_some_and(|id| !valid_identifier(id))
            || !valid_identifier(&chain.landing_node_id)
        {
            return Err(contract_error());
        }
    }
    if !valid_identifier(&config.ai_lock.target_id)
        || config
            .ai_lock
            .domains
            .iter()
            .any(|domain| !valid_short_text(domain, 253))
    {
        return Err(contract_error());
    }
    for value in [
        &config.ai_lock.pinned_exit_ip,
        &config.ai_lock.pinned_exit_country,
        &config.ai_lock.pinned_at,
        &config.ai_lock.drifted_exit_ip,
        &config.ai_lock.drifted_exit_country,
        &config.ai_lock.drift_detected_at,
    ] {
        if value.as_ref().is_some_and(|text| text.is_empty()) {
            return Err(contract_error());
        }
    }
    if !valid_identifier(&config.daily_failover.primary_id)
        || config.daily_failover.backup_ids.len() > 32
        || config
            .daily_failover
            .backup_ids
            .iter()
            .any(|id| !valid_identifier(id))
        || !valid_http_url(&config.daily_failover.health_check_url)
        || !(5..=86400).contains(&config.daily_failover.interval_sec)
        || config.daily_failover.tolerance_ms > 10000
    {
        return Err(contract_error());
    }
    Ok(())
}

fn validate_optional_target_path(path: Option<&String>) -> ApiResult<()> {
    if path.is_some_and(|value| !valid_short_text(value, 4096)) {
        return Err(contract_error());
    }
    Ok(())
}

fn parse_preview_body(body: &Bytes) -> ApiResult<PreviewPilotRequest> {
    let value: serde_json::Value = serde_json::from_slice(body)
        .map_err(|_| ApiError::input("request body must be valid JSON"))?;
    let normalized = if value.as_object().is_some_and(|object| {
        !object.contains_key("config")
            && object.contains_key("nodes")
            && object.contains_key("aiLock")
            && object.contains_key("dailyFailover")
    }) {
        json!({ "config": value })
    } else {
        value
    };
    serde_json::from_value(normalized)
        .map_err(|_| ApiError::input("request body does not match the API contract"))
}

fn parse_apply_body(body: &Bytes) -> ApiResult<ApplyPilotRequest> {
    let value: serde_json::Value = serde_json::from_slice(body)
        .map_err(|_| ApiError::input("request body must be valid JSON"))?;
    let normalized = if value.as_object().is_some_and(|object| {
        !object.contains_key("config") && !object.contains_key("targetPath") && !object.is_empty()
    }) {
        json!({ "config": value })
    } else {
        value
    };
    serde_json::from_value(normalized)
        .map_err(|_| ApiError::input("request body does not match the API contract"))
}

fn parse_controller_target(base_url: &str, secret: Option<String>) -> ApiResult<ControllerTarget> {
    if base_url.trim().is_empty() || base_url.len() > 2048 {
        return Err(ApiError::input(
            "controller target must include a baseUrl and may include a secret",
        ));
    }
    let base_url = base_url.trim();
    let url = reqwest::Url::parse(base_url)
        .map_err(|_| ApiError::input("controller baseUrl must be a valid URL"))?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(ApiError::input("controller baseUrl must use http or https"));
    }
    let hostname = url
        .host_str()
        .ok_or_else(|| ApiError::input("controller baseUrl must resolve to a loopback host"))?;
    if !is_loopback_hostname(hostname) {
        return Err(ApiError::input(
            "controller baseUrl must resolve to a loopback host",
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(ApiError::input(
            "controller baseUrl must not contain credentials",
        ));
    }
    if url.path() != "/" || url.query().is_some() || url.fragment().is_some() {
        return Err(ApiError::input(
            "controller baseUrl must be the controller root URL",
        ));
    }
    if let Some(secret) = &secret {
        if secret.len() > 512 || secret.contains(['\r', '\n']) {
            return Err(ApiError::input(
                "controller secret must not contain line breaks",
            ));
        }
    }
    Ok(ControllerTarget {
        base_url: url.origin().ascii_serialization(),
        secret: secret.filter(|secret| !secret.is_empty()),
    })
}

async fn target_for(state: &AppState, headers: &HeaderMap) -> ApiResult<ControllerTarget> {
    if let Some(target) = state.runtime.managed_target().await {
        return Ok(target);
    }
    let base_url = headers
        .get("x-mihomo-url")
        .and_then(|value| value.to_str().ok())
        .unwrap_or(&state.default_base_url)
        .to_string();
    let secret = headers
        .get("x-mihomo-secret")
        .and_then(|value| value.to_str().ok())
        .map(ToString::to_string)
        .or_else(|| state.default_secret.clone());
    parse_controller_target(&base_url, secret)
}

async fn client_for(state: &AppState, headers: &HeaderMap) -> ApiResult<MihomoClient> {
    Ok(MihomoClient::new(target_for(state, headers).await?))
}

async fn exit_ip_fetcher_for(
    state: &AppState,
    client: &MihomoClient,
) -> Option<Arc<MixedPortExitIpFetcher>> {
    state.runtime.managed_target().await.as_ref()?;
    let mut cache = state.exit_ip_fetcher.lock().await;
    if cache.is_none() {
        *cache = Some(Arc::new(MixedPortExitIpFetcher::new(client.clone())));
    }
    cache.clone()
}

async fn require_pilot_store(state: &AppState) -> ApiResult<PilotStore> {
    load_pilot_store(&state.pilot_store_path)
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::input("还没有导入机器，请先导入 Clash 配置"))
}

async fn save_validated_config(
    state: &AppState,
    store: &PilotStore,
    config: PilotConfig,
) -> ApiResult<PilotStore> {
    compile_pilot_config(&config)?;
    let mut next = store.clone();
    next.config = config;
    save_pilot_store(&state.pilot_store_path, &next).map_err(ApiError::internal)
}

fn simple_connection_payload(snapshot: SimpleConnectionSnapshot) -> SimpleConnectionResponse {
    let selected_node = snapshot
        .store
        .config
        .nodes
        .iter()
        .find(|node| node.id == snapshot.store.config.daily_failover.primary_id);
    SimpleConnectionResponse {
        connected: snapshot.runtime.settings.tun.enabled && snapshot.runtime.supervisor.running,
        selected_node_id: selected_node.map(|node| node.id.clone()),
        selected_node_name: selected_node.map(|node| node.name.clone()),
        model: to_public_model(&snapshot.store),
        runtime: snapshot.runtime,
        cutover: snapshot.cutover,
    }
}

fn automatic_chain_name(
    config: &PilotConfig,
    relay_name: Option<&str>,
    landing_name: &str,
) -> ApiResult<String> {
    let used_names: HashSet<String> = config
        .nodes
        .iter()
        .map(|node| node.name.clone())
        .chain(config.chains.iter().map(|chain| chain.name.clone()))
        .collect();
    let base = format!("{} → {}", relay_name.unwrap_or("直连"), landing_name)
        .chars()
        .take(220)
        .collect::<String>();
    if !used_names.contains(&base) {
        return Ok(base);
    }
    for suffix in 2..1000 {
        let candidate = format!("{base}（{suffix}）")
            .chars()
            .take(256)
            .collect::<String>();
        if !used_names.contains(&candidate) {
            return Ok(candidate);
        }
    }
    Err(ApiError::input("无法自动分配唯一的链路名称"))
}

fn with_endpoint_roles(config: &PilotConfig, chain: &PilotChain) -> PilotConfig {
    let mut next = config.clone();
    next.nodes = next
        .nodes
        .into_iter()
        .map(|mut node| {
            if chain.relay_node_id.as_ref() == Some(&node.id) {
                node.role = NodeRole::Relay;
            }
            if node.id == chain.landing_node_id {
                node.role = NodeRole::Landing;
            }
            node
        })
        .collect();
    next
}

fn repair_policy_targets(config: &PilotConfig, preferred_chain_id: &str) -> PilotConfig {
    let valid_targets: HashSet<&str> = config
        .nodes
        .iter()
        .filter(|node| node.enabled && !matches!(node.role, NodeRole::Relay))
        .map(|node| node.id.as_str())
        .chain(
            config
                .chains
                .iter()
                .filter(|chain| chain.enabled)
                .map(|chain| chain.id.as_str()),
        )
        .collect();
    let mut next = config.clone();
    if !valid_targets.contains(next.ai_lock.target_id.as_str()) {
        next.ai_lock.target_id = preferred_chain_id.to_string();
    }
    if !valid_targets.contains(next.daily_failover.primary_id.as_str()) {
        next.daily_failover.primary_id = preferred_chain_id.to_string();
    }
    let mut backup_ids = Vec::new();
    for backup_id in &next.daily_failover.backup_ids {
        let repaired = if valid_targets.contains(backup_id.as_str()) {
            backup_id.clone()
        } else {
            preferred_chain_id.to_string()
        };
        if repaired != next.daily_failover.primary_id
            && valid_targets.contains(repaired.as_str())
            && !backup_ids.contains(&repaired)
        {
            backup_ids.push(repaired);
        }
    }
    next.daily_failover.backup_ids = backup_ids;
    next
}

fn ai_lock_exit_node_id(config: &PilotConfig) -> Option<String> {
    if config
        .nodes
        .iter()
        .any(|node| node.id == config.ai_lock.target_id)
    {
        return Some(config.ai_lock.target_id.clone());
    }
    config
        .chains
        .iter()
        .find(|chain| chain.id == config.ai_lock.target_id)
        .map(|chain| chain.landing_node_id.clone())
}

fn merge_ai_lock(store: &PilotStore, body: UpdateAiLockRequest) -> ApiResult<PilotConfig> {
    let mut ai_lock = store.config.ai_lock.clone();
    let target_changed = body
        .target_id
        .as_ref()
        .is_some_and(|target| *target != ai_lock.target_id);
    let enabled_false = body.enabled == Some(false);
    if let Some(enabled) = body.enabled {
        ai_lock.enabled = enabled;
    }
    if let Some(target_id) = body.target_id {
        ai_lock.target_id = target_id;
    }
    if let Some(domains) = body.domains {
        ai_lock.domains = domains;
    }
    if target_changed || enabled_false {
        ai_lock = reset_ai_lock_exit_ip_pin(&ai_lock);
    }
    let mut candidate = store.config.clone();
    candidate.ai_lock = ai_lock;
    if body.confirm_repin == Some(true) {
        let exit_node_id = ai_lock_exit_node_id(&candidate);
        let status = exit_node_id
            .as_ref()
            .and_then(|node_id| store.statuses.get(node_id));
        let Some(repinned) = repin_ai_lock_exit_ip(&candidate.ai_lock, status, &now_iso()) else {
            return Err(ApiError::input(
                "当前还没有测到锁定目标的有效出口 IP，请先运行节点检查，再确认重新锁定",
            ));
        };
        candidate.ai_lock = repinned;
    }
    Ok(candidate)
}

fn merge_daily_failover(store: &PilotStore, body: UpdateDailyFailoverRequest) -> PilotConfig {
    let mut candidate = store.config.clone();
    if let Some(primary_id) = body.primary_id {
        candidate.daily_failover.primary_id = primary_id;
    }
    if let Some(backup_ids) = body.backup_ids {
        candidate.daily_failover.backup_ids = backup_ids;
    }
    if let Some(health_check_url) = body.health_check_url {
        candidate.daily_failover.health_check_url = health_check_url;
    }
    if let Some(interval_sec) = body.interval_sec {
        candidate.daily_failover.interval_sec = interval_sec;
    }
    if let Some(tolerance_ms) = body.tolerance_ms {
        candidate.daily_failover.tolerance_ms = tolerance_ms;
    }
    candidate
}

async fn client_header_guard(request: axum::extract::Request, next: Next) -> Response {
    if request.uri().path().starts_with("/api/")
        && request
            .headers()
            .get(PILOT_CLIENT_HEADER_NAME)
            .and_then(|value| value.to_str().ok())
            != Some(PILOT_CLIENT_HEADER_VALUE)
    {
        return ApiError::new(
            StatusCode::FORBIDDEN,
            "untrusted client",
            "API requests must originate from the Stormpetrel web shell",
        )
        .into_response();
    }
    next.run(request).await
}

async fn desktop_ping(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Json<serde_json::Value>> {
    let presented = headers
        .get(CONTROL_TOKEN_HEADER_NAME)
        .and_then(|value| value.to_str().ok());
    if !token_matches(&state.control_token, presented) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "untrusted loopback client",
            "桌面控制面探测必须携带本机控制令牌",
        ));
    }
    Ok(Json(json!({"application":"stormpetrel","protocol":1})))
}

async fn cutover_status_endpoint(State(state): State<AppState>) -> Json<CutoverStatus> {
    Json(state.cutover.status().await)
}

async fn cutover_start(
    State(state): State<AppState>,
    body: Bytes,
) -> ApiResult<Json<CutoverStatus>> {
    let input = if body.is_empty() {
        serde_json::from_value::<StartCutoverRequest>(json!({}))
            .map_err(|_| ApiError::input("request body does not match the API contract"))?
    } else {
        parse_json_body::<StartCutoverRequest>(&body)?
    };
    if !(5..=300).contains(&input.timeout_sec) {
        return Err(ApiError::input("timeoutSec must be an integer from 5 to 300 seconds"));
    }
    state
        .cutover
        .start(input)
        .await
        .map(Json)
        .map_err(ApiError::input)
}

async fn cutover_confirm(State(state): State<AppState>) -> ApiResult<Json<CutoverStatus>> {
    state.cutover.confirm().await.map(Json).map_err(ApiError::input)
}

async fn cutover_rollback(State(state): State<AppState>) -> ApiResult<Json<CutoverStatus>> {
    state.cutover.rollback().await.map(Json).map_err(ApiError::input)
}

async fn pilot_runtime(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Json<PilotRuntimeResponse>> {
    let mut runtime = state.runtime.runtime_response().map_err(ApiError::input)?;
    let watched = HashSet::from(["AI-LOCK", "DAILY-AUTO", "PROXY"]);
    if let Ok(client) = client_for(&state, &headers).await {
        if let Ok(proxies) = client.proxies().await {
            runtime.proxy_groups = proxies
                .iter()
                .filter(|proxy| watched.contains(proxy.name.as_str()))
                .map(|proxy| RuntimeProxyGroup {
                    name: proxy.name.clone(),
                    now: proxy.now.clone(),
                    alive: (!proxy.history.is_empty()).then_some(proxy.alive),
                })
                .collect();
        }
    }
    Ok(Json(runtime))
}

async fn pilot_settings(
    State(state): State<AppState>,
) -> ApiResult<Json<PilotRuntimeSettingsResponse>> {
    state
        .runtime
        .settings_response()
        .map(Json)
        .map_err(ApiError::input)
}

async fn update_pilot_settings(
    State(state): State<AppState>,
    body: Bytes,
) -> ApiResult<Json<PilotRuntimeSettingsResponse>> {
    let input = parse_json_body::<UpdatePilotRuntimeSettingsRequest>(&body)?;
    if input.managed_mode.is_none()
        && input.windows_autostart.is_none()
        && input.system_proxy.is_none()
        && input.tun.is_none()
    {
        return Err(contract_error());
    }
    state
        .runtime
        .update_settings(input)
        .await
        .map(Json)
        .map_err(ApiError::input)
}

async fn simple_connect(State(state): State<AppState>, body: Bytes) -> ApiResult<Json<SimpleConnectionResponse>> {
    let input = if body.is_empty() {
        SimpleConnectRequest { node_id: None }
    } else {
        parse_json_body::<SimpleConnectRequest>(&body)?
    };
    if input
        .node_id
        .as_ref()
        .is_some_and(|node_id| !valid_identifier(node_id))
    {
        return Err(contract_error());
    }
    state
        .simple
        .connect(input.node_id.as_deref())
        .await
        .map(simple_connection_payload)
        .map(Json)
        .map_err(ApiError::input)
}

async fn simple_select_node(State(state): State<AppState>, body: Bytes) -> ApiResult<Json<SimpleConnectionResponse>> {
    let input = parse_json_body::<SimpleSelectNodeRequest>(&body)?;
    if !valid_identifier(&input.node_id) {
        return Err(contract_error());
    }
    state
        .simple
        .select_node(&input.node_id)
        .await
        .map(simple_connection_payload)
        .map(Json)
        .map_err(ApiError::input)
}

async fn simple_disconnect(State(state): State<AppState>) -> ApiResult<Json<SimpleConnectionResponse>> {
    state
        .simple
        .disconnect()
        .await
        .map(simple_connection_payload)
        .map(Json)
        .map_err(ApiError::input)
}

async fn pilot_shutdown(State(state): State<AppState>) -> ApiResult<StatusCode> {
    state.runtime.shutdown().await.map_err(ApiError::input)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn health(State(state): State<AppState>, headers: HeaderMap) -> Json<serde_json::Value> {
    let server_time = now_iso();
    let target = match target_for(&state, &headers).await {
        Ok(target) => target,
        Err(error) => {
            return Json(
                json!({"serverTime": server_time, "controller": {"connected": false, "error": error.detail}}),
            )
        }
    };
    let client = MihomoClient::new(target);
    match tokio::try_join!(client.version(), client.configs()) {
        Ok((version, config)) => Json(json!({
            "serverTime": server_time,
            "controller": {"connected": true, "version": version.version, "meta": version.meta, "mode": config.mode}
        })),
        Err(error) => Json(
            json!({"serverTime": server_time, "controller": {"connected": false, "error": error.message}}),
        ),
    }
}

async fn pilot_model(State(state): State<AppState>) -> ApiResult<Json<PilotModelResponse>> {
    let store = load_pilot_store(&state.pilot_store_path).map_err(ApiError::internal)?;
    Ok(Json(PilotModelResponse {
        model: store.as_ref().map(to_public_model),
    }))
}

async fn create_chain(
    State(state): State<AppState>,
    body: Bytes,
) -> ApiResult<Json<ChainMutationResponse>> {
    let input = parse_json_body::<CreatePilotChainRequest>(&body)?;
    if input
        .name
        .as_ref()
        .is_some_and(|name| !valid_short_text(name, 256))
        || input
            .relay_node_id
            .as_ref()
            .is_some_and(|id| !valid_identifier(id))
        || !valid_identifier(&input.landing_node_id)
    {
        return Err(contract_error());
    }
    let store = require_pilot_store(&state).await?;
    let landing = store
        .config
        .nodes
        .iter()
        .find(|node| node.id == input.landing_node_id)
        .ok_or_else(|| ApiError::input("落地机不在已导入的模型中"))?;
    let relay = match &input.relay_node_id {
        Some(relay_id) => Some(
            store
                .config
                .nodes
                .iter()
                .find(|node| &node.id == relay_id)
                .ok_or_else(|| ApiError::input("中转机不在已导入的模型中"))?,
        ),
        None => None,
    };
    let chain = PilotChain {
        id: format!("chain-{}", Uuid::new_v4()),
        name: input.name.unwrap_or(automatic_chain_name(
            &store.config,
            relay.map(|node| node.name.as_str()),
            &landing.name,
        )?),
        relay_node_id: input.relay_node_id,
        landing_node_id: input.landing_node_id,
        enabled: input.enabled,
    };
    let config_with_roles = with_endpoint_roles(&store.config, &chain);
    let mut candidate = config_with_roles;
    candidate.chains.push(chain.clone());
    let candidate = repair_policy_targets(&candidate, &chain.id);
    let saved = save_validated_config(&state, &store, candidate).await?;
    Ok(Json(ChainMutationResponse {
        chain,
        model: to_public_model(&saved),
    }))
}

async fn update_chain(
    State(state): State<AppState>,
    AxumPath(chain_id): AxumPath<String>,
    body: Bytes,
) -> ApiResult<Json<ChainMutationResponse>> {
    let input = parse_json_body::<UpdatePilotChainRequest>(&body)?;
    if (input.name.is_none()
        && input.relay_node_id.is_none()
        && input.landing_node_id.is_none()
        && input.enabled.is_none())
        || input
            .name
            .as_ref()
            .is_some_and(|name| !valid_short_text(name, 256))
        || input
            .relay_node_id
            .as_ref()
            .is_some_and(|id| id.as_ref().is_some_and(|id| !valid_identifier(id)))
        || input
            .landing_node_id
            .as_ref()
            .is_some_and(|id| !valid_identifier(id))
    {
        return Err(contract_error());
    }
    let store = require_pilot_store(&state).await?;
    let existing = store
        .config
        .chains
        .iter()
        .find(|chain| chain.id == chain_id)
        .ok_or_else(|| ApiError::input("要修改的链路不存在"))?
        .clone();
    let mut updated = existing;
    if let Some(name) = input.name {
        updated.name = name;
    }
    if let Some(relay_node_id) = input.relay_node_id {
        updated.relay_node_id = relay_node_id;
    }
    if let Some(landing_node_id) = input.landing_node_id {
        updated.landing_node_id = landing_node_id;
    }
    if let Some(enabled) = input.enabled {
        updated.enabled = enabled;
    }
    let mut candidate = with_endpoint_roles(&store.config, &updated);
    candidate.chains = candidate
        .chains
        .into_iter()
        .map(|chain| {
            if chain.id == chain_id {
                updated.clone()
            } else {
                chain
            }
        })
        .collect();
    let candidate = repair_policy_targets(&candidate, &updated.id);
    let saved = save_validated_config(&state, &store, candidate).await?;
    Ok(Json(ChainMutationResponse {
        chain: updated,
        model: to_public_model(&saved),
    }))
}

async fn delete_chain(
    State(state): State<AppState>,
    AxumPath(chain_id): AxumPath<String>,
) -> ApiResult<Json<PilotModelMutationResponse>> {
    let store = require_pilot_store(&state).await?;
    if !store.config.chains.iter().any(|chain| chain.id == chain_id) {
        return Err(ApiError::input("要删除的链路不存在"));
    }
    let mut candidate = store.config.clone();
    candidate.chains.retain(|chain| chain.id != chain_id);
    let saved = save_validated_config(&state, &store, candidate).await?;
    Ok(Json(PilotModelMutationResponse {
        model: to_public_model(&saved),
    }))
}

async fn update_node(
    State(state): State<AppState>,
    AxumPath(node_id): AxumPath<String>,
    body: Bytes,
) -> ApiResult<Json<NodeMutationResponse>> {
    let input = parse_json_body::<UpdatePilotNodeRequest>(&body)?;
    if input.role.is_none() && input.enabled.is_none() {
        return Err(contract_error());
    }
    let store = require_pilot_store(&state).await?;
    if !store.config.nodes.iter().any(|node| node.id == node_id) {
        return Err(ApiError::input("要修改的机器不存在"));
    }
    let mut candidate = store.config.clone();
    candidate.nodes = candidate
        .nodes
        .into_iter()
        .map(|mut node| {
            if node.id == node_id {
                node.role = input.role.unwrap_or(node.role);
                node.enabled = input.enabled.unwrap_or(node.enabled);
            }
            node
        })
        .collect();
    let saved = save_validated_config(&state, &store, candidate).await?;
    let model = to_public_model(&saved);
    let node = model
        .config
        .nodes
        .iter()
        .find(|node| node.id == node_id)
        .cloned()
        .ok_or_else(|| {
            ApiError::internal(
                "internal mutation invariant violated: updated node missing from public model",
            )
        })?;
    Ok(Json(NodeMutationResponse { node, model }))
}

async fn update_ai_lock(
    State(state): State<AppState>,
    body: Bytes,
) -> ApiResult<Json<PilotModelMutationResponse>> {
    let input = parse_json_body::<UpdateAiLockRequest>(&body)?;
    if (input.enabled.is_none()
        && input.target_id.is_none()
        && input.domains.is_none()
        && input.confirm_repin.is_none())
        || input
            .target_id
            .as_ref()
            .is_some_and(|id| !valid_identifier(id))
        || input.domains.as_ref().is_some_and(|domains| {
            domains.len() > 100 || domains.iter().any(|domain| !valid_short_text(domain, 253))
        })
    {
        return Err(contract_error());
    }
    let store = require_pilot_store(&state).await?;
    let candidate = merge_ai_lock(&store, input)?;
    let saved = save_validated_config(&state, &store, candidate).await?;
    Ok(Json(PilotModelMutationResponse {
        model: to_public_model(&saved),
    }))
}

async fn update_daily_failover(
    State(state): State<AppState>,
    body: Bytes,
) -> ApiResult<Json<PilotModelMutationResponse>> {
    let input = parse_json_body::<UpdateDailyFailoverRequest>(&body)?;
    if (input.primary_id.is_none()
        && input.backup_ids.is_none()
        && input.health_check_url.is_none()
        && input.interval_sec.is_none()
        && input.tolerance_ms.is_none())
        || input
            .primary_id
            .as_ref()
            .is_some_and(|id| !valid_identifier(id))
        || input
            .backup_ids
            .as_ref()
            .is_some_and(|ids| ids.len() > 32 || ids.iter().any(|id| !valid_identifier(id)))
        || input
            .health_check_url
            .as_ref()
            .is_some_and(|url| !valid_http_url(url))
        || input
            .interval_sec
            .is_some_and(|value| !(5..=86400).contains(&value))
        || input.tolerance_ms.is_some_and(|value| value > 10000)
    {
        return Err(contract_error());
    }
    let store = require_pilot_store(&state).await?;
    let candidate = merge_daily_failover(&store, input);
    let saved = save_validated_config(&state, &store, candidate).await?;
    Ok(Json(PilotModelMutationResponse {
        model: to_public_model(&saved),
    }))
}

async fn import_clash(
    State(state): State<AppState>,
    body: Bytes,
) -> ApiResult<Json<ImportClashResponse>> {
    let input = parse_json_body::<ImportClashRequest>(&body)?;
    if input
        .path
        .as_ref()
        .is_some_and(|path| !valid_short_text(path, 4096))
    {
        return Err(contract_error());
    }
    let source = resolve_clash_profile(input.path.as_deref()).map_err(ApiError::input)?;
    let imported = import_clash_profile(&source.yaml)?;
    let previous = load_pilot_store(&state.pilot_store_path).map_err(ApiError::internal)?;
    let mut statuses = HashMap::new();
    if let Some(previous) = previous {
        for node in &imported.config.nodes {
            if let Some(prior) = previous.statuses.get(&node.id) {
                statuses.insert(node.id.clone(), prior.clone());
            }
        }
    }
    let store = PilotStore {
        version: 1,
        imported_at: now_iso(),
        source_path: Some(source.path.to_string_lossy().into_owned()),
        config: imported.config,
        unsupported: imported.unsupported,
        statuses,
    };
    let saved = save_pilot_store(&state.pilot_store_path, &store).map_err(ApiError::internal)?;
    Ok(Json(ImportClashResponse {
        imported_node_count: saved.config.nodes.len(),
        imported_chain_count: saved.config.chains.len(),
        unsupported_count: saved.unsupported.len(),
        unsupported: saved.unsupported.clone(),
        model: to_public_model(&saved),
    }))
}

async fn status_check(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<CheckPilotNodesResponse>> {
    let input = parse_json_body::<CheckPilotNodesRequest>(&body)?;
    if !(100..=30000).contains(&input.timeout_ms)
        || input.node_ids.as_ref().is_some_and(|ids| {
            ids.is_empty() || ids.len() > 500 || ids.iter().any(|id| !valid_identifier(id))
        })
    {
        return Err(contract_error());
    }
    let store = require_pilot_store(&state).await?;
    let nodes_by_id: HashMap<&str, &PilotNode> = store
        .config
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();
    let mut nodes_to_check = store.config.nodes.clone();
    if let Some(node_ids) = input.node_ids {
        nodes_to_check = Vec::new();
        for node_id in node_ids {
            let node = nodes_by_id
                .get(node_id.as_str())
                .ok_or_else(|| ApiError::input("请求检查的机器不在已导入的模型中"))?;
            nodes_to_check.push((*node).clone());
        }
    }
    let ai_exit_node_id = if store.config.ai_lock.enabled {
        ai_lock_exit_node_id(&store.config)
    } else {
        None
    };
    if let Some(ai_exit_node_id) = &ai_exit_node_id {
        if !nodes_to_check
            .iter()
            .any(|node| &node.id == ai_exit_node_id)
        {
            if let Some(node) = nodes_by_id.get(ai_exit_node_id.as_str()) {
                nodes_to_check.push((*node).clone());
            }
        }
    }
    if nodes_to_check.is_empty() {
        return Err(ApiError::input("已导入的模型中没有机器可检查"));
    }
    let client = client_for(&state, &headers).await?;
    let fetcher = exit_ip_fetcher_for(&state, &client).await;
    let names = nodes_to_check
        .iter()
        .map(|node| node.name.clone())
        .collect::<Vec<_>>();
    let results = probe_nodes(
        &client,
        &names,
        "http://www.gstatic.com/generate_204",
        input.timeout_ms,
        4,
        fetcher,
    )
    .await;
    let results_by_name: HashMap<&str, &NodeProbeResult> = results
        .iter()
        .map(|result| (result.name.as_str(), result))
        .collect();
    let mut statuses = store.statuses.clone();
    for node in &nodes_to_check {
        if let Some(result) = results_by_name.get(node.name.as_str()) {
            statuses.insert(node.id.clone(), (*result).clone());
        }
    }
    let mut config = store.config.clone();
    let mut drift_routing_changed = false;
    if let Some(ai_exit_node_id) = &ai_exit_node_id {
        let reconciliation =
            reconcile_ai_lock_exit_ip(&config.ai_lock, statuses.get(ai_exit_node_id), &now_iso());
        if reconciliation.changed {
            config.ai_lock = reconciliation.ai_lock;
            drift_routing_changed = reconciliation.drift_activated || reconciliation.drift_cleared;
        }
    }
    let mut next_store = store.clone();
    next_store.config = config;
    next_store.statuses = statuses;
    let saved =
        save_pilot_store(&state.pilot_store_path, &next_store).map_err(ApiError::internal)?;
    if drift_routing_changed && state.runtime.managed_target().await.is_some() {
        let settings = state.runtime.get_settings().map_err(ApiError::input)?;
        let compiled = compile_pilot_config_with_tun(&saved.config, &settings.tun)?;
        state.runtime.apply_managed_config(&compiled.yaml).await;
    }
    Ok(Json(CheckPilotNodesResponse {
        results,
        model: to_public_model(&saved),
    }))
}

async fn preview(
    State(state): State<AppState>,
    body: Bytes,
) -> ApiResult<Json<PilotPreviewResponse>> {
    let input = parse_preview_body(&body)?;
    validate_optional_target_path(input.target_path.as_ref())?;
    let config = if let Some(config) = input.config {
        config
    } else {
        let store = require_pilot_store(&state).await?;
        let mut config = store.config.clone();
        if let Some(chains) = input.chains {
            config.chains = chains;
        }
        if let Some(ai_lock) = input.ai_lock {
            config.ai_lock = ai_lock;
        }
        if let Some(daily_failover) = input.daily_failover {
            config.daily_failover = daily_failover;
        }
        config
    };
    validate_pilot_config_contract(&config)?;
    let managed = state.runtime.managed_target().await.is_some();
    let unmanaged_target_path = input
        .target_path
        .map(PathBuf::from)
        .or_else(|| state.pilot_config_path.clone())
        .map(Ok)
        .unwrap_or_else(default_pilot_config_path)
        .map_err(ApiError::input)?;
    let baseline_path = if managed {
        PathBuf::from(state.runtime.kernel_supervisor.status().active_config_path)
    } else {
        unmanaged_target_path
    };
    let baseline_yaml = match std::fs::read_to_string(&baseline_path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => {
            return Err(ApiError::internal(format!(
                "unable to read the current config baseline: {error}"
            )));
        }
    };
    let settings = state.runtime.get_settings().map_err(ApiError::input)?;
    create_pilot_preview(&config, &baseline_yaml, None, &settings.tun)
        .await
        .map(Json)
        .map_err(ApiError::from)
}

async fn rollback_status(
    State(state): State<AppState>,
) -> ApiResult<Json<RollbackAvailabilityResponse>> {
    if state.runtime.managed_target().await.is_some() {
        let supervisor = state.runtime.kernel_supervisor.status();
        return Ok(Json(RollbackAvailabilityResponse {
            available: supervisor.last_known_good_updated_at.is_some(),
            managed_mode: true,
            backup_path: supervisor
                .last_known_good_updated_at
                .as_ref()
                .map(|_| supervisor.last_known_good_path.clone()),
            updated_at: supervisor.last_known_good_updated_at,
        }));
    }
    let target = state
        .pilot_config_path
        .clone()
        .map(Ok)
        .unwrap_or_else(default_pilot_config_path)
        .map_err(ApiError::input)?;
    let backup_path = PathBuf::from(format!("{}.bak", target.to_string_lossy()));
    let metadata = std::fs::metadata(&backup_path)
        .ok()
        .filter(|metadata| metadata.is_file());
    let updated_at = metadata
        .as_ref()
        .and_then(|metadata| metadata.modified().ok())
        .map(|time| {
            let datetime: chrono::DateTime<chrono::Utc> = time.into();
            datetime.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        });
    Ok(Json(RollbackAvailabilityResponse {
        available: metadata.is_some(),
        managed_mode: false,
        backup_path: metadata.map(|_| backup_path.to_string_lossy().into_owned()),
        updated_at,
    }))
}

async fn rollback(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<RollbackPilotResponse>> {
    let input = parse_json_body::<RollbackPilotRequest>(&body)?;
    validate_optional_target_path(input.target_path.as_ref())?;
    let execution = if state.runtime.managed_target().await.is_some() {
        state.runtime.rollback_managed_config().await
    } else {
        let target = input
            .target_path
            .map(PathBuf::from)
            .or_else(|| state.pilot_config_path.clone())
            .map(Ok)
            .unwrap_or_else(default_pilot_config_path)
            .map_err(ApiError::input)?;
        let client = client_for(&state, &headers).await?;
        rollback_config_file(&target, async move |path: &Path| {
            client
                .reload_config(&path.to_string_lossy(), true)
                .await
                .map_err(|error| error.message)
        })
        .await
    };
    let runtime = state.runtime.runtime_response().map_err(ApiError::input)?;
    Ok(Json(RollbackPilotResponse { execution, runtime }))
}

async fn compile_endpoint(
    State(state): State<AppState>,
    body: Bytes,
) -> ApiResult<Json<CompileResponse>> {
    let config = parse_json_body::<PilotConfig>(&body)?;
    validate_pilot_config_contract(&config)?;
    let settings = state.runtime.get_settings().map_err(ApiError::input)?;
    compile_pilot_config_with_tun(&config, &settings.tun)
        .map(Json)
        .map_err(ApiError::from)
}

async fn validate_endpoint(
    State(state): State<AppState>,
    body: Bytes,
) -> ApiResult<Json<ValidateResponse>> {
    let config = parse_json_body::<PilotConfig>(&body)?;
    validate_pilot_config_contract(&config)?;
    let settings = state.runtime.get_settings().map_err(ApiError::input)?;
    let compiled = compile_pilot_config_with_tun(&config, &settings.tun)?;
    Ok(Json(validate_config_yaml(&compiled.yaml, None).await))
}

async fn apply(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<ApplyResponse>> {
    let input = parse_apply_body(&body)?;
    validate_optional_target_path(input.target_path.as_ref())?;
    let config = match input.config {
        Some(config) => config,
        None => require_pilot_store(&state).await?.config,
    };
    validate_pilot_config_contract(&config)?;
    let settings = state.runtime.get_settings().map_err(ApiError::input)?;
    let compiled = compile_pilot_config_with_tun(&config, &settings.tun)?;
    if state.runtime.managed_target().await.is_some() {
        return Ok(Json(
            state.runtime.apply_managed_config(&compiled.yaml).await,
        ));
    }
    let target = input
        .target_path
        .map(PathBuf::from)
        .or_else(|| state.pilot_config_path.clone())
        .map(Ok)
        .unwrap_or_else(default_pilot_config_path)
        .map_err(ApiError::input)?;
    let client = client_for(&state, &headers).await?;
    let applied = apply_config_yaml(&compiled.yaml, &target, async move |path: &Path| {
        client
            .reload_config(&path.to_string_lossy(), true)
            .await
            .map_err(|error| error.message)
    })
    .await;
    Ok(Json(applied))
}

async fn probe_endpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<ProbeNodesResponse>> {
    let input = parse_json_body::<ProbeNodesRequest>(&body)?;
    if input.names.is_empty()
        || input.names.len() > 200
        || input.names.iter().any(|name| !valid_short_text(name, 256))
        || !valid_http_url(&input.url)
        || !(100..=30000).contains(&input.timeout_ms)
    {
        return Err(contract_error());
    }
    let client = client_for(&state, &headers).await?;
    let fetcher = exit_ip_fetcher_for(&state, &client).await;
    let results = probe_nodes(
        &client,
        &input.names,
        &input.url,
        input.timeout_ms,
        4,
        fetcher,
    )
    .await;
    Ok(Json(ProbeNodesResponse { results }))
}

async fn overview(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Json<serde_json::Value>> {
    let client = client_for(&state, &headers).await?;
    let (version, config, connections) =
        tokio::try_join!(client.version(), client.configs(), client.connections())?;
    Ok(Json(json!({
        "version": version.version,
        "meta": version.meta,
        "mode": config.mode,
        "logLevel": config.log_level,
        "mixedPort": config.mixed_port,
        "allowLan": config.allow_lan,
        "activeConnections": connections.connections.len(),
        "uploadTotal": connections.upload_total,
        "downloadTotal": connections.download_total,
        "memory": connections.memory,
    })))
}

async fn update_mode(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<StatusCode> {
    let input = parse_json_body::<UpdateModeRequest>(&body)?;
    if !matches!(input.mode.as_str(), "rule" | "global" | "direct") {
        return Err(ApiError::input(
            "request body does not match the API contract",
        ));
    }
    client_for(&state, &headers)
        .await?
        .update_mode(&input.mode)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn proxies(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Json<serde_json::Value>> {
    let client = client_for(&state, &headers).await?;
    Ok(Json(
        json!({"proxies": sort_proxies(&client.proxies().await?)}),
    ))
}

async fn select_proxy(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(name): AxumPath<String>,
    body: Bytes,
) -> ApiResult<StatusCode> {
    let input = parse_json_body::<SelectProxyRequest>(&body)?;
    if input.name.is_empty() || input.name.len() > 512 {
        return Err(ApiError::input(
            "request body does not match the API contract",
        ));
    }
    client_for(&state, &headers)
        .await?
        .select_proxy(&name, &input.name)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn proxy_delay(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(name): AxumPath<String>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult<Json<serde_json::Value>> {
    let raw_url = query
        .get("url")
        .cloned()
        .unwrap_or_else(|| "http://www.gstatic.com/generate_204".to_string());
    let url = reqwest::Url::parse(&raw_url)
        .map_err(|_| ApiError::input("delay test url must be a valid URL"))?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(ApiError::input("delay test url must use http or https"));
    }
    let timeout_ms = query
        .get("timeout")
        .map(|value| value.parse::<u64>().ok())
        .unwrap_or(Some(5000))
        .filter(|timeout| (100..=30000).contains(timeout))
        .ok_or_else(|| {
            ApiError::input("delay test timeout must be an integer from 100 to 30000 milliseconds")
        })?;
    let delay = client_for(&state, &headers)
        .await?
        .test_delay(&name, url.as_str(), timeout_ms)
        .await?;
    Ok(Json(
        json!({"name": name, "delay": delay, "url": url.as_str(), "timeoutMs": timeout_ms}),
    ))
}

async fn rules(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Json<serde_json::Value>> {
    let client = client_for(&state, &headers).await?;
    Ok(Json(json!({"rules": client.rules().await?})))
}

async fn set_rule_state(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<StatusCode> {
    let input = parse_json_body::<SetRuleStateRequest>(&body)?;
    client_for(&state, &headers)
        .await?
        .set_rule_disabled(input.index, input.disabled)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn connections(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Json<crate::daemon::mihomo::ConnectionsResponse>> {
    Ok(Json(
        client_for(&state, &headers).await?.connections().await?,
    ))
}

async fn close_connection(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> ApiResult<StatusCode> {
    client_for(&state, &headers)
        .await?
        .close_connection(&id)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn close_all_connections(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<StatusCode> {
    client_for(&state, &headers)
        .await?
        .close_all_connections()
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

fn content_type_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        _ => "application/octet-stream",
    }
}

async fn asset_file(
    State(state): State<AppState>,
    AxumPath(asset_path): AxumPath<String>,
) -> Response {
    if asset_path
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let path = state.web_root.join("assets").join(&asset_path);
    match tokio::fs::read(&path).await {
        Ok(content) => {
            let mut response = content.into_response();
            if let Ok(value) = HeaderValue::from_str(content_type_for(&path)) {
                response.headers_mut().insert(header::CONTENT_TYPE, value);
            }
            response
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn spa_index(State(state): State<AppState>) -> Response {
    let path = state.web_root.join("index.html");
    match tokio::fs::read(&path).await {
        Ok(content) => {
            let mut response = content.into_response();
            response.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/html; charset=utf-8"),
            );
            response
        }
        Err(_) => (
            StatusCode::SERVICE_UNAVAILABLE,
            "Stormpetrel web build is missing. Run bun run build first.",
        )
            .into_response(),
    }
}

pub fn create_router(state: AppState) -> Router {
    Router::new()
        .route("/api/desktop/ping", get(desktop_ping))
        .route("/api/cutover/status", get(cutover_status_endpoint))
        .route("/api/cutover/start", post(cutover_start))
        .route("/api/cutover/confirm", post(cutover_confirm))
        .route("/api/cutover/rollback", post(cutover_rollback))
        .route("/api/pilot/runtime", get(pilot_runtime))
        .route(
            "/api/pilot/settings",
            get(pilot_settings).patch(update_pilot_settings),
        )
        .route("/api/pilot/simple/connect", post(simple_connect))
        .route("/api/pilot/simple/select", post(simple_select_node))
        .route("/api/pilot/simple/disconnect", post(simple_disconnect))
        .route("/api/pilot/shutdown", post(pilot_shutdown))
        .route("/api/health", get(health))
        .route("/api/pilot/model", get(pilot_model))
        .route("/api/pilot/chains", post(create_chain))
        .route(
            "/api/pilot/chains/{id}",
            patch(update_chain).delete(delete_chain),
        )
        .route("/api/pilot/nodes/{id}", patch(update_node))
        .route("/api/pilot/ai-lock", patch(update_ai_lock))
        .route("/api/pilot/daily-failover", patch(update_daily_failover))
        .route("/api/pilot/import", post(import_clash))
        .route("/api/pilot/status/check", post(status_check))
        .route("/api/pilot/preview", post(preview))
        .route("/api/pilot/rollback/status", get(rollback_status))
        .route("/api/pilot/rollback", post(rollback))
        .route("/api/pilot/compile", post(compile_endpoint))
        .route("/api/pilot/validate", post(validate_endpoint))
        .route("/api/pilot/apply", post(apply))
        .route("/api/pilot/probe", post(probe_endpoint))
        .route("/api/overview", get(overview))
        .route("/api/config/mode", patch(update_mode))
        .route("/api/proxies", get(proxies))
        .route("/api/proxies/{name}/select", put(select_proxy))
        .route("/api/proxies/{name}/delay", get(proxy_delay))
        .route("/api/rules", get(rules).patch(set_rule_state))
        .route(
            "/api/connections",
            get(connections).delete(close_all_connections),
        )
        .route("/api/connections/{id}", delete(close_connection))
        .route("/assets/{*path}", get(asset_file))
        .fallback(spa_index)
        .layer(middleware::from_fn(client_header_guard))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::simple::test_support::simple_harness;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    fn test_state(
        harness: &crate::daemon::simple::test_support::SimpleHarness,
    ) -> AppState {
        let runtime = PilotRuntimeService::with_settings_path(
            Some(harness.store_path.clone()),
            harness.directory.join("runtime-settings.json"),
        );
        let cutover = PilotCutoverService::production(runtime.clone(), harness.store_path.clone());
        AppState {
            default_base_url: "http://127.0.0.1:9090".to_string(),
            default_secret: None,
            pilot_store_path: harness.store_path.clone(),
            pilot_config_path: None,
            runtime,
            cutover,
            simple: harness.service.clone(),
            web_root: harness.directory.clone(),
            control_token: "test-control-token".to_string(),
            exit_ip_fetcher: Arc::new(Mutex::new(None)),
        }
    }

    async fn post_json(router: &Router, uri: &str, body: &str) -> Response {
        router
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(uri)
                    .header(PILOT_CLIENT_HEADER_NAME, PILOT_CLIENT_HEADER_VALUE)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body.to_string()))
                    .expect("test request should build"),
            )
            .await
            .expect("router should respond")
    }

    async fn response_bytes(response: Response) -> Bytes {
        axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("response body should read")
    }

    #[tokio::test]
    async fn simple_routes_are_registered_and_return_json_connection_contracts() {
        let harness = simple_harness(PilotRuntimeSettings::default(), true);
        let router = create_router(test_state(&harness));

        let connect = post_json(&router, "/api/pilot/simple/connect", "{}").await;
        assert_eq!(connect.status(), StatusCode::OK);
        assert!(connect
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/json")));
        let connect_bytes = response_bytes(connect).await;
        let connected: SimpleConnectionResponse =
            serde_json::from_slice(&connect_bytes).expect("connect response should match contract");
        assert!(connected.connected);
        assert_eq!(connected.selected_node_id.as_deref(), Some("direct-fast"));
        assert_eq!(connected.selected_node_name.as_deref(), Some("日本 02"));

        let select = post_json(
            &router,
            "/api/pilot/simple/select",
            r#"{"nodeId":"direct-main"}"#,
        )
        .await;
        assert_eq!(select.status(), StatusCode::OK);
        let select_bytes = response_bytes(select).await;
        let selected: SimpleConnectionResponse =
            serde_json::from_slice(&select_bytes).expect("select response should match contract");
        assert!(selected.connected);
        assert_eq!(selected.selected_node_id.as_deref(), Some("direct-main"));

        let disconnect = post_json(&router, "/api/pilot/simple/disconnect", "{}").await;
        assert_eq!(disconnect.status(), StatusCode::OK);
        let disconnect_bytes = response_bytes(disconnect).await;
        let disconnected: SimpleConnectionResponse = serde_json::from_slice(&disconnect_bytes)
            .expect("disconnect response should match contract");
        assert!(!disconnected.connected);
        assert!(disconnected.runtime.settings.managed_mode);
        assert!(!disconnected.runtime.settings.tun.enabled);
    }

    #[tokio::test]
    async fn simple_connect_returns_problem_json_instead_of_spa_fallback_when_no_node_is_usable() {
        let harness = simple_harness(PilotRuntimeSettings::default(), false);
        let router = create_router(test_state(&harness));

        let response = post_json(&router, "/api/pilot/simple/connect", "{}").await;

        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert!(response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/problem+json")));
        let body = response_bytes(response).await;
        let problem: serde_json::Value =
            serde_json::from_slice(&body).expect("error should be problem json");
        assert!(problem["detail"]
            .as_str()
            .expect("problem detail should be text")
            .contains("请先点“刷新”"));
    }
}
