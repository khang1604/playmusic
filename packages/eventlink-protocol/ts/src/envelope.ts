import { z } from "zod";
import { MAX_PAYLOAD_BYTES } from "./constants.js";

/**
 * Standard JSend-compatible response envelope shared across EventLink and Tauri IPC.
 */
export interface JSendErrorPayload {
  code: string;
  message: string;
  details: unknown | null;
}

export interface JSendSuccess<T> {
  success: true;
  data: T;
  message?: string;
}

export interface JSendFailure {
  success: false;
  error: JSendErrorPayload;
}

export type JSendResponse<T> = JSendSuccess<T> | JSendFailure;

export const JSendErrorPayloadSchema = z.object({
  code: z.string().min(1).max(64),
  message: z.string().min(1).max(1024),
  details: z.unknown().nullable().default(null),
});

export const JSendFailureSchema = z.object({
  success: z.literal(false),
  error: JSendErrorPayloadSchema,
});

export function createJSendSuccessSchema<T extends z.ZodTypeAny>(dataSchema: T) {
  return z.object({
    success: z.literal(true),
    data: dataSchema,
    message: z.string().max(1024).optional(),
  });
}

export function createJSendResponseSchema<T extends z.ZodTypeAny>(dataSchema: T) {
  return z.discriminatedUnion("success", [
    createJSendSuccessSchema(dataSchema),
    JSendFailureSchema,
  ]);
}

export function successResponse<T>(data: T, message?: string): JSendSuccess<T> {
  if (message !== undefined) {
    return { success: true, data, message };
  }
  return { success: true, data };
}

export function errorResponse(
  code: string,
  message: string,
  details: unknown = null,
): JSendFailure {
  return {
    success: false,
    error: {
      code,
      message,
      details: details ?? null,
    },
  };
}

const sharedTextEncoder = new TextEncoder();

/**
 * Calculates exact UTF-8 byte length across both Browser and Node runtimes.
 */
export function getUtf8ByteLength(payload: string | Uint8Array): number {
  if (payload instanceof Uint8Array) {
    return payload.byteLength;
  }
  return sharedTextEncoder.encode(payload).byteLength;
}

/**
 * Returns true when raw frame UTF-8 byte length does not exceed maxBytes (default 64 KiB).
 */
export function isPayloadWithinLimit(
  payload: string | Uint8Array,
  maxBytes: number = MAX_PAYLOAD_BYTES,
): boolean {
  return getUtf8ByteLength(payload) <= maxBytes;
}

/**
 * Throws a RangeError if raw frame UTF-8 byte length exceeds maxBytes (default 64 KiB).
 */
export function assertPayloadWithinLimit(
  payload: string | Uint8Array,
  maxBytes: number = MAX_PAYLOAD_BYTES,
): void {
  const actualBytes = getUtf8ByteLength(payload);
  if (actualBytes > maxBytes) {
    throw new RangeError(
      `EventLink frame size (${actualBytes} bytes) exceeds maximum limit (${maxBytes} bytes)`,
    );
  }
}
