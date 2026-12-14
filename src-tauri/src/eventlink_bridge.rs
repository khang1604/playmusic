use std::sync::Mutex;

use eventlink_rs::{
    generate_local_token, AppRole, AuthPolicy, EventLinkMessage, EventLinkPeer,
    EventLinkPeerConfig, JSendResponse, PeerMode, DEFAULT_EVENTLINK_HOST, DEFAULT_EVENTLINK_PORT,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tokio::sync::broadcast::error::RecvError;

pub const EVENTLINK_TAURI_EVENT: &str = "eventlink://message";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventLinkBridgeConfig {
    pub enabled: bool,
    pub mode: String,
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub pin: Option<String>,
}

impl Default for EventLinkBridgeConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            mode: "local".to_string(),
            host: DEFAULT_EVENTLINK_HOST.to_string(),
            port: DEFAULT_EVENTLINK_PORT,
            pin: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventLinkBridgeStatus {
    pub enabled: bool,
    pub peer_mode: String,
    pub host: String,
    pub port: u16,
}

struct ActiveEventLinkRuntime {
    peer: EventLinkPeer,
    config: EventLinkBridgeConfig,
    forwarder_handle: tauri::async_runtime::JoinHandle<()>,
}

impl ActiveEventLinkRuntime {
    fn stop(self) {
        self.peer.shutdown();
        self.forwarder_handle.abort();
    }
}

pub struct EventLinkBridgeState {
    inner: Mutex<Option<ActiveEventLinkRuntime>>,
}

impl EventLinkBridgeState {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }
}

impl Default for EventLinkBridgeState {
    fn default() -> Self {
        Self::new()
    }
}

fn sanitize_host(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return DEFAULT_EVENTLINK_HOST.to_string();
    }

    let without_scheme = if let Some((scheme, rest)) = trimmed.split_once("://") {
        match scheme.to_ascii_lowercase().as_str() {
            "ws" | "wss" | "http" | "https" => rest,
            _ => return DEFAULT_EVENTLINK_HOST.to_string(),
        }
    } else {
        trimmed
    };

    let host_part = without_scheme.split('/').next().unwrap_or_default();
    let without_port = host_part.split(':').next().unwrap_or_default().trim();

    if without_port.is_empty()
        || !without_port
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
    {
        DEFAULT_EVENTLINK_HOST.to_string()
    } else {
        without_port.to_string()
    }
}

fn format_peer_mode(mode: PeerMode) -> &'static str {
    match mode {
        PeerMode::Disconnected => "disconnected",
        PeerMode::Hub => "hub",
        PeerMode::Client => "client",
    }
}

pub fn build_peer_config(config: &EventLinkBridgeConfig) -> EventLinkPeerConfig {
    let token_suffix = generate_local_token();
    let short_id = token_suffix.get(..8).unwrap_or("desktop");
    let peer_id = format!("playmusic-{}", short_id);

    let mut peer_cfg = EventLinkPeerConfig::new(peer_id, "PlayMusic Pro", AppRole::PlayMusic);
    peer_cfg.capabilities = vec![
        "audio.decks".to_string(),
        "audio.duck".to_string(),
        "audio.panic".to_string(),
    ];
    peer_cfg.port = if config.port == 0 {
        DEFAULT_EVENTLINK_PORT
    } else {
        config.port
    };

    let clean_pin = config
        .pin
        .as_ref()
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty());

    if config.mode == "lan" {
        let target_host = sanitize_host(&config.host);
        peer_cfg.connect_host = target_host.clone();
        peer_cfg.bind_host = if target_host == "0.0.0.0" {
            "0.0.0.0".to_string()
        } else {
            DEFAULT_EVENTLINK_HOST.to_string()
        };
        peer_cfg.client_pin = clean_pin.clone();
        peer_cfg.auth_policy = AuthPolicy {
            allow_lan: clean_pin.is_some(),
            lan_pin: clean_pin,
            ..AuthPolicy::default()
        };
    } else {
        peer_cfg.bind_host = DEFAULT_EVENTLINK_HOST.to_string();
        peer_cfg.connect_host = DEFAULT_EVENTLINK_HOST.to_string();
        peer_cfg.client_pin = None;
        peer_cfg.auth_policy = AuthPolicy::default();
    }

    peer_cfg
}

