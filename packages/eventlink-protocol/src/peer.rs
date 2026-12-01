use std::collections::HashMap;
use std::io::ErrorKind;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, mpsc, watch};
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::{accept_async_with_config, connect_async_with_config};

use crate::auth::{AuthPolicy, PinRateLimiter};
use crate::discovery::{build_ws_url, DEFAULT_EVENTLINK_HOST, DEFAULT_EVENTLINK_PORT};
use crate::protocol::{
    decode_eventlink_frame, encode_eventlink_frame, AppRole, EventLinkMessage, ProtocolError,
    EVENTLINK_PROTOCOL_VERSION, MAX_PAYLOAD_BYTES,
};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const RECONNECT_DELAY: Duration = Duration::from_millis(1200);
const CHANNEL_CAPACITY: usize = 128;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeerMode {
    Disconnected,
    Hub,
    Client,
}

#[derive(Debug, Clone)]
pub struct EventLinkPeerConfig {
    pub peer_id: String,
    pub app_name: String,
    pub role: AppRole,
    pub version: String,
    pub capabilities: Vec<String>,
    pub bind_host: String,
    pub connect_host: String,
    pub port: u16,
    pub client_pin: Option<String>,
    pub client_token: Option<String>,
    pub auth_policy: AuthPolicy,
}

impl EventLinkPeerConfig {
    pub fn new(peer_id: impl Into<String>, app_name: impl Into<String>, role: AppRole) -> Self {
        Self {
            peer_id: peer_id.into(),
            app_name: app_name.into(),
            role,
            version: EVENTLINK_PROTOCOL_VERSION.to_string(),
            capabilities: Vec::new(),
            bind_host: DEFAULT_EVENTLINK_HOST.to_string(),
            connect_host: DEFAULT_EVENTLINK_HOST.to_string(),
            port: DEFAULT_EVENTLINK_PORT,
            client_pin: None,
            client_token: None,
            auth_policy: AuthPolicy::default(),
        }
    }
}

struct ConnectedClientEntry {
    role: AppRole,
    tx: mpsc::Sender<String>,
}

struct HubSharedState {
    config: EventLinkPeerConfig,
    limiter: Mutex<PinRateLimiter>,
    clients: Mutex<HashMap<u64, ConnectedClientEntry>>,
    cached_snapshots: Mutex<HashMap<&'static str, String>>,
    next_conn_id: AtomicU64,
    inbound_tx: broadcast::Sender<EventLinkMessage>,
}

fn ws_transport_config() -> WebSocketConfig {
    let mut cfg = WebSocketConfig::default();
    cfg.max_message_size = Some(MAX_PAYLOAD_BYTES);
    cfg.max_frame_size = Some(MAX_PAYLOAD_BYTES);
    cfg
}

pub struct EventLinkPeer {
    peer_id: String,
    mode: Arc<RwLock<PeerMode>>,
    inbound_tx: broadcast::Sender<EventLinkMessage>,
    outbound_tx: broadcast::Sender<String>,
    shutdown_tx: watch::Sender<bool>,
}

impl EventLinkPeer {
    /// Spawns the auto-hub-or-client EventLink supervisor inside the current Tokio runtime.
    pub fn spawn(config: EventLinkPeerConfig) -> Self {
        let (inbound_tx, _) = broadcast::channel(CHANNEL_CAPACITY);
        let (outbound_tx, _) = broadcast::channel(CHANNEL_CAPACITY);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let mode = Arc::new(RwLock::new(PeerMode::Disconnected));

        let peer_id = config.peer_id.clone();
        let mode_clone = Arc::clone(&mode);
        let in_tx = inbound_tx.clone();
        let out_tx = outbound_tx.clone();

        tokio::spawn(async move {
            run_supervisor(config, mode_clone, in_tx, out_tx, shutdown_rx).await;
        });

        Self {
            peer_id,
            mode,
            inbound_tx,
            outbound_tx,
            shutdown_tx,
        }
    }

    pub async fn start(config: EventLinkPeerConfig) -> Result<Self, ProtocolError> {
        Ok(Self::spawn(config))
    }

