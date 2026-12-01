#!/usr/bin/env node
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import {
  DEFAULT_EVENTLINK_HOST,
  DEFAULT_EVENTLINK_PORT,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  encodeEventLinkFrame,
  MAX_PAYLOAD_BYTES,
  parseEventLinkFrame,
  PinRateLimiter,
} from "../dist/index.js";

function parseCliArgs(argv) {
  let host = DEFAULT_EVENTLINK_HOST;
  let port = DEFAULT_EVENTLINK_PORT;
  let allowLan = false;
  let lanPin;
  let localToken;
  let enforcePinOnLoopback = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--lan") {
      allowLan = true;
      if (host === DEFAULT_EVENTLINK_HOST) {
        host = "0.0.0.0";
      }
    } else if (arg === "--host" && argv[i + 1]) {
      host = argv[i + 1];
      i += 1;
    } else if (arg === "--port" && argv[i + 1]) {
      port = Number.parseInt(argv[i + 1], 10);
      i += 1;
    } else if (arg === "--pin" && argv[i + 1]) {
      lanPin = argv[i + 1];
      enforcePinOnLoopback = true;
      i += 1;
    } else if (arg === "--local-token" && argv[i + 1]) {
      localToken = argv[i + 1];
      i += 1;
    }
  }

  return {
    host,
    port,
    allowLan,
    lanPin,
    localToken,
    enforcePinOnLoopback,
  };
}

/**
 * Starts a standalone EventLink WebSocket relay hub with 64 KiB cap & PIN rate-limiter.
 */
