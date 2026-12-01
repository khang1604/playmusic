use std::collections::HashMap;

use crate::protocol::{AppRole, EVENTLINK_PROTOCOL_VERSION};

pub const DEFAULT_EVENTLINK_HOST: &str = "127.0.0.1";
pub const DEFAULT_EVENTLINK_PORT: u16 = 45_720;
pub const DEFAULT_EVENTLINK_WS_PATH: &str = "/ws";
pub const EVENTLINK_MDNS_SERVICE_TYPE: &str = "_eventlink._tcp.local.";

/// Builds a validated `ws://host:port/ws` endpoint URL.
pub fn build_ws_url(host: &str, port: u16) -> String {
    let sanitized_host = host.trim();
    let target_host = if sanitized_host.is_empty() || sanitized_host == "0.0.0.0" {
        DEFAULT_EVENTLINK_HOST
    } else {
        sanitized_host
    };
    format!("ws://{target_host}:{port}{DEFAULT_EVENTLINK_WS_PATH}")
}

/// Returns the default loopback WebSocket endpoint (`ws://127.0.0.1:45720/ws`).
pub fn build_local_ws_url() -> String {
    build_ws_url(DEFAULT_EVENTLINK_HOST, DEFAULT_EVENTLINK_PORT)
}

/// mDNS-SD (`_eventlink._tcp.local.`) service descriptor for LAN auto-discovery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MdnsServiceDescriptor {
    pub service_type: String,
    pub instance_name: String,
    pub host_label: String,
    pub port: u16,
    pub properties: HashMap<String, String>,
}

impl MdnsServiceDescriptor {
    pub fn new(
        peer_id: &str,
        app_name: &str,
        role: AppRole,
        port: u16,
        requires_pin: bool,
    ) -> Self {
        let role_str = match role {
            AppRole::PlayMusic => "playmusic",
            AppRole::LedStage => "ledstage",
            AppRole::StageTimer => "stage_timer",
            AppRole::Generic => "generic",
        };
        let mut properties = HashMap::with_capacity(6);
        properties.insert("peerId".into(), peer_id.to_string());
        properties.insert("appName".into(), app_name.to_string());
        properties.insert("role".into(), role_str.to_string());
        properties.insert("version".into(), EVENTLINK_PROTOCOL_VERSION.to_string());
        properties.insert(
            "requiresPin".into(),
            if requires_pin { "1" } else { "0" }.to_string(),
        );
        properties.insert("path".into(), DEFAULT_EVENTLINK_WS_PATH.to_string());

        Self {
            service_type: EVENTLINK_MDNS_SERVICE_TYPE.to_string(),
            instance_name: format!("{app_name}-{peer_id}"),
            host_label: format!("{role_str}.local."),
            port,
            properties,
        }
    }

    #[cfg(feature = "mdns")]
    pub fn register_daemon(&self) -> Result<mdns_sd::ServiceDaemon, String> {
        let daemon = mdns_sd::ServiceDaemon::new().map_err(|e| e.to_string())?;
        let info = mdns_sd::ServiceInfo::new(
            &self.service_type,
            &self.instance_name,
            &self.host_label,
            "",
            self.port,
            Some(self.properties.clone()),
        )
        .map_err(|e| e.to_string())?;
        daemon.register(info).map_err(|e| e.to_string())?;
        Ok(daemon)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_standard_port_and_mdns_descriptor() {
        assert_eq!(build_local_ws_url(), "ws://127.0.0.1:45720/ws");
        let desc = MdnsServiceDescriptor::new(
            "led-01",
            "LEDStage",
            AppRole::LedStage,
            DEFAULT_EVENTLINK_PORT,
            true,
        );
        assert_eq!(desc.service_type, "_eventlink._tcp.local.");
        assert_eq!(desc.port, 45_720);
        assert_eq!(desc.properties.get("role").map(String::as_str), Some("ledstage"));
        assert_eq!(desc.properties.get("requiresPin").map(String::as_str), Some("1"));
    }
}