    pub fn peer_id(&self) -> &str {
        &self.peer_id
    }

    pub fn mode(&self) -> PeerMode {
        self.mode.read().map(|g| *g).unwrap_or(PeerMode::Disconnected)
    }

    pub fn subscribe(&self) -> broadcast::Receiver<EventLinkMessage> {
        self.inbound_tx.subscribe()
    }

    pub fn send(&self, message: &EventLinkMessage) -> Result<(), ProtocolError> {
        let serialized = encode_eventlink_frame(message)?;
        let _ = self.outbound_tx.send(serialized);
        Ok(())
    }

    pub fn shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
    }
}

async fn run_supervisor(
    config: EventLinkPeerConfig,
    mode: Arc<RwLock<PeerMode>>,
    inbound_tx: broadcast::Sender<EventLinkMessage>,
    outbound_tx: broadcast::Sender<String>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    loop {
        if *shutdown_rx.borrow() {
            set_mode(&mode, PeerMode::Disconnected);
            return;
        }

        let bind_addr = format!("{}:{}", config.bind_host, config.port);
        match TcpListener::bind(&bind_addr).await {
            Ok(listener) => {
                set_mode(&mode, PeerMode::Hub);
                run_hub_loop(
                    listener,
                    config.clone(),
                    inbound_tx.clone(),
                    outbound_tx.subscribe(),
                    &mut shutdown_rx,
                )
                .await;
                return;
            }
            Err(err) if err.kind() == ErrorKind::AddrInUse => {
                set_mode(&mode, PeerMode::Client);
                run_client_session(
                    &config,
                    &inbound_tx,
                    outbound_tx.subscribe(),
                    &mut shutdown_rx,
                )
                .await;
            }
            Err(_) => {
                set_mode(&mode, PeerMode::Disconnected);
            }
        }

        tokio::select! {
            _ = tokio::time::sleep(RECONNECT_DELAY) => {}
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    set_mode(&mode, PeerMode::Disconnected);
                    return;
                }
            }
        }
    }
}

fn set_mode(mode: &Arc<RwLock<PeerMode>>, next: PeerMode) {
    if let Ok(mut guard) = mode.write() {
        *guard = next;
    }
}

async fn run_hub_loop(
    listener: TcpListener,
    config: EventLinkPeerConfig,
    inbound_tx: broadcast::Sender<EventLinkMessage>,
    mut local_out_rx: broadcast::Receiver<String>,
    shutdown_rx: &mut watch::Receiver<bool>,
) {
    let hub = Arc::new(HubSharedState {
        config,
        limiter: Mutex::new(PinRateLimiter::new()),
        clients: Mutex::new(HashMap::new()),
        cached_snapshots: Mutex::new(HashMap::new()),
        next_conn_id: AtomicU64::new(1),
        inbound_tx,
    });

    loop {
        tokio::select! {
            accepted = listener.accept() => {
                if let Ok((stream, remote_addr)) = accepted {
                    let hub_ref = Arc::clone(&hub);
                    tokio::spawn(async move {
                        handle_hub_connection(stream, remote_addr, hub_ref).await;
                    });
                }
            }
            local_frame = local_out_rx.recv() => {
                if let Ok(serialized) = local_frame {
                    cache_if_snapshot(&hub, &serialized);
                    fanout_from_hub(&hub, None, &serialized);
                }
            }
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    return;
                }
            }
        }
    }
}

