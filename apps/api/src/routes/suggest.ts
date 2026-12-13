import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  suggestRequestSchema,
  type SearchMode,
} from "@domain-idea-agent/schemas";
import type { Env } from "../index.ts";
import type { AppVariables } from "../middleware/auth.ts";
import { isPro, PRO_REQUIRED_BODY } from "../middleware/requirePro.ts";
import { getProvider } from "../core/availability/index.ts";
import { parseBody } from "../lib/validate.ts";
import { errorResponse } from "../lib/errors.ts";
import { verifyTurnstileToken } from "../lib/turnstile.ts";
import { createPipelineDeps, runSuggestPipeline } from "../core/pipeline/run.ts";
import { foldSuggestEvents, encodeNdjsonLine, PipelineError } from "../core/pipeline/events.ts";
import type { PipelineInput } from "../core/pipeline/types.ts";
import type { SuggestEvent } from "../core/pipeline/events.ts";

/**
 * POST /api/suggest + POST /api/suggest/stream (spec §4/§8, amended Jul 18 +
 * M2 Phase 1; T1+P2 refactor).
 *
 * The route is now a THIN transport: auth / Pro gating / Turnstile / body
 * validation live here; every pipeline stage lives in core/pipeline/* and is
 * exercised through runSuggestPipeline, which yields SuggestEvents.
 *
 *   /api/suggest        → folds the event stream into the exact legacy
 *                         SuggestResponse JSON (back-compat for MCP + tests).
 *   /api/suggest/stream → NDJSON, one event per line, flushed per stage so
 *                         the web renders checked rows before enrichment,
 *                         history, and (professional mode) the wider-web
 *                         screen land.
 *
 * Ranking: names with a free TLD first, then by (score - crowdingPenalty).
 * The displayed base score stays pure; crowding only reorders (§8b amendment).
 * Name generation is cached for 24h. Availability and research are always
 * rehydrated through their own shorter caches, and searchId is always fresh.
 */
export const suggestRoute = new Hono<{ Bindings: Env; Variables: AppVariables }>();

type SuggestContext = Context<{ Bindings: Env; Variables: AppVariables }>;

const DEFAULT_TLDS = ["com", "io", "ai", "dev", "app"];

/**
 * M2.1 — normalize the search mode from the request constraints.
 *
 * `searchMode` is the canonical field. The legacy `ownableOnly` boolean is
 * STILL ACCEPTED during the rolling deployment: `true` <=> professional,
 * `false`/absent <=> explore. When both are supplied, `searchMode` wins.
 *
 * Once every web/MCP client has migrated to `searchMode`, `ownableOnly` will
 * be removed; for now both flow into one canonical mode here.
 */
export function normalizeSearchMode(input: {
  searchMode?: SearchMode | undefined;
  ownableOnly?: boolean | undefined;
}): SearchMode {
  if (input.searchMode === "explore" || input.searchMode === "professional") {
    return input.searchMode;
  }
  return input.ownableOnly === true ? "professional" : "explore";
}

/**
 * Shared request guards (validation → Pro gate → Turnstile → misconfig) and
 * PipelineInput assembly. Both transports run the identical sequence so the
 * stream route can never drift from the JSON contract.
 */
