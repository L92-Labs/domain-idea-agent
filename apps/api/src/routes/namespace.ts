import { Hono } from "hono";
import { namespaceRequestSchema, type NamespaceResponse } from "@domain-idea-agent/schemas";
import type { Env } from "../index.ts";
import { parseBody } from "../lib/validate.ts";
import { errorResponse } from "../lib/errors.ts";
import { resolveSources } from "../core/enrich/ecosystem.ts";
import { checkNamespaceCached, type NamespaceProbeEnv } from "../core/enrich/namespace.ts";

/**
 * §8b POST /api/namespace (also MCP check_namespace).
 *   req: { name, ecosystem?, sources? }
 *   res: { name, namespaces: { source: avail }, checkedAt }
 *
 * Resolves the source set via the ecosystem map (sources[] wins, then ecosystem,
 * then the default set), runs cache-first namespace probes, and returns the
 * combined result. Failures degrade to "unknown" — the route never 5xxs because
 * of a flaky upstream.
 */
export const namespaceRoute = new Hono<{ Bindings: Env }>();

namespaceRoute.post("/api/namespace", async (c) => {
  const parsed = await parseBody(c, namespaceRequestSchema);
  if (!parsed.ok) return errorResponse(c, "VALIDATION_ERROR", parsed.error, 400);

  const { name, ecosystem, sources } = parsed.data;
  const resolved = resolveSources({ ecosystem, sources });
  const lower = name.toLowerCase();

  // Optional operator secrets, read defensively so a stale Env type without
  // the fields does not break compilation here. Avoid passing an explicit
  // `undefined` so exactOptionalPropertyTypes stays happy.
  //   GITHUB_TOKEN — github checks 60/h → 5000/h
  //   DOCKERHUB_*  — issue #6: authenticated retry when hub.docker.com 429s
  const env: NamespaceProbeEnv = {};
  const tok = (c.env as NamespaceProbeEnv).GITHUB_TOKEN;
  if (tok) env.GITHUB_TOKEN = tok;
  const dhUser = (c.env as NamespaceProbeEnv).DOCKERHUB_USERNAME;
  if (dhUser) env.DOCKERHUB_USERNAME = dhUser;
  const dhPat = (c.env as NamespaceProbeEnv).DOCKERHUB_PAT;
  if (dhPat) env.DOCKERHUB_PAT = dhPat;

  const namespaces = await Promise.all(
    resolved.map(async (src) => {
      const avail = await checkNamespaceCached(c.env.CACHE, src, lower, env);
      return [src, avail] as const;
    }),
  );

  const body: NamespaceResponse = {
    name,
    namespaces: Object.fromEntries(namespaces) as NamespaceResponse["namespaces"],
    checkedAt: new Date().toISOString(),
  };
  return c.json(body);
});
