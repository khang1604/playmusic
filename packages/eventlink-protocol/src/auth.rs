use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::protocol::EventLinkMessage;

pub const MAX_PIN_FAILURES: usize = 5;
pub const PIN_WINDOW_SECS: u64 = 15 * 60;
pub const BASE_BACKOFF_SECS: u64 = 2;
pub const MAX_BACKOFF_SECS: u64 = 900;
const MAX_TRACKED_IPS: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuditStatus {
    Success,
    Denied,
    Locked,
}

/// Structured UTC ISO-8601 JSON security audit log (never logs plaintext PINs or tokens).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecurityAuditEvent {
    pub timestamp: String,
    pub event_type: String,
    pub user_id: String,
    pub client_ip: String,
    pub status: AuditStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_seconds: Option<u64>,
}

#[derive(Debug, Clone, Default)]
pub struct AuthPolicy {
    pub allow_lan: bool,
    pub lan_pin: Option<String>,
    pub local_token: Option<String>,
    pub require_local_token: bool,
    pub enforce_pin_on_loopback: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthOutcome {
    pub allowed: bool,
    pub reason_code: &'static str,
    pub message: String,
    pub retry_after_seconds: Option<u64>,
}

#[derive(Debug, Clone)]
struct FailureRecord {
    failure_timestamps_ms: Vec<u128>,
    blocked_until_ms: u128,
    last_touched_ms: u128,
}

pub type AuditCallback = Arc<dyn Fn(&SecurityAuditEvent) + Send + Sync>;

/// Generates a 256-bit cryptographically random hex token for loopback sessions.
pub fn generate_local_token() -> String {
    let mut bytes = [0u8; 32];
    if getrandom::getrandom(&mut bytes).is_err() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(1);
        for (idx, b) in bytes.iter_mut().enumerate() {
            *b = ((nanos >> ((idx % 16) * 8)) & 0xff) as u8 ^ (idx as u8).wrapping_mul(37);
        }
    }
    let mut hex = String::with_capacity(64);
    for byte in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

/// Formats epoch milliseconds into an exact UTC ISO-8601 string (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
pub fn format_utc_iso8601(epoch_millis: u128) -> String {
    let days = (epoch_millis / 86_400_000) as i64;
    let ms_of_day = (epoch_millis % 86_400_000) as u64;

    let z = days + 719_468;
    let era = (if z >= 0 { z } else { z - 146_096 }) / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if month <= 2 { 1 } else { 0 };

    let hour = (ms_of_day / 3_600_000) % 24;
    let minute = (ms_of_day / 60_000) % 60;
    let second = (ms_of_day / 1_000) % 60;
    let millis = ms_of_day % 1_000;

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Constant-time string comparison without leaking candidate length.
pub fn timing_safe_eq(candidate: &str, expected: &str) -> bool {
    let left = candidate.as_bytes();
    let right = expected.as_bytes();
    let max_len = left.len().max(right.len()).max(1);

    let mut diff = left.len() ^ right.len();
    for idx in 0..max_len {
        let a = left.get(idx).copied().unwrap_or(0);
        let b = right.get(idx).copied().unwrap_or(0);
        diff |= usize::from(a ^ b);
    }
    diff == 0 && !right.is_empty()
}

/// Checks whether an IP string resolves to a loopback address (`127.0.0.0/8`, `::1`, or IPv4-mapped loopback).
pub fn is_loopback_ip(raw_ip: &str) -> bool {
    let trimmed = raw_ip.trim();
    if trimmed.eq_ignore_ascii_case("localhost") {
        return true;
    }
    if let Ok(addr) = trimmed.parse::<IpAddr>() {
        return match addr {
            IpAddr::V4(v4) => v4.is_loopback(),
            IpAddr::V6(v6) => {
                v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
            }
        };
    }
    false
}

fn system_now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

pub struct PinRateLimiter {
    records: HashMap<String, FailureRecord>,
    now_fn: Box<dyn Fn() -> u128 + Send + Sync>,
    audit_sink: Option<AuditCallback>,
}

impl Default for PinRateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl PinRateLimiter {
    pub fn new() -> Self {
        Self {
            records: HashMap::new(),
            now_fn: Box::new(system_now_ms),
            audit_sink: Some(Arc::new(|ev: &SecurityAuditEvent| {
                if let Ok(line) = serde_json::to_string(ev) {
                    eprintln!("{line}");
                }
            })),
        }
    }

    pub fn with_clock_and_sink(
        now_fn: Box<dyn Fn() -> u128 + Send + Sync>,
        audit_sink: Option<AuditCallback>,
    ) -> Self {
        Self {
            records: HashMap::new(),
            now_fn,
            audit_sink,
        }
    }

    pub fn retry_after_seconds(&mut self, client_ip: &str) -> u64 {
        let now_ms = (self.now_fn)();
        self.prune_entry(client_ip, now_ms);
        let Some(rec) = self.records.get(client_ip) else {
            return 0;
        };
        if rec.blocked_until_ms > now_ms {
            return ((rec.blocked_until_ms - now_ms).div_ceil(1000)) as u64;
        }
        if rec.failure_timestamps_ms.len() >= MAX_PIN_FAILURES {
            let oldest = rec.failure_timestamps_ms.first().copied().unwrap_or(now_ms);
            let unlock_ms = oldest + u128::from(PIN_WINDOW_SECS) * 1000;
            if unlock_ms > now_ms {
                return ((unlock_ms - now_ms).div_ceil(1000)) as u64;
            }
        }
        0
    }

    pub fn verify_hello(
        &mut self,
        hello: &EventLinkMessage,
        raw_ip: &str,
        policy: &AuthPolicy,
    ) -> AuthOutcome {
        let EventLinkMessage::Hello {
            peer_id,
            token,
            pin,
            ..
        } = hello
        else {
            return AuthOutcome {
                allowed: false,
                reason_code: "EXPECTED_HELLO",
                message: "First frame must be 'hello'".into(),
                retry_after_seconds: None,
            };
        };

        let client_ip = if raw_ip.trim().is_empty() {
            "unknown"
        } else {
            raw_ip.trim()
        };

        let active_wait = self.retry_after_seconds(client_ip);
        if active_wait > 0 {
            self.emit_audit(
                "auth_rate_limited",
                peer_id,
                client_ip,
                AuditStatus::Locked,
                Some("RATE_LIMIT_ACTIVE"),
                Some(active_wait),
            );
            return AuthOutcome {
                allowed: false,
                reason_code: "RATE_LIMITED",
                message: format!("Too many failed attempts. Retry after {active_wait}s."),
                retry_after_seconds: Some(active_wait),
            };
        }

        if is_loopback_ip(client_ip) {
            return self.verify_loopback(peer_id, token.as_deref(), pin.as_deref(), client_ip, policy);
        }
        self.verify_lan(peer_id, pin.as_deref(), client_ip, policy)
    }

    fn verify_loopback(
        &mut self,
        peer_id: &str,
        token: Option<&str>,
        pin: Option<&str>,
        client_ip: &str,
        policy: &AuthPolicy,
    ) -> AuthOutcome {
        if let (Some(expected_tok), Some(candidate_tok)) = (policy.local_token.as_deref(), token) {
            if timing_safe_eq(candidate_tok, expected_tok) {
                return self.approve(peer_id, client_ip);
            }
        }

        if policy.require_local_token && policy.local_token.is_some() {
            let retry = self.record_failure(client_ip, peer_id, "INVALID_LOCAL_TOKEN");
            return AuthOutcome {
                allowed: false,
                reason_code: "INVALID_TOKEN",
                message: "Valid local session token required.".into(),
                retry_after_seconds: Some(retry),
            };
        }

        let explicit_non_empty_pin = pin.is_some_and(|p| !p.is_empty());
        if policy.enforce_pin_on_loopback || (policy.lan_pin.is_some() && explicit_non_empty_pin) {
            let valid_pin = policy
                .lan_pin
                .as_deref()
                .is_some_and(|expected| timing_safe_eq(pin.unwrap_or_default(), expected));
            if !valid_pin {
                let retry = self.record_failure(client_ip, peer_id, "INVALID_PIN");
                return AuthOutcome {
                    allowed: false,
                    reason_code: "INVALID_PIN",
                    message: "Invalid EventLink PIN.".into(),
                    retry_after_seconds: Some(retry),
                };
            }
        }

        self.approve(peer_id, client_ip)
    }

    fn verify_lan(
        &mut self,
        peer_id: &str,
        pin: Option<&str>,
        client_ip: &str,
        policy: &AuthPolicy,
    ) -> AuthOutcome {
        let Some(expected_pin) = policy.lan_pin.as_deref().filter(|_| policy.allow_lan) else {
            let reason = if !policy.allow_lan {
                "LAN_DISABLED"
            } else {
                "LAN_PIN_NOT_CONFIGURED"
            };
            self.emit_audit(
                "lan_access_denied",
                peer_id,
                client_ip,
                AuditStatus::Denied,
                Some(reason),
                None,
            );
            return AuthOutcome {
                allowed: false,
                reason_code: "LAN_ACCESS_DENIED",
                message: "LAN sync is disabled or PIN is not configured.".into(),
                retry_after_seconds: None,
            };
        };

        if !pin.is_some_and(|candidate| timing_safe_eq(candidate, expected_pin)) {
            let retry = self.record_failure(client_ip, peer_id, "INVALID_LAN_PIN");
            return AuthOutcome {
                allowed: false,
                reason_code: "INVALID_PIN",
                message: "Invalid EventLink LAN PIN.".into(),
                retry_after_seconds: Some(retry),
            };
        }

        self.approve(peer_id, client_ip)
    }

    fn approve(&mut self, peer_id: &str, client_ip: &str) -> AuthOutcome {
        self.records.remove(client_ip);
        self.emit_audit("auth_success", peer_id, client_ip, AuditStatus::Success, None, None);
        AuthOutcome {
            allowed: true,
            reason_code: "OK",
            message: "Authenticated".into(),
            retry_after_seconds: None,
        }
    }

    fn record_failure(&mut self, client_ip: &str, peer_id: &str, reason: &str) -> u64 {
        let now_ms = (self.now_fn)();
        self.evict_if_full(now_ms);
        self.prune_entry(client_ip, now_ms);

        let entry = self
            .records
            .entry(client_ip.to_string())
            .or_insert_with(|| FailureRecord {
                failure_timestamps_ms: Vec::new(),
                blocked_until_ms: 0,
                last_touched_ms: now_ms,
            });
        entry.failure_timestamps_ms.push(now_ms);
        entry.last_touched_ms = now_ms;

        let count = entry.failure_timestamps_ms.len();
        let shift = (count.saturating_sub(1)).min(10) as u32;
        let exp_secs = (BASE_BACKOFF_SECS.saturating_mul(1u64 << shift)).min(MAX_BACKOFF_SECS);

        if count >= MAX_PIN_FAILURES {
            let oldest = entry.failure_timestamps_ms.first().copied().unwrap_or(now_ms);
            let window_unlock = oldest + u128::from(PIN_WINDOW_SECS) * 1000;
            let max_backoff_unlock = now_ms + u128::from(MAX_BACKOFF_SECS) * 1000;
            entry.blocked_until_ms = window_unlock.max(max_backoff_unlock);
        } else {
            entry.blocked_until_ms = now_ms + u128::from(exp_secs) * 1000;
        }

        let retry_secs = ((entry.blocked_until_ms - now_ms).div_ceil(1000)).max(1) as u64;
        let (ev_type, status) = if count >= MAX_PIN_FAILURES {
            ("auth_lockout", AuditStatus::Locked)
        } else {
            ("auth_failed", AuditStatus::Denied)
        };
        self.emit_audit(ev_type, peer_id, client_ip, status, Some(reason), Some(retry_secs));
        retry_secs
    }

    fn prune_entry(&mut self, client_ip: &str, now_ms: u128) {
        let window_ms = u128::from(PIN_WINDOW_SECS) * 1000;
        let mut remove = false;
        if let Some(rec) = self.records.get_mut(client_ip) {
            let cutoff = now_ms.saturating_sub(window_ms);
            rec.failure_timestamps_ms.retain(|&ts| ts > cutoff);
            if rec.failure_timestamps_ms.is_empty() && rec.blocked_until_ms <= now_ms {
                remove = true;
            }
        }
        if remove {
            self.records.remove(client_ip);
        }
    }

    fn evict_if_full(&mut self, now_ms: u128) {
        if self.records.len() < MAX_TRACKED_IPS {
            return;
        }
        self.records
            .retain(|_, rec| !rec.failure_timestamps_ms.is_empty() || rec.blocked_until_ms > now_ms);
        if self.records.len() >= MAX_TRACKED_IPS {
            if let Some(oldest_ip) = self
                .records
                .iter()
                .min_by_key(|(_, rec)| rec.last_touched_ms)
                .map(|(ip, _)| ip.clone())
            {
                self.records.remove(&oldest_ip);
            }
        }
    }

    fn emit_audit(
        &self,
        event_type: &str,
        user_id: &str,
        client_ip: &str,
        status: AuditStatus,
        reason: Option<&str>,
        retry_after_seconds: Option<u64>,
    ) {
        let Some(sink) = &self.audit_sink else {
            return;
        };
        let event = SecurityAuditEvent {
            timestamp: format_utc_iso8601((self.now_fn)()),
            event_type: event_type.to_string(),
            user_id: user_id.to_string(),
            client_ip: client_ip.to_string(),
            status,
            reason: reason.map(ToString::to_string),
            retry_after_seconds,
        };
        sink(&event);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;

    use super::*;
    use crate::protocol::AppRole;

    #[test]
    fn formats_epoch_to_iso8601_utc_accurately() {
        assert_eq!(format_utc_iso8601(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            format_utc_iso8601(1_795_953_600_123),
            "2026-11-29T12:00:00.123Z"
        );
    }

    #[test]
    fn enforces_five_failures_lockout_and_never_logs_plaintext_pin() {
        let clock = Arc::new(AtomicU64::new(1_795_953_600_000));
        let clock_reader = Arc::clone(&clock);
        let logs: Arc<Mutex<Vec<SecurityAuditEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let logs_writer = Arc::clone(&logs);

        let mut limiter = PinRateLimiter::with_clock_and_sink(
            Box::new(move || u128::from(clock_reader.load(Ordering::SeqCst))),
            Some(Arc::new(move |ev| {
                logs_writer.lock().expect("lock").push(ev.clone());
            })),
        );

        let policy = AuthPolicy {
            allow_lan: true,
            lan_pin: Some("739184".into()),
            ..AuthPolicy::default()
        };
        let bad_hello = EventLinkMessage::Hello {
            peer_id: "led-lan-1".into(),
            app_name: "LEDStage".into(),
            role: AppRole::LedStage,
            version: "1.0.0".into(),
            token: None,
            pin: Some("000000".into()),
            capabilities: vec![],
        };

        let mut retries = Vec::new();
        for idx in 0..5 {
            let res = limiter.verify_hello(&bad_hello, "192.168.1.50", &policy);
            assert!(!res.allowed);
            let wait = res.retry_after_seconds.unwrap_or(0);
            retries.push(wait);
            if idx < 4 {
                clock.fetch_add(wait * 1000 + 10, Ordering::SeqCst);
            }
        }

        assert_eq!(&retries[..4], &[2, 4, 8, 16]);
        assert!(retries[4] >= 900);

        let good_hello = EventLinkMessage::Hello {
            peer_id: "led-lan-1".into(),
            app_name: "LEDStage".into(),
            role: AppRole::LedStage,
            version: "1.0.0".into(),
            token: None,
            pin: Some("739184".into()),
            capabilities: vec![],
        };

        let still_locked = limiter.verify_hello(&good_hello, "192.168.1.50", &policy);
        assert!(!still_locked.allowed);

        clock.fetch_add(901_000, Ordering::SeqCst);
        let unlocked = limiter.verify_hello(&good_hello, "192.168.1.50", &policy);
        assert!(unlocked.allowed);

        let serialized_logs = serde_json::to_string(&*logs.lock().expect("lock")).expect("json");
        assert!(!serialized_logs.contains("739184"));
        assert!(!serialized_logs.contains("000000"));
    }
}
