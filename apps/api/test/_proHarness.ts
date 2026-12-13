import { Hono } from "hono";
import type { Env } from "../src/index.ts";
import type { AppVariables } from "../src/middleware/auth.ts";
import { suggestRoute } from "../src/routes/suggest.ts";

/**
 * M3.5 test harness: wrap suggestRoute with a stub that sets `identity` to a
 * verified Pro caller BEFORE the route handler runs.
 *
 * Why this exists: Professional-ready mode is now Pro-gated (decision #8), and
 * the M2 professional-mode tests exercise the route directly via
 * `suggestRoute.request(...)` — which, unlike the real Worker, does NOT mount
 * authMiddleware, so `c.get('identity')` would be undefined and the gate would
 * (correctly) 403. To keep those tests focused on professional-mode LOGIC
 * (caps, verdicts, findMore) rather than re-testing auth, they route through
 * this Pro-identity wrapper.
 *
 * The stub is a deliberate test-only seam: in production, identity is resolved
 * from a Bearer key + D1 by authMiddleware. Here there is no D1 in the mocked
 * env, so we set the context directly. The userId is fixed and inert — nothing
 * reads it except the rate-limit bucket key, which these tests never exhaust.
 *
 * File name starts with `_` and has no `.test.` segment, so vitest's default
 * include pattern (which matches files ending in `.test.ts` / `.spec.ts`) does
 * NOT pick it up as a test file.
 */

let cached:
  | Hono<{ Bindings: Env; Variables: AppVariables }>
  | null = null;

export function proSuggestApp(): Hono<{ Bindings: Env; Variables: AppVariables }> {
  if (!cached) {
    const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();
    app.use("/api/*", async (c, next) => {
      c.set("identity", { userId: "u_pro_test", tier: "pro" });
      await next();
    });
    app.route("/", suggestRoute);
    cached = app;
  }
  return cached;
}
