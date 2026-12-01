import {
  BASE_BACKOFF_SECONDS,
  MAX_BACKOFF_SECONDS,
  MAX_PIN_FAILURES,
  PIN_RATE_WINDOW_MS,
} from "./constants.js";
import type { HelloMessage } from "./messages.js";

const MAX_TRACKED_CLIENT_IPS = 4096;
const encoder = new TextEncoder();

export type SecurityAuditStatus = "success" | "denied" | "locked";

/**
 * Structured UTC ISO-8601 security audit record (never contains plaintext PIN/tokens).
 */
export interface SecurityAuditEvent {
  timestamp: string;
  event_type:
    | "auth_success"
    | "auth_failed"
    | "auth_lockout"
    | "auth_rate_limited"
    | "lan_access_denied";
  user_id: string;
  client_ip: string;
  status: SecurityAuditStatus;
  reason?: string;
  retry_after_seconds?: number;
}

export type SecurityAuditSink = (event: SecurityAuditEvent) => void;

export interface EventLinkAuthPolicy {
  allowLan: boolean;
  lanPin?: string;
  localToken?: string;
  requireLocalToken?: boolean;
  enforcePinOnLoopback?: boolean;
}

export interface AuthVerificationOutcome {
  allowed: boolean;
  reasonCode: string;
  message: string;
  retryAfterSeconds?: number;
}

interface ClientFailureRecord {
  failureTimestampsMs: number[];
  blockedUntilMs: number;
  lastTouchedMs: number;
}

export interface PinRateLimiterOptions {
  maxFailures?: number;
  windowMs?: number;
  baseBackoffSeconds?: number;
  maxBackoffSeconds?: number;
  now?: () => number;
  auditSink?: SecurityAuditSink;
}

/**
 * Constant-time UTF-8 string comparison without leaking candidate length.
 */
export function timingSafeEqualStrings(candidate: string, expected: string): boolean {
  const candidateBytes = encoder.encode(candidate);
  const expectedBytes = encoder.encode(expected);
  const maxLength = Math.max(candidateBytes.byteLength, expectedBytes.byteLength, 1);

  let diff = candidateBytes.byteLength ^ expectedBytes.byteLength;
  for (let i = 0; i < maxLength; i += 1) {
    const left = candidateBytes[i] ?? 0;
    const right = expectedBytes[i] ?? 0;
    diff |= left ^ right;
  }
  return diff === 0 && expectedBytes.byteLength > 0;
}

/**
 * Checks whether a normalized socket remote address belongs to local loopback.
 */
export function isLoopbackAddress(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase();
  if (ip === "127.0.0.1" || ip === "::1" || ip === "localhost" || ip === "::ffff:127.0.0.1") {
    return true;
  }
  if (ip.startsWith("127.")) {
    return true;
  }
  if (ip.startsWith("::ffff:127.")) {
    return true;
  }
  return false;
}

/**
 * Enforces max 5 failed PIN/token attempts per 15-minute window per IP with exponential backoff.
 */
export class PinRateLimiter {
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly baseBackoffSeconds: number;
  private readonly maxBackoffSeconds: number;
  private readonly now: () => number;
  private readonly auditSink?: SecurityAuditSink;
  private readonly records = new Map<string, ClientFailureRecord>();

  public constructor(options: PinRateLimiterOptions = {}) {
    this.maxFailures = options.maxFailures ?? MAX_PIN_FAILURES;
    this.windowMs = options.windowMs ?? PIN_RATE_WINDOW_MS;
    this.baseBackoffSeconds = options.baseBackoffSeconds ?? BASE_BACKOFF_SECONDS;
    this.maxBackoffSeconds = options.maxBackoffSeconds ?? MAX_BACKOFF_SECONDS;
    this.now = options.now ?? (() => Date.now());
    this.auditSink = options.auditSink;
  }

