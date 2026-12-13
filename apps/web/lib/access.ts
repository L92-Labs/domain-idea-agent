"use client";

/**
 * P5 — client side of the email-verified access tier. The token is a
 * stateless HMAC (30 d) presented as `x-access-token`; localStorage is the
 * natural home (the elevation is per-browser, not per-device-synced).
 */

const KEY = "domainagent-access-v1";

export interface StoredAccess {
  email: string;
  accessToken: string;
  savedAt: number;
}

export function readAccess(): StoredAccess | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredAccess;
    if (typeof parsed.accessToken !== "string" || typeof parsed.email !== "string") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function writeAccess(access: StoredAccess): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(access));
  } catch {
    // Storage full / private mode — the tier silently stays off.
  }
}

export function clearAccess(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* noop */
  }
}
