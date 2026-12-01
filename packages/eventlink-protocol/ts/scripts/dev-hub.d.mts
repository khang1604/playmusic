import type { SecurityAuditEvent } from "../dist/index.js";

export interface DevHubOptions {
  host?: string;
  port?: number;
  hubPeerId?: string;
  handshakeTimeoutMs?: number;
  allowLan?: boolean;
  lanPin?: string;
  localToken?: string;
  requireLocalToken?: boolean;
  enforcePinOnLoopback?: boolean;
  silent?: boolean;
  onAudit?: (event: SecurityAuditEvent) => void;
}

export interface RunningDevHub {
  readonly port: number;
  readonly host: string;
  close(): Promise<void>;
}

export function startDevHub(options?: DevHubOptions): Promise<RunningDevHub>;