  public getRetryAfterSeconds(clientIp: string): number {
    const nowMs = this.now();
    const record = this.pruneAndGet(clientIp, nowMs);
    if (!record) {
      return 0;
    }
    if (record.blockedUntilMs > nowMs) {
      return Math.max(1, Math.ceil((record.blockedUntilMs - nowMs) / 1000));
    }
    if (record.failureTimestampsMs.length >= this.maxFailures) {
      const oldestMs = record.failureTimestampsMs[0] ?? nowMs;
      const unlockMs = oldestMs + this.windowMs;
      if (unlockMs > nowMs) {
        return Math.max(1, Math.ceil((unlockMs - nowMs) / 1000));
      }
    }
    return 0;
  }

  public recordFailure(clientIp: string, peerId: string, reason: string): number {
    const nowMs = this.now();
    this.evictIfFull(nowMs);
    const existing = this.pruneAndGet(clientIp, nowMs) ?? {
      failureTimestampsMs: [],
      blockedUntilMs: 0,
      lastTouchedMs: nowMs,
    };

    existing.failureTimestampsMs.push(nowMs);
    existing.lastTouchedMs = nowMs;

    const failCount = existing.failureTimestampsMs.length;
    const expSeconds = Math.min(
      this.maxBackoffSeconds,
      this.baseBackoffSeconds * 2 ** Math.max(0, failCount - 1),
    );

    if (failCount >= this.maxFailures) {
      const oldestMs = existing.failureTimestampsMs[0] ?? nowMs;
      const windowUnlockMs = oldestMs + this.windowMs;
      existing.blockedUntilMs = Math.max(windowUnlockMs, nowMs + this.maxBackoffSeconds * 1000);
    } else {
      existing.blockedUntilMs = nowMs + expSeconds * 1000;
    }

    this.records.set(clientIp, existing);
    const retryAfterSeconds = Math.max(1, Math.ceil((existing.blockedUntilMs - nowMs) / 1000));

    this.emitAudit({
      timestamp: new Date(nowMs).toISOString(),
      event_type: failCount >= this.maxFailures ? "auth_lockout" : "auth_failed",
      user_id: peerId,
      client_ip: clientIp,
      status: failCount >= this.maxFailures ? "locked" : "denied",
      reason,
      retry_after_seconds: retryAfterSeconds,
    });

    return retryAfterSeconds;
  }

  public resetClient(clientIp: string): void {
    this.records.delete(clientIp);
  }

  public verifyHandshake(
    hello: HelloMessage,
     rawClientIp: string,
    policy: EventLinkAuthPolicy,
  ): AuthVerificationOutcome {
    const clientIp = rawClientIp.trim() || "unknown";
    const retryAfter = this.getRetryAfterSeconds(clientIp);
    if (retryAfter > 0) {
      this.emitAudit({
        timestamp: new Date(this.now()).toISOString(),
        event_type: "auth_rate_limited",
        user_id: hello.peerId,
        client_ip: clientIp,
        status: "locked",
        reason: "RATE_LIMIT_ACTIVE",
        retry_after_seconds: retryAfter,
      });
      return {
        allowed: false,
        reasonCode: "RATE_LIMITED",
        message: `Too many failed authentication attempts. Retry after ${retryAfter}s.`,
        retryAfterSeconds: retryAfter,
      };
    }

    if (isLoopbackAddress(clientIp)) {
      return this.verifyLoopbackHandshake(hello, clientIp, policy);
    }
    return this.verifyLanHandshake(hello, clientIp, policy);
  }

