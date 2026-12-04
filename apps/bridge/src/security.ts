import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { FIXED_EXTENSION_ID } from "@issue-advisor/shared";

export interface SecurityOptions {
  port: number;
  token: string;
  nativeToken?: string;
  allowedOrigins?: string[];
}

export function getAllowedOrigins(extra?: string[]): Set<string> {
  const set = new Set<string>([`chrome-extension://${FIXED_EXTENSION_ID}`]);
  if (extra) {
    for (const o of extra) {
      if (o.trim()) set.add(o.trim());
    }
  }
  return set;
}

export function timingSafeTokenEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export interface AuthCheckResult {
  ok: boolean;
  statusCode?: number;
  code?: string;
  message?: string;
  corsOrigin?: string;
}

/**
 * Validates:
 * 1. Host strictly equals `127.0.0.1:<port>` (blocks DNS rebinding and localhost mismatch).
 * 2. When Origin header is present (including `Origin: null`), it MUST match the fixed extension ID.
 * 3. Authorization Bearer token (unless skipToken is true for /api/ping).
 */
export function validateRequestSecurity(
  req: IncomingMessage,
  opts: SecurityOptions,
  skipToken = false,
): AuthCheckResult {
  const host = (req.headers.host ?? "").trim().toLowerCase();
  const expectedHost = `127.0.0.1:${opts.port}`;
  if (host !== expectedHost) {
    return {
      ok: false,
      statusCode: 403,
      code: "invalid_host",
      message: `Invalid Host header: expected ${expectedHost}`,
    };
  }

  const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : undefined;
  const allowedOrigins = getAllowedOrigins(opts.allowedOrigins);
  if (origin !== undefined) {
    if (!allowedOrigins.has(origin)) {
      return {
        ok: false,
        statusCode: 403,
        code: "invalid_origin",
        message: `Origin not allowed: ${origin}`,
      };
    }
  }

  if (skipToken) {
    return { ok: true, corsOrigin: origin };
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return {
      ok: false,
      statusCode: 401,
      code: "unauthorized",
      message: "Missing or invalid Authorization Bearer token",
      corsOrigin: origin,
    };
  }

  const provided = authHeader.slice("Bearer ".length).trim();
  if (!timingSafeTokenEqual(opts.token, provided) &&
      !(opts.nativeToken && timingSafeTokenEqual(opts.nativeToken, provided))) {
    return {
      ok: false,
      statusCode: 401,
      code: "unauthorized",
      message: "Invalid pairing token",
      corsOrigin: origin,
    };
  }

  return { ok: true, corsOrigin: origin };
}

export function applyCorsHeaders(res: ServerResponse, origin?: string): void {
  if (!origin) return;
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
}
