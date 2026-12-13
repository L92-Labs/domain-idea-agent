import { Hono } from "hono";
import type { Env } from "../index.ts";
import { getProvider } from "../core/availability/index.ts";

/**
 * GET /healthz — liveness + which availability provider is active.
 * Contract (spec §4): { ok: true, provider: "registrar"|"rdap"|"hybrid" }
 */
export const healthRoute = new Hono<{ Bindings: Env }>();

healthRoute.get("/healthz", (c) => {
  // Constructing the configured provider validates required runtime secrets so a
  // hybrid/Registrar deployment fails closed instead of reporting false health.
  return c.json({ ok: true, provider: getProvider(c.env).name });
});