  private verifyLoopbackHandshake(
    hello: HelloMessage,
    clientIp: string,
    policy: EventLinkAuthPolicy,
  ): AuthVerificationOutcome {
    if (policy.localToken && hello.token && timingSafeEqualStrings(hello.token, policy.localToken)) {
      return this.approveHandshake(hello.peerId, clientIp);
    }

    if (policy.requireLocalToken && policy.localToken) {
      const retry = this.recordFailure(clientIp, hello.peerId, "INVALID_LOCAL_TOKEN");
      return {
        allowed: false,
        reasonCode: "INVALID_TOKEN",
        message: "Valid local session token is required.",
        retryAfterSeconds: retry,
      };
    }

    if (policy.enforcePinOnLoopback || (policy.lanPin && hello.pin !== undefined && hello.pin.length > 0)) {
      if (!policy.lanPin || !timingSafeEqualStrings(hello.pin ?? "", policy.lanPin)) {
        const retry = this.recordFailure(clientIp, hello.peerId, "INVALID_PIN");
        return {
          allowed: false,
          reasonCode: "INVALID_PIN",
          message: "Invalid EventLink PIN.",
          retryAfterSeconds: retry,
        };
      }
    }

    return this.approveHandshake(hello.peerId, clientIp);
  }

  private verifyLanHandshake(
    hello: HelloMessage,
    clientIp: string,
    policy: EventLinkAuthPolicy,
  ): AuthVerificationOutcome {
    if (!policy.allowLan || !policy.lanPin) {
      this.emitAudit({
        timestamp: new Date(this.now()).toISOString(),
        event_type: "lan_access_denied",
        user_id: hello.peerId,
        client_ip: clientIp,
        status: "denied",
        reason: !policy.allowLan ? "LAN_DISABLED" : "LAN_PIN_NOT_CONFIGURED",
      });
      return {
        allowed: false,
        reasonCode: "LAN_ACCESS_DENIED",
        message: "LAN connections are disabled or PIN is not configured on host.",
      };
    }

    if (!hello.pin || !timingSafeEqualStrings(hello.pin, policy.lanPin)) {
      const retry = this.recordFailure(clientIp, hello.peerId, "INVALID_LAN_PIN");
      return {
        allowed: false,
        reasonCode: "INVALID_PIN",
        message: "Invalid EventLink LAN PIN.",
        retryAfterSeconds: retry,
      };
    }

    return this.approveHandshake(hello.peerId, clientIp);
  }

  private approveHandshake(peerId: string, clientIp: string): AuthVerificationOutcome {
    this.resetClient(clientIp);
    this.emitAudit({
      timestamp: new Date(this.now()).toISOString(),
      event_type: "auth_success",
      user_id: peerId,
      client_ip: clientIp,
      status: "success",
    });
    return {
      allowed: true,
      reasonCode: "OK",
      message: "Authenticated",
    };
  }

  private pruneAndGet(clientIp: string, nowMs: number): ClientFailureRecord | undefined {
    const record = this.records.get(clientIp);
    if (!record) {
      return undefined;
    }
    const cutoffMs = nowMs - this.windowMs;
    record.failureTimestampsMs = record.failureTimestampsMs.filter((ts) => ts > cutoffMs);
    if (record.failureTimestampsMs.length === 0 && record.blockedUntilMs <= nowMs) {
      this.records.delete(clientIp);
      return undefined;
    }
    return record;
  }

  private evictIfFull(nowMs: number): void {
    if (this.records.size < MAX_TRACKED_CLIENT_IPS) {
      return;
    }
    let oldestKey: string | undefined;
    let oldestTouch = Number.POSITIVE_INFINITY;
    for (const [ip, rec] of this.records.entries()) {
      if (rec.blockedUntilMs <= nowMs && rec.failureTimestampsMs.length === 0) {
        this.records.delete(ip);
        continue;
      }
      if (rec.lastTouchedMs < oldestTouch) {
        oldestTouch = rec.lastTouchedMs;
        oldestKey = ip;
      }
    }
    if (this.records.size >= MAX_TRACKED_CLIENT_IPS && oldestKey) {
      this.records.delete(oldestKey);
    }
  }

  private emitAudit(event: SecurityAuditEvent): void {
    if (this.auditSink) {
      this.auditSink(event);
    }
  }
}
