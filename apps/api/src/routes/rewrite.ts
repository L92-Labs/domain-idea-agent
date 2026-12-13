import { Hono } from "hono";
import { rewriteIdeaRequestSchema } from "@domain-idea-agent/schemas";
import type { Env } from "../index.ts";
import { rewriteIdeaBrief } from "../core/namegen.ts";
import { parseBody } from "../lib/validate.ts";
import { errorResponse } from "../lib/errors.ts";

/**
 * POST /api/rewrite — focused "spark" pass for turning a rough idea into a
 * professional naming brief. It intentionally does not run availability,
 * namespace, or web-footprint checks; those stay in /api/suggest.
 */
export const rewriteRoute = new Hono<{ Bindings: Env }>();

rewriteRoute.post("/api/rewrite", async (c) => {
  const parsed = await parseBody(c, rewriteIdeaRequestSchema);
  if (!parsed.ok) return errorResponse(c, "VALIDATION_ERROR", parsed.error, 400);

  const model = c.env.NAMEGEN_MODEL || "@cf/moonshotai/kimi-k2.6";
  try {
    const idea = await rewriteIdeaBrief(c.env.AI, model, parsed.data.idea, c.env.AI_GATEWAY_ID);
    return c.json({ idea });
  } catch (e) {
    return errorResponse(c, "REWRITE_FAILED", (e as Error)?.message ?? "rewrite error", 502);
  }
});