async function prepareRequest(
  c: SuggestContext,
): Promise<{ ok: false; response: Response } | { ok: true; input: PipelineInput }> {
  const parsed = await parseBody(c, suggestRequestSchema);
  if (!parsed.ok) {
    return {
      ok: false,
      response: errorResponse(c, "VALIDATION_ERROR", parsed.error, 400),
    };
  }
  const { idea } = parsed.data;
  // zod `.default({})` guarantees this is defined at runtime; the assertion is
  // for TS's exactOptionalPropertyTypes inference of the defaulted optional.
  const constraints = parsed.data.constraints!;
  const tlds = (
    constraints.tlds && constraints.tlds.length ? constraints.tlds : DEFAULT_TLDS
  ).map((t) => t.toLowerCase());

  const mode = normalizeSearchMode({
    searchMode: constraints.searchMode,
    ownableOnly: constraints.ownableOnly,
  });
  const ownableOnly = mode === "professional";

  // M3.5 (decision #8): Professional-ready mode promises a PAID wider-web
  // screen (Brave + AI review, bounded by ADR-9), so it is gated behind a
  // verified Pro tier. Anon and free-tier callers requesting professional
  // mode get 403 `forbidden` — NOT a 429 — so the web state machine can
  // render an upgrade prompt. Explore mode stays free for everyone. This runs
  // BEFORE Turnstile so a non-Pro caller gets the clear `forbidden` signal
  // rather than a TURNSTILE_REQUIRED, and before the BRAVE_API_KEY
  // misconfig check (only Pro callers reach that).
  if (ownableOnly && !isPro(c.get("identity")) && c.env.PRO_GATED !== "false") {
    return { ok: false, response: c.json(PRO_REQUIRED_BODY, 403) };
  }

  // Turnstile is enforced on anonymous /api/suggest by default. The explicit
  // `false` escape hatch is retained for incident response only; normal
  // deployed configuration omits the variable. M3 authenticated API-key
  // callers skip it: a verified Bearer key is itself the abuse bound (rate-
  // limited per key), and MCP tool calls route through here without a browser
  // token. Anonymous callers still MUST pass Turnstile. `!identity` covers
  // both the authMiddleware anon value (null) and the no-middleware case
  // (undefined, used by route-level unit tests).
  const identity = c.get("identity");
  if (c.env.TURNSTILE_ENABLED !== "false" && !identity) {
    const turnstileToken = parsed.data.turnstileToken;
    if (!turnstileToken) {
      return {
        ok: false,
        response: errorResponse(
          c,
          "TURNSTILE_REQUIRED",
          "Complete the security check.",
          403,
        ),
      };
    }
    if (!c.env.TURNSTILE_SECRET) {
      return {
        ok: false,
        response: errorResponse(
          c,
          "SERVICE_MISCONFIGURED",
          "Search security is not configured.",
          503,
        ),
      };
    }
    const clientIp =
      c.req.header("cf-connecting-ip") ??
      c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
    const verified = await verifyTurnstileToken(
      turnstileToken,
      c.env.TURNSTILE_SECRET,
      clientIp,
    );
    if (!verified) {
      return {
        ok: false,
        response: errorResponse(
          c,
          "TURNSTILE_FAILED",
          "Security check failed. Try again.",
          403,
        ),
      };
    }
  }

  // Professional-ready promises a verified wider-web screen, so it must never
  // silently degrade to the cheaper registry-only verdict.
  if (ownableOnly && !c.env.BRAVE_API_KEY) {
    return {
      ok: false,
      response: errorResponse(
        c,
        "SERVICE_MISCONFIGURED",
        "Professional-ready web screening is not configured.",
        503,
      ),
    };
  }

  const input: PipelineInput = {
    idea,
    tlds,
    mode,
    count: constraints.count,
    maxLength: constraints.maxLength,
    allowHyphens: constraints.allowHyphens,
    language: constraints.language,
    endingsPerName: constraints.endingsPerName,
  };
  return { ok: true, input };
}

suggestRoute.post("/api/suggest", async (c) => {
  const prepared = await prepareRequest(c);
  if (!prepared.ok) return prepared.response;

  const deps = createPipelineDeps(c.env, getProvider(c.env));
  try {
    const events: SuggestEvent[] = [];
    for await (const event of runSuggestPipeline(deps, prepared.input)) {
      events.push(event);
    }
    return c.json(foldSuggestEvents(events));
  } catch (e) {
    if (e instanceof PipelineError) {
      return errorResponse(
        c,
        e.code,
        e.message,
        e.status as ContentfulStatusCode,
      );
    }
    throw e;
  }
});

/**
 * P2 — NDJSON progressive stream. Same guards, same pipeline; events are
 * flushed as yielded. Pre-pipeline failures (validation, Turnstile, Pro gate)
 * still return plain JSON with their usual status codes so existing client
 * error handling keeps working; once streaming has begun, failures surface as
 * a final `{type:"error"}` line followed by stream close.
 */
suggestRoute.post("/api/suggest/stream", async (c) => {
  const prepared = await prepareRequest(c);
  if (!prepared.ok) return prepared.response;

  const deps = createPipelineDeps(c.env, getProvider(c.env));
  const gen = runSuggestPipeline(deps, prepared.input);
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    // Pull-based: one event per pull gives natural backpressure — the
    // pipeline pauses between stages if the client stops reading.
    async pull(controller) {
      try {
        const next = await gen.next();
        if (next.done) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(encodeNdjsonLine(next.value) + "\n"));
      } catch (e) {
        // Unexpected pipeline crash mid-stream: emit a terminal error line
        // (if possible) so the client can render a retry state.
        controller.enqueue(
          encoder.encode(
            encodeNdjsonLine({
              type: "error",
              code: "INTERNAL_ERROR",
              message: (e as Error)?.message ?? "unexpected pipeline error",
              status: 500,
            }) + "\n",
          ),
        );
        controller.close();
      }
    },
    cancel() {
      // Client aborted: stop feeding the pipeline so its in-flight work is
      // not held open by a dead stream.
      void gen.return(undefined);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    },
  });
});
