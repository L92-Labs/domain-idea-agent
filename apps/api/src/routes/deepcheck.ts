import { Hono } from "hono";
import { deepcheckRequestSchema } from "@domain-idea-agent/schemas";
import type { Env } from "../index.ts";
import { braveSearch } from "../core/enrich/web.ts";
import { reviewWebSearchWithAi } from "../core/enrich/web-analysis.ts";
import { parseBody } from "../lib/validate.ts";
import { errorResponse } from "../lib/errors.ts";

/**
 * POST /api/deepcheck (§8b v2) — on-demand live web search for ONE name.
 * Rate-limited (paid calls). web=null when BRAVE_API_KEY is unset or Brave errors.
 */
export const deepcheckRoute = new Hono<{ Bindings: Env }>();

deepcheckRoute.post("/api/deepcheck", async (c) => {
  const parsed = await parseBody(c, deepcheckRequestSchema);
  if (!parsed.ok) return errorResponse(c, "VALIDATION_ERROR", parsed.error, 400);

  const search = await braveSearch(parsed.data.name, c.env.BRAVE_API_KEY);
  const web = search
    ? await reviewWebSearchWithAi(
        c.env.AI,
        c.env.WEB_ANALYSIS_MODEL || c.env.NAMEGEN_MODEL || "@cf/moonshotai/kimi-k2.6",
        parsed.data.name,
        search,
        c.env.AI_GATEWAY_ID,
      )
    : null;
  return c.json({ name: parsed.data.name, web });
});