export async function startDevHub(options = {}) {
  const host = options.host ?? DEFAULT_EVENTLINK_HOST;
  const port = options.port ?? DEFAULT_EVENTLINK_PORT;
  const hubPeerId = options.hubPeerId ?? "eventlink-dev-hub";
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const silent = options.silent ?? false;

  const policy = {
    allowLan: Boolean(options.allowLan),
    lanPin: options.lanPin,
    localToken: options.localToken,
    requireLocalToken: Boolean(options.localToken && options.requireLocalToken),
    enforcePinOnLoopback: Boolean(options.enforcePinOnLoopback),
  };

  const rateLimiter = new PinRateLimiter({
    auditSink: (auditEvent) => {
      if (!silent) {
        process.stdout.write(`${JSON.stringify(auditEvent)}\n`);
      }
      if (typeof options.onAudit === "function") {
        options.onAudit(auditEvent);
      }
    },
  });

  const authenticatedPeers = new Map();
  const cachedSnapshots = new Map();

  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      const body = JSON.stringify({
        success: true,
        data: {
          service: "eventlink-dev-hub",
          peers: authenticatedPeers.size,
        },
      });
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(body);
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        success: false,
        error: { code: "NOT_FOUND", message: "Use WebSocket endpoint /ws", details: null },
      }),
    );
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PAYLOAD_BYTES,
  });

  server.on("upgrade", (request, socket, head) => {
    const reqUrl = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    if (reqUrl.pathname !== "/ws" && reqUrl.pathname !== "/") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  });

  wss.on("connection", (ws, request) => {
    const clientIp = request.socket.remoteAddress ?? "unknown";
    let peerSession = null;

    const handshakeTimer = setTimeout(() => {
      if (!peerSession) {
        ws.close(4008, "Handshake timeout");
      }
    }, handshakeTimeoutMs);

    ws.on("message", (rawData, isBinary) => {
      if (isBinary) {
        ws.close(1003, "Text JSON frames required");
        return;
      }

      const rawBytes = Buffer.isBuffer(rawData)
        ? new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength)
        : new Uint8Array(Buffer.from(String(rawData), "utf8"));

      const parsed = parseEventLinkFrame(rawBytes, MAX_PAYLOAD_BYTES);
      if (!parsed.success) {
        if (parsed.error.code === "PAYLOAD_TOO_LARGE") {
          ws.close(1009, "Frame exceeds 64KB limit");
        }
        return;
      }

      const message = parsed.data;
      if (!peerSession) {
        if (message.type !== "hello") {
          const rejectFrame = encodeEventLinkFrame({
            type: "auth_result",
            success: false,
            peerId: hubPeerId,
            message: "Expected 'hello' handshake message first.",
          });
          if (rejectFrame.success) {
            ws.send(rejectFrame.data);
          }
          ws.close(4001, "Expected hello first");
          return;
        }

        const outcome = rateLimiter.verifyHandshake(message, clientIp, policy);
        const authReply = encodeEventLinkFrame({
          type: "auth_result",
          success: outcome.allowed,
          peerId: hubPeerId,
          message: outcome.message,
          retryAfterSeconds: outcome.retryAfterSeconds,
        });
        if (authReply.success) {
          ws.send(authReply.data);
        }

        if (!outcome.allowed) {
          clearTimeout(handshakeTimer);
          ws.close(4003, outcome.reasonCode);
          return;
        }

        clearTimeout(handshakeTimer);
        peerSession = {
          peerId: message.peerId,
          role: message.role,
          appName: message.appName,
        };
        authenticatedPeers.set(ws, peerSession);

        for (const [snapshotType, serializedFrame] of cachedSnapshots.entries()) {
          if (
            (snapshotType === "playmusic.snapshot" && message.role !== "playmusic") ||
            (snapshotType === "ledstage.snapshot" && message.role !== "ledstage") ||
            message.role === "generic" ||
            message.role === "stage_timer"
          ) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(serializedFrame);
            }
          }
        }
        return;
      }

      if (message.type === "hello" || message.type === "auth_result") {
        return;
      }

      const outgoing = encodeEventLinkFrame(message, MAX_PAYLOAD_BYTES);
      if (!outgoing.success) {
        return;
      }

      if (message.type === "playmusic.snapshot" || message.type === "ledstage.snapshot") {
        cachedSnapshots.set(message.type, outgoing.data);
      }

      for (const [peerSocket] of authenticatedPeers.entries()) {
        if (peerSocket !== ws && peerSocket.readyState === WebSocket.OPEN) {
          peerSocket.send(outgoing.data);
        }
      }
    });

    ws.on("close", () => {
      clearTimeout(handshakeTimer);
      const departed = authenticatedPeers.get(ws);
      authenticatedPeers.delete(ws);
      if (!departed) {
        return;
      }

      let remainingWithSameRole = false;
      for (const session of authenticatedPeers.values()) {
        if (session.role === departed.role) {
          remainingWithSameRole = true;
          break;
        }
      }
      if (!remainingWithSameRole) {
        if (departed.role === "playmusic") {
          cachedSnapshots.delete("playmusic.snapshot");
        } else if (departed.role === "ledstage") {
          cachedSnapshots.delete("ledstage.snapshot");
        }
      }
    });

    ws.on("error", () => {
      clearTimeout(handshakeTimer);
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve(undefined);
    });
  });

  const address = server.address();
  const boundPort = typeof address === "object" && address ? address.port : port;

  if (!silent) {
    process.stdout.write(
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        event_type: "hub_listening",
        host,
        port: boundPort,
        ws_url: `ws://${host === "0.0.0.0" ? "127.0.0.1" : host}:${boundPort}/ws`,
        lan_enabled: policy.allowLan,
      })}\n`,
    );
  }

  return {
    port: boundPort,
    host,
    close: () =>
      new Promise((resolve) => {
        for (const client of wss.clients) {
          client.terminate();
        }
        wss.close(() => {
          server.close(() => resolve(undefined));
        });
      }),
  };
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  const cliOptions = parseCliArgs(process.argv.slice(2));
  startDevHub(cliOptions)
    .then((hub) => {
      const shutdown = () => {
        hub.close().then(() => process.exit(0));
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    })
    .catch((err) => {
      process.stderr.write(`Failed to start EventLink dev-hub: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
