use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const EVENTLINK_PROTOCOL_VERSION: &str = "1.0.0";
pub const MAX_PAYLOAD_BYTES: usize = 65_536;
pub const MAX_SNAPSHOT_ITEMS: usize = 100;
pub const MAX_CAPABILITIES_COUNT: usize = 64;
pub const MAX_FADE_MS: u32 = 30_000;

#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("Frame size ({actual} bytes) exceeds maximum limit ({max} bytes)")]
    PayloadTooLarge { actual: usize, max: usize },

    #[error("Invalid JSON frame: {0}")]
    InvalidJson(#[from] serde_json::Error),

    #[error("Validation error: {0}")]
    ValidationError(String),

    #[error("WebSocket I/O error: {0}")]
    IoError(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum StageColor {
    #[serde(rename = "slate")]
    Slate,
    #[serde(rename = "blue")]
    Blue,
    #[serde(rename = "emerald")]
    Emerald,
    #[serde(rename = "amber")]
    Amber,
    #[serde(rename = "rose")]
    Rose,
    #[serde(rename = "purple")]
    Purple,
    #[serde(rename = "cyan")]
    Cyan,
    #[serde(rename = "orange")]
    Orange,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AppRole {
    #[serde(rename = "playmusic")]
    PlayMusic,
    #[serde(rename = "ledstage")]
    LedStage,
    #[serde(rename = "stage_timer")]
    StageTimer,
    #[serde(rename = "generic")]
    Generic,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventLinkPeerInfo {
    pub peer_id: String,
    pub app_name: String,
    pub role: AppRole,
    pub version: String,
    pub host: String,
    pub port: u16,
    pub requires_pin: bool,
    pub capabilities: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JSendErrorPayload {
    pub code: String,
    pub message: String,
    pub details: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JSendResponse<T> {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JSendErrorPayload>,
}

impl<T> JSendResponse<T> {
    pub fn ok(data: T, message: Option<String>) -> Self {
        Self {
            success: true,
            data: Some(data),
            message,
            error: None,
        }
    }

    pub fn err(
        code: impl Into<String>,
        message: impl Into<String>,
        details: Option<serde_json::Value>,
    ) -> Self {
        Self {
            success: false,
            data: None,
            message: None,
            error: Some(JSendErrorPayload {
                code: code.into(),
                message: message.into(),
                details,
            }),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DeckPlaybackStatus {
    #[serde(rename = "idle")]
    Idle,
    #[serde(rename = "playing")]
    Playing,
    #[serde(rename = "paused")]
    Paused,
    #[serde(rename = "loading")]
    Loading,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeckSummary {
    pub id: u32,
    pub label: String,
    pub keymap: String,
    pub color: StageColor,
    pub status: DeckPlaybackStatus,
    pub has_audio: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_seconds: Option<f64>,
    pub remaining_seconds: f64,
    pub volume: f64,
    pub is_muted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_pinned: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedCueSummary {
    pub id: String,
    pub index: usize,
    pub title: String,
    pub kind: String,
    pub color: StageColor,
    pub has_audio: bool,
    pub duration_seconds: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum QuickTriggerKind {
    #[serde(rename = "blackout")]
    Blackout,
    #[serde(rename = "logo")]
    Logo,
    #[serde(rename = "loop")]
    Loop,
    #[serde(rename = "freeze")]
    Freeze,
    #[serde(rename = "custom")]
    Custom,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickTriggerSummary {
    pub id: String,
    pub label: String,
    pub kind: QuickTriggerKind,
    pub active: bool,
    pub color: StageColor,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AudioDeckAction {
    #[serde(rename = "play")]
    Play,
    #[serde(rename = "pause")]
    Pause,
    #[serde(rename = "stop")]
    Stop,
    #[serde(rename = "toggle")]
    Toggle,
    #[serde(rename = "restart")]
    Restart,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum LedCueAction {
    #[serde(rename = "go")]
    Go,
    #[serde(rename = "jump")]
    Jump,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum LedTriggerMode {
    #[serde(rename = "activate")]
    Activate,
    #[serde(rename = "deactivate")]
    Deactivate,
    #[serde(rename = "toggle")]
    Toggle,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum EventLinkMessage {
    #[serde(rename = "hello", rename_all = "camelCase")]
    Hello {
        peer_id: String,
        app_name: String,
        role: AppRole,
        version: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        token: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pin: Option<String>,
        #[serde(default)]
        capabilities: Vec<String>,
    },

    #[serde(rename = "auth_result", rename_all = "camelCase")]
    AuthResult {
        success: bool,
        peer_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        retry_after_seconds: Option<u64>,
    },

    #[serde(rename = "playmusic.snapshot", rename_all = "camelCase")]
    PlayMusicSnapshot {
        event_name: String,
        master_volume: f64,
        duck_ratio: f64,
        decks: Vec<DeckSummary>,
    },

    #[serde(rename = "ledstage.snapshot", rename_all = "camelCase")]
    LedStageSnapshot {
        show_name: String,
        output_active: bool,
        #[serde(default)]
        live_cue_id: Option<String>,
        #[serde(default)]
        next_cue_id: Option<String>,
        #[serde(default)]
        live_cue_title: Option<String>,
        #[serde(default)]
        remaining_seconds: f64,
        is_blackout: bool,
        is_logo_active: bool,
        overlay_visible: bool,
        cues: Vec<LedCueSummary>,
        triggers: Vec<QuickTriggerSummary>,
    },

    #[serde(rename = "audio.deck.command", rename_all = "camelCase")]
    AudioDeckCommand {
        action: AudioDeckAction,
        slot_id: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        fade_ms: Option<u32>,
    },

    #[serde(rename = "audio.duck.command", rename_all = "camelCase")]
    AudioDuckCommand {
        active: bool,
        ratio: f64,
        fade_ms: u32,
    },

    #[serde(rename = "audio.panic.command", rename_all = "camelCase")]
    AudioPanicCommand {
        #[serde(skip_serializing_if = "Option::is_none")]
        fade_ms: Option<u32>,
    },

    #[serde(rename = "led.cue.command", rename_all = "camelCase")]
    LedCueCommand {
        action: LedCueAction,
        #[serde(skip_serializing_if = "Option::is_none")]
        cue_id: Option<String>,
    },

    #[serde(rename = "led.trigger.command", rename_all = "camelCase")]
    LedTriggerCommand {
        trigger_id: String,
        mode: LedTriggerMode,
    },

    #[serde(rename = "led.blackout.command", rename_all = "camelCase")]
    LedBlackoutCommand {
        active: bool,
    },
}

impl EventLinkMessage {
    pub fn validate(&self) -> Result<(), ProtocolError> {
        match self {
            Self::Hello {
                peer_id,
                app_name,
                version,
                capabilities,
                ..
            } => {
                if peer_id.is_empty() || app_name.is_empty() || version.is_empty() {
                    return Err(ProtocolError::ValidationError(
                        "hello requires non-empty peerId, appName, and version".into(),
                    ));
                }
                if capabilities.len() > MAX_CAPABILITIES_COUNT {
                    return Err(ProtocolError::ValidationError(
                        "capabilities count exceeds maximum bound".into(),
                    ));
                }
            }
            Self::PlayMusicSnapshot {
                master_volume,
                duck_ratio,
                decks,
                ..
            } => {
                if !(0.0..=2.0).contains(master_volume) {
                    return Err(ProtocolError::ValidationError(
                        "masterVolume out of bounds [0.0, 2.0]".into(),
                    ));
                }
                if !(0.0..=1.0).contains(duck_ratio) {
                    return Err(ProtocolError::ValidationError(
                        "duckRatio out of bounds [0.0, 1.0]".into(),
                    ));
                }
                if decks.len() > MAX_SNAPSHOT_ITEMS {
                    return Err(ProtocolError::ValidationError(
                        "decks exceeds max snapshot limit (100)".into(),
                    ));
                }
            }
            Self::LedStageSnapshot { cues, triggers, .. } => {
                if cues.len() > MAX_SNAPSHOT_ITEMS || triggers.len() > MAX_SNAPSHOT_ITEMS {
                    return Err(ProtocolError::ValidationError(
                        "cues or triggers exceeds max snapshot limit (100)".into(),
                    ));
                }
            }
            Self::AudioDeckCommand {
                slot_id, fade_ms, ..
            } => {
                if *slot_id == 0 {
                    return Err(ProtocolError::ValidationError(
                        "slotId must be >= 1".into(),
                    ));
                }
                if fade_ms.unwrap_or(0) > MAX_FADE_MS {
                    return Err(ProtocolError::ValidationError(
                        "fadeMs exceeds maximum bound".into(),
                    ));
                }
            }
            Self::AudioDuckCommand { ratio, fade_ms, .. } => {
                if !(0.0..=1.0).contains(ratio) || *fade_ms > MAX_FADE_MS {
                    return Err(ProtocolError::ValidationError(
                        "audio.duck.command ratio or fadeMs out of bounds".into(),
                    ));
                }
            }
            Self::AudioPanicCommand { fade_ms } => {
                if fade_ms.unwrap_or(0) > MAX_FADE_MS {
                    return Err(ProtocolError::ValidationError(
                        "fadeMs exceeds maximum bound".into(),
                    ));
                }
            }
            Self::LedCueCommand { action, cue_id } => {
                if *action == LedCueAction::Jump
                    && cue_id.as_deref().unwrap_or_default().is_empty()
                {
                    return Err(ProtocolError::ValidationError(
                        "cueId is required when action is 'jump'".into(),
                    ));
                }
            }
            Self::LedTriggerCommand { trigger_id, .. } => {
                if trigger_id.is_empty() {
                    return Err(ProtocolError::ValidationError(
                        "triggerId must not be empty".into(),
                    ));
                }
            }
            Self::AuthResult { peer_id, .. } => {
                if peer_id.is_empty() {
                    return Err(ProtocolError::ValidationError(
                        "auth_result peerId must not be empty".into(),
                    ));
                }
            }
            Self::LedBlackoutCommand { .. } => {}
        }
        Ok(())
    }
}

pub fn decode_eventlink_frame(raw: &[u8]) -> Result<EventLinkMessage, ProtocolError> {
    if raw.len() > MAX_PAYLOAD_BYTES {
        return Err(ProtocolError::PayloadTooLarge {
            actual: raw.len(),
            max: MAX_PAYLOAD_BYTES,
        });
    }
    let message: EventLinkMessage = serde_json::from_slice(raw)?;
    message.validate()?;
    Ok(message)
}

pub fn encode_eventlink_frame(message: &EventLinkMessage) -> Result<String, ProtocolError> {
    message.validate()?;
    let serialized = serde_json::to_string(message)?;
    if serialized.len() > MAX_PAYLOAD_BYTES {
        return Err(ProtocolError::PayloadTooLarge {
            actual: serialized.len(),
            max: MAX_PAYLOAD_BYTES,
        });
    }
    Ok(serialized)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_camel_case_messages_matching_ts_schema() {
        let msg = EventLinkMessage::AudioDuckCommand {
            active: true,
            ratio: 0.15,
            fade_ms: 800,
        };
        let json = encode_eventlink_frame(&msg).expect("serialize");
        assert!(json.contains("\"type\":\"audio.duck.command\""));
        assert!(json.contains("\"fadeMs\":800"));

        let decoded = decode_eventlink_frame(json.as_bytes()).expect("deserialize");
        assert_eq!(decoded, msg);
    }

    #[test]
    fn rejects_payload_exceeding_64kb_limit() {
        let oversized = vec![b'a'; MAX_PAYLOAD_BYTES + 1];
        let err = decode_eventlink_frame(&oversized).expect_err("must reject >64KB");
        assert!(matches!(err, ProtocolError::PayloadTooLarge { .. }));
    }

    #[test]
    fn rejects_jump_command_without_cue_id() {
        let raw = br#"{"type":"led.cue.command","action":"jump"}"#;
        let err = decode_eventlink_frame(raw).expect_err("must reject missing cueId");
        assert!(matches!(err, ProtocolError::ValidationError(_)));
    }

    #[test]
    fn supports_restart_action_and_backward_compatible_duration_seconds() {
        let restart_cmd = EventLinkMessage::AudioDeckCommand {
            action: AudioDeckAction::Restart,
            slot_id: 3,
            fade_ms: Some(0),
        };
        let encoded = encode_eventlink_frame(&restart_cmd).expect("encode restart");
        assert!(encoded.contains("\"action\":\"restart\""));
        let decoded = decode_eventlink_frame(encoded.as_bytes()).expect("decode restart");
        assert_eq!(decoded, restart_cmd);

        let legacy_deck_json = br#"{"id":1,"label":"Beat","keymap":"1","color":"blue","status":"playing","hasAudio":true,"remainingSeconds":90.0,"volume":1.0,"isMuted":false}"#;
        let legacy_deck: DeckSummary = serde_json::from_slice(legacy_deck_json).expect("legacy");
        assert_eq!(legacy_deck.duration_seconds, None);

        let with_duration_json = br#"{"id":1,"label":"Beat","keymap":"1","color":"blue","status":"playing","hasAudio":true,"durationSeconds":180.0,"remainingSeconds":90.0,"volume":1.0,"isMuted":false}"#;
        let with_duration: DeckSummary = serde_json::from_slice(with_duration_json).expect("duration");
        assert_eq!(with_duration.duration_seconds, Some(180.0));
    }
}