async fn handle_hub_connection(
    stream: TcpStream,
    remote_addr: SocketAddr,
    hub: Arc<HubSharedState>,
) {
    let Ok(ws_stream) = accept_async_with_config(stream, Some(ws_transport_config())).await else {
        return;
    };
    let (mut ws_sink, mut ws_source) = ws_stream.split();

    let Ok(Some(Ok(WsMessage::Text(first_text)))) = timeout(HANDSHAKE_TIMEOUT, ws_source.next()).await else {
        return;
    };
    let Ok(hello_msg) = decode_eventlink_frame(first_text.as_str().as_bytes()) else {
        return;
    };
    let EventLinkMessage::Hello { role, .. } = &hello_msg else {
        return;
    };
    let peer_role = *role;

    let client_ip = remote_addr.ip().to_string();
    let outcome = {
        let mut limiter = hub.limiter.lock().unwrap_or_else(|e| e.into_inner());
        limiter.verify_hello(&hello_msg, &client_ip, &hub.config.auth_policy)
    };

    let auth_reply = EventLinkMessage::AuthResult {
        success: outcome.allowed,
        peer_id: hub.config.peer_id.clone(),
        message: Some(outcome.message),
        retry_after_seconds: outcome.retry_after_seconds,
    };
    if let Ok(encoded_reply) = encode_eventlink_frame(&auth_reply) {
        if ws_sink.send(WsMessage::Text(encoded_reply.into())).await.is_err() {
            return;
        }
    }
    if !outcome.allowed {
        let _ = ws_sink.close().await;
        return;
    }

    let conn_id = hub.next_conn_id.fetch_add(1, Ordering::Relaxed);
    let (client_tx, mut client_rx) = mpsc::channel::<String>(64);
    {
        let mut clients = hub.clients.lock().unwrap_or_else(|e| e.into_inner());
        clients.insert(
            conn_id,
            ConnectedClientEntry {
                role: peer_role,
                tx: client_tx,
            },
        );
    }

    let initial_snapshots: Vec<String> = {
        let snaps = hub.cached_snapshots.lock().unwrap_or_else(|e| e.into_inner());
        snaps.values().cloned().collect()
    };
    for snap in initial_snapshots {
        if ws_sink.send(WsMessage::Text(snap.into())).await.is_err() {
            remove_hub_client(&hub, conn_id);
            return;
        }
    }

    loop {
        tokio::select! {
            maybe_out = client_rx.recv() => {
                let Some(frame) = maybe_out else { break; };
                if ws_sink.send(WsMessage::Text(frame.into())).await.is_err() {
                    break;
                }
            }
            maybe_in = ws_source.next() => {
                let Some(Ok(ws_msg)) = maybe_in else { break; };
                let WsMessage::Text(text) = ws_msg else {
                    if matches!(ws_msg, WsMessage::Close(_)) { break; }
                    continue;
                };
                let Ok(parsed) = decode_eventlink_frame(text.as_str().as_bytes()) else {
                    continue;
                };
                if matches!(parsed, EventLinkMessage::Hello { .. } | EventLinkMessage::AuthResult { .. }) {
                    continue;
                }
                if let Ok(reencoded) = encode_eventlink_frame(&parsed) {
                    cache_if_snapshot(&hub, &reencoded);
                    fanout_from_hub(&hub, Some(conn_id), &reencoded);
                }
                let _ = hub.inbound_tx.send(parsed);
            }
        }
    }

    remove_hub_client(&hub, conn_id);
}

fn cache_if_snapshot(hub: &HubSharedState, serialized: &str) {
    let Ok(msg) = decode_eventlink_frame(serialized.as_bytes()) else {
        return;
    };
    let key = match msg {
        EventLinkMessage::PlayMusicSnapshot { .. } => Some("playmusic.snapshot"),
        EventLinkMessage::LedStageSnapshot { .. } => Some("ledstage.snapshot"),
        _ => None,
    };
    if let Some(k) = key {
        let mut snaps = hub.cached_snapshots.lock().unwrap_or_else(|e| e.into_inner());
        snaps.insert(k, serialized.to_string());
    }
}

fn fanout_from_hub(hub: &HubSharedState, exclude_id: Option<u64>, serialized: &str) {
    let targets: Vec<mpsc::Sender<String>> = {
        let clients = hub.clients.lock().unwrap_or_else(|e| e.into_inner());
        clients
            .iter()
            .filter(|(cid, _)| Some(**cid) != exclude_id)
            .map(|(_, entry)| entry.tx.clone())
            .collect()
    };
    for tx in targets {
        let _ = tx.try_send(serialized.to_string());
    }
}