pub fn start_or_reconfigure_bridge(
    app: &AppHandle,
    state: &EventLinkBridgeState,
    config: EventLinkBridgeConfig,
) -> EventLinkBridgeStatus {
    let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(previous) = guard.take() {
        previous.stop();
    }

    let safe_port = if config.port == 0 {
        DEFAULT_EVENTLINK_PORT
    } else {
        config.port
    };
    let safe_host = if config.mode == "lan" {
        sanitize_host(&config.host)
    } else {
        DEFAULT_EVENTLINK_HOST.to_string()
    };

    if !config.enabled {
        return EventLinkBridgeStatus {
            enabled: false,
            peer_mode: "disconnected".to_string(),
            host: safe_host,
            port: safe_port,
        };
    }

    let peer_cfg = build_peer_config(&config);
    let peer = EventLinkPeer::spawn(peer_cfg);
    let mut rx = peer.subscribe();
    let app_handle = app.clone();

    let forwarder_handle = tauri::async_runtime::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(message) => {
                    let _ = app_handle.emit(EVENTLINK_TAURI_EVENT, &message);
                }
                Err(RecvError::Lagged(_)) => continue,
                Err(RecvError::Closed) => break,
            }
        }
    });

    let current_mode = format_peer_mode(peer.mode()).to_string();
    *guard = Some(ActiveEventLinkRuntime {
        peer,
        config: EventLinkBridgeConfig {
            host: safe_host.clone(),
            port: safe_port,
            ..config
        },
        forwarder_handle,
    });

    EventLinkBridgeStatus {
        enabled: true,
        peer_mode: current_mode,
        host: safe_host,
        port: safe_port,
    }
}

#[tauri::command]
pub async fn configure_eventlink(
    app: AppHandle,
    state: State<'_, EventLinkBridgeState>,
    config: EventLinkBridgeConfig,
) -> Result<JSendResponse<EventLinkBridgeStatus>, String> {
    let status = start_or_reconfigure_bridge(&app, &state, config);
    Ok(JSendResponse::ok(status, None))
}

#[tauri::command]
pub async fn send_eventlink_message(
    state: State<'_, EventLinkBridgeState>,
    message: EventLinkMessage,
) -> Result<JSendResponse<bool>, String> {
    let guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
    let Some(active) = guard.as_ref() else {
        return Ok(JSendResponse::err(
            "EVENTLINK_NOT_CONNECTED",
            "EventLink bridge is currently disabled or uninitialized",
            None,
        ));
    };

    match active.peer.send(&message) {
        Ok(()) => Ok(JSendResponse::ok(true, None)),
        Err(err) => Ok(JSendResponse::err(
            "EVENTLINK_SEND_FAILED",
            err.to_string(),
            None,
        )),
    }
}

#[tauri::command]
pub fn get_eventlink_status(
    state: State<'_, EventLinkBridgeState>,
) -> Result<JSendResponse<EventLinkBridgeStatus>, String> {
    let guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(active) = guard.as_ref() {
        Ok(JSendResponse::ok(
            EventLinkBridgeStatus {
                enabled: active.config.enabled,
                peer_mode: format_peer_mode(active.peer.mode()).to_string(),
                host: active.config.host.clone(),
                port: active.config.port,
            },
            None,
        ))
    } else {
        Ok(JSendResponse::ok(
            EventLinkBridgeStatus {
                enabled: false,
                peer_mode: "disconnected".to_string(),
                host: DEFAULT_EVENTLINK_HOST.to_string(),
                port: DEFAULT_EVENTLINK_PORT,
            },
            None,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_hosts_safely() {
        assert_eq!(sanitize_host("ws://192.168.1.25:45720/ws"), "192.168.1.25");
        assert_eq!(sanitize_host("  stage-led.local  "), "stage-led.local");
        assert_eq!(sanitize_host("file:///etc/passwd"), "127.0.0.1");
        assert_eq!(sanitize_host(""), "127.0.0.1");
    }

    #[test]
    fn builds_local_and_lan_peer_configs() {
        let local_cfg = build_peer_config(&EventLinkBridgeConfig::default());
        assert_eq!(local_cfg.role, AppRole::PlayMusic);
        assert_eq!(local_cfg.bind_host, "127.0.0.1");
        assert_eq!(local_cfg.connect_host, "127.0.0.1");
        assert!(!local_cfg.auth_policy.allow_lan);

        let lan_cfg = build_peer_config(&EventLinkBridgeConfig {
            enabled: true,
            mode: "lan".to_string(),
            host: "192.168.1.88".to_string(),
            port: 45720,
            pin: Some("246810".to_string()),
        });
        assert_eq!(lan_cfg.connect_host, "192.168.1.88");
        assert_eq!(lan_cfg.client_pin.as_deref(), Some("246810"));
        assert!(lan_cfg.auth_policy.allow_lan);
    }
}