fn remove_hub_client(hub: &HubSharedState, conn_id: u64) {
    let departed_role = {
        let mut clients = hub.clients.lock().unwrap_or_else(|e| e.into_inner());
        let removed = clients.remove(&conn_id);
        removed.and_then(|entry| {
            let still_present = clients.values().any(|c| c.role == entry.role);
            if still_present {
                None
            } else {
                Some(entry.role)
            }
        })
    };
    if let Some(role) = departed_role {
        let mut snaps = hub.cached_snapshots.lock().unwrap_or_else(|e| e.into_inner());
        match role {
            AppRole::PlayMusic => {
                snaps.remove("playmusic.snapshot");
            }
            AppRole::LedStage => {
                snaps.remove("ledstage.snapshot");
            }
            AppRole::StageTimer | AppRole::Generic => {}
        }
    }
}

async fn run_client_session(
    config: &EventLinkPeerConfig,
    inbound_tx: &broadcast::Sender<EventLinkMessage>,
    mut local_out_rx: broadcast::Receiver<String>,
    shutdown_rx: &mut watch::Receiver<bool>,
) {
    let url = build_ws_url(&config.connect_host, config.port);
    let Ok((ws_stream, _)) =
        connect_async_with_config(url.as_str(), Some(ws_transport_config()), false).await
    else {
        return;
    };
    let (mut ws_sink, mut ws_source) = ws_stream.split();

    let hello = EventLinkMessage::Hello {
        peer_id: config.peer_id.clone(),
        app_name: config.app_name.clone(),
        role: config.role,
        version: config.version.clone(),
        token: config.client_token.clone(),
        pin: config.client_pin.clone(),
        capabilities: config.capabilities.clone(),
    };
    let Ok(hello_frame) = encode_eventlink_frame(&hello) else {
        return;
    };
    if ws_sink.send(WsMessage::Text(hello_frame.into())).await.is_err() {
        return;
    }

    let Ok(Some(Ok(WsMessage::Text(auth_text)))) = timeout(HANDSHAKE_TIMEOUT, ws_source.next()).await else {
        return;
    };
    let Ok(EventLinkMessage::AuthResult { success: true, .. }) =
        decode_eventlink_frame(auth_text.as_str().as_bytes())
    else {
        return;
    };

    loop {
        tokio::select! {
            out_res = local_out_rx.recv() => {
                let Ok(serialized) = out_res else { break; };
                if ws_sink.send(WsMessage::Text(serialized.into())).await.is_err() {
                    break;
                }
            }
            in_res = ws_source.next() => {
                let Some(Ok(ws_msg)) = in_res else { break; };
                let WsMessage::Text(text) = ws_msg else {
                    if matches!(ws_msg, WsMessage::Close(_)) { break; }
                    continue;
                };
                if let Ok(parsed) = decode_eventlink_frame(text.as_str().as_bytes()) {
                    let _ = inbound_tx.send(parsed);
                }
            }
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    let _ = ws_sink.close().await;
                    break;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn auto_hub_and_client_relay_messages_end_to_end() {
        let probe = TcpListener::bind("127.0.0.1:0").await.expect("bind ephemeral");
        let port = probe.local_addr().expect("addr").port();
        drop(probe);

        let mut cfg_a = EventLinkPeerConfig::new("pm-1", "PlayMusic", AppRole::PlayMusic);
        cfg_a.port = port;
        let peer_a = EventLinkPeer::spawn(cfg_a);

        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(peer_a.mode(), PeerMode::Hub);

        let mut cfg_b = EventLinkPeerConfig::new("led-1", "LEDStage", AppRole::LedStage);
        cfg_b.port = port;
        let peer_b = EventLinkPeer::spawn(cfg_b);
        let mut rx_a = peer_a.subscribe();

        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(peer_b.mode(), PeerMode::Client);

        let cmd = EventLinkMessage::AudioDuckCommand {
            active: true,
            ratio: 0.15,
            fade_ms: 600,
        };
        peer_b.send(&cmd).expect("send duck");

        let received = timeout(Duration::from_secs(2), rx_a.recv())
            .await
            .expect("timeout")
            .expect("msg");
        assert_eq!(received, cmd);

        peer_b.shutdown();
        peer_a.shutdown();
    }
}
