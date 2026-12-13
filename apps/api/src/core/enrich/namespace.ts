import type { Avail, NamespaceSource } from "@domain-idea-agent/schemas";

/**
 * §8b — Tier-A namespace availability checks.
 *
 * Each source returns Avail ("available" | "taken" | "unknown"). 404 (or the
 * source-specific "free" signal) => "available"; a 200 of a real record =>
 * "taken"; anything else (including timeouts / network errors) => "unknown".
 *
 * KV cache: key `ns:{source}:{name}`, TTL 24h if taken, 1h if available; an
 * "unknown" result is NEVER cached (so it can be retried next time, spec §8b).
 *
 * Concurrency + per-source timeout (1500ms) is enforced by the orchestrator
 * (index.ts); this module is purely the per-source probes.
 */

const SOURCE_TIMEOUT_MS = 1500;

/**
 * Optional operator secrets that lift per-source rate limits. All optional;
 * every probe degrades to "unknown" without them (fail-closed, §14).
 *   GITHUB_TOKEN      — read-only PAT, 60/h -> 5000/h on api.github.com.
 *   DOCKERHUB_*       — hub.docker.com 429s shared Worker egress IPs outright;
 *                       with credentials the probe logs in for a JWT and
 *                       retries authenticated (issue #6).
 */
export interface NamespaceProbeEnv {
  GITHUB_TOKEN?: string;
  DOCKERHUB_USERNAME?: string;
  DOCKERHUB_PAT?: string;
}

/** Per-source fetch options shared by every probe. */
function signal(): AbortSignal {
  return AbortSignal.timeout(SOURCE_TIMEOUT_MS);
}

const HEADERS_JSON = { Accept: "application/json" } as const;

/** Fetch + interpret a 404=available, 2xx=taken, else unknown probe. */
async function probe404(url: string, init?: RequestInit): Promise<Avail> {
  const res = await fetch(url, { ...init, signal: signal(), headers: HEADERS_JSON });
  if (res.status === 404) return "available";
  if (res.status >= 200 && res.status < 300) return "taken";
  // 403 / 451 / 5xx / 429 → conservatively treat as taken ONLY for sources whose
  // spec defines those statuses as "taken" (npm). The default here is unknown.
  return "unknown";
}

// --- per-source implementations --------------------------------------------------

async function checkGithub(
  name: string,
  env?: NamespaceProbeEnv,
  _kv?: KVNamespace,
): Promise<Avail> {
  // Users + orgs share a namespace on GitHub; the users endpoint returns 404 for
  // both free names. Auth raises the rate limit 60/h → 5000/h.
  const headers: Record<string, string> = { Accept: "application/vnd.github+json" };
  if (env?.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  try {
    const res = await fetch(`https://api.github.com/users/${encodeURIComponent(name)}`, {
      signal: signal(),
      headers,
    });
    if (res.status === 404) return "available";
    if (res.status >= 200 && res.status < 300) return "taken";
    // 403/429 from shared Worker egress IPs (anonymous budget is 60/h per IP).
    // Fall back to the public profile page: 200 = taken, 404 = free.
    if (res.status === 403 || res.status === 429) {
      try {
        const page = await fetch(`https://github.com/${encodeURIComponent(name)}`, {
          signal: signal(),
          redirect: "follow",
          headers: { Accept: "text/html" },
        });
        if (page.status === 404) return "available";
        if (page.status >= 200 && page.status < 300) return "taken";
      } catch {
        // fall through to unknown
      }
    }
    return "unknown";
  } catch {
    return "unknown";
  }
}

async function checkNpm(name: string): Promise<Avail> {
  try {
    const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`, {
      signal: signal(),
      headers: HEADERS_JSON,
    });
    if (res.status === 404) return "available";
    // Per spec: 403/451 = taken (region-blocked but still occupied).
    if (res.status === 403 || res.status === 451) return "taken";
    if (res.status >= 200 && res.status < 300) return "taken";
    return "unknown";
  } catch {
    return "unknown";
  }
}

/** PEP 503 normalization: lowercase, collapse runs of -/_/. to a single -. */
function pep503(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

async function checkPypi(name: string): Promise<Avail> {
  try {
    return await probe404(`https://pypi.org/pypi/${encodeURIComponent(pep503(name))}/json`);
  } catch {
    return "unknown";
  }
}

async function checkCrates(name: string): Promise<Avail> {
  // crates.io REQUIRES a descriptive User-Agent with contact; without one it 403s.
  try {
    const res = await fetch(`https://crates.io/api/v1/crates/${encodeURIComponent(name)}`, {
      signal: signal(),
      headers: {
        Accept: "application/json",
        "User-Agent": "domainagent/0.1 (https://github.com/L92-Labs/domain-idea-agent)",
      },
    });
    if (res.status === 404) return "available";
    if (res.status >= 200 && res.status < 300) return "taken";
    return "unknown";
  } catch {
    return "unknown";
  }
}

/** JWT for the Docker Hub API, KV-cached (the login round-trip is not free). */
const DOCKER_JWT_KEY = "ns:dockerhub:jwt";
const DOCKER_JWT_TTL_SECONDS = 12 * 60 * 60; // conservative; tokens live longer

async function dockerHubJwt(
  kv: KVNamespace | undefined,
  env: NamespaceProbeEnv,
): Promise<string | null> {
  if (!env.DOCKERHUB_USERNAME || !env.DOCKERHUB_PAT) return null;
  try {
    const cached = kv ? await kv.get(DOCKER_JWT_KEY) : null;
    if (cached) return cached;
    const res = await fetch("https://hub.docker.com/v2/users/login", {
      method: "POST",
      signal: signal(),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: env.DOCKERHUB_USERNAME,
        password: env.DOCKERHUB_PAT,
      }),
    });
    if (res.status !== 200) return null;
    const parsed = (await res.json()) as { token?: string };
    const token = typeof parsed.token === "string" ? parsed.token : null;
    if (!token) return null;
    // Cache only after the caller proves the token works? No — a 200 login IS
    // the proof of valid credentials; cache immediately with a conservative TTL.
    if (kv) await kv.put(DOCKER_JWT_KEY, token, { expirationTtl: DOCKER_JWT_TTL_SECONDS });
    return token;
  } catch {
    return null;
  }
}

async function checkDocker(
  name: string,
  env?: NamespaceProbeEnv,
  kv?: KVNamespace,
): Promise<Avail> {
  // Docker Hub usernames + orgs share one namespace; /v2/users/{name} 404s for
  // free handles. Do NOT probe /v2/repositories/{name}: that listing endpoint
  // now returns 200 with an EMPTY result set for both existing-but-empty and
  // nonexistent namespaces, so it can no longer distinguish availability.
  try {
    const probe = (auth?: Record<string, string>) =>
      fetch(`https://hub.docker.com/v2/users/${encodeURIComponent(name)}/`, {
        signal: signal(),
        headers: { ...HEADERS_JSON, ...(auth ?? {}) },
      });
    let res = await probe();
    // hub.docker.com rate-limits Cloudflare Worker egress IP ranges with 429
    // (and occasionally 403) regardless of endpoint. With operator credentials,
    // log in for a JWT and retry authenticated once; without them, unknown.
    if ((res.status === 429 || res.status === 403) && env?.DOCKERHUB_USERNAME && env.DOCKERHUB_PAT) {
      const jwt = await dockerHubJwt(kv, env);
      if (jwt) {
        res = await probe({ Authorization: `Bearer ${jwt}` });
        if (res.status === 401) {
          // Cached JWT expired/revoked — drop it so the next call re-logins.
          try {
            await kv?.delete(DOCKER_JWT_KEY);
          } catch {
            /* best-effort */
          }
        }
      }
    }
    if (res.status === 404) return "available";
    if (res.status >= 200 && res.status < 300) return "taken";
    return "unknown";
  } catch {
    return "unknown";
  }
}

async function checkHuggingface(name: string): Promise<Avail> {
  // 404 on the org endpoint = free; keep it simple, skip the model-author fallback.
  try {
    return await probe404(`https://huggingface.co/api/organizations/${encodeURIComponent(name)}`);
  } catch {
    return "unknown";
  }
}

async function checkHomebrew(name: string): Promise<Avail> {
  try {
    return await probe404(`https://formulae.brew.sh/api/formula/${encodeURIComponent(name)}.json`);
  } catch {
    return "unknown";
  }
}

async function checkGitlab(name: string): Promise<Avail> {
  // Users and groups occupy independent namespaces on GitLab — both must be free.
  try {
    const [users, groups] = await Promise.all([
      fetch(`https://gitlab.com/api/v4/users?username=${encodeURIComponent(name)}`, {
        signal: signal(),
        headers: HEADERS_JSON,
      }),
      fetch(`https://gitlab.com/api/v4/groups/${encodeURIComponent(name)}`, {
        signal: signal(),
        headers: HEADERS_JSON,
      }),
    ]);
    if (users.status >= 400 && users.status !== 404) return "unknown";
    if (groups.status >= 400 && groups.status !== 404) return "unknown";
    let userArr: unknown[] = [];
    if (users.ok) {
      try {
        userArr = (await users.json()) as unknown[];
      } catch {
        return "unknown";
      }
    }
    if (Array.isArray(userArr) && userArr.length > 0) return "taken";
    if (groups.status >= 200 && groups.status < 300) return "taken";
    if (users.status === 404 || groups.status === 404) return "available";
    return "unknown";
  } catch {
    return "unknown";
  }
}

async function checkRubygems(name: string): Promise<Avail> {
  try {
    return await probe404(`https://rubygems.org/api/v1/gems/${encodeURIComponent(name)}.json`);
  } catch {
    return "unknown";
  }
}

async function checkNuget(name: string): Promise<Avail> {
  // NuGet's flat-container index is case-insensitive; lowercase the id.
  try {
    return await probe404(
      `https://api.nuget.org/v3-flatcontainer/${encodeURIComponent(name.toLowerCase())}/index.json`,
    );
  } catch {
    return "unknown";
  }
}

async function checkJsr(name: string): Promise<Avail> {
  try {
    return await probe404(`https://api.jsr.io/scopes/${encodeURIComponent(name)}`);
  } catch {
    return "unknown";
  }
}

async function checkBluesky(name: string): Promise<Avail> {
  // Bluesky handles live under *.bsky.social; the resolveHandle endpoint 400/404
  // when the handle does not exist.
  try {
    const handle = `${name}.bsky.social`;
    const res = await fetch(
      `https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`,
      { signal: signal(), headers: HEADERS_JSON },
    );
    if (res.status >= 200 && res.status < 300) return "taken";
    if (res.status === 400 || res.status === 404) return "available";
    return "unknown";
  } catch {
    return "unknown";
  }
}

const PROBES: Record<
  NamespaceSource,
  (name: string, env?: NamespaceProbeEnv, kv?: KVNamespace) => Promise<Avail>
> = {
  github: checkGithub,
  npm: checkNpm,
  pypi: checkPypi,
  crates: checkCrates,
  docker: checkDocker,
  huggingface: checkHuggingface,
  homebrew: checkHomebrew,
  gitlab: checkGitlab,
  rubygems: checkRubygems,
  nuget: checkNuget,
  jsr: checkJsr,
  bluesky: checkBluesky,
};

/** Run a single namespace probe (no caching here — caller caches). */
export async function probeNamespace(
  source: NamespaceSource,
  name: string,
  env?: NamespaceProbeEnv,
  kv?: KVNamespace,
): Promise<Avail> {
  try {
    return await PROBES[source](name, env, kv);
  } catch {
    // Any uncaught failure → unknown. Never throw.
    return "unknown";
  }
}

// --- KV cache --------------------------------------------------------------------

const NS_TTL_TAKEN_SECONDS = 24 * 60 * 60;
const NS_TTL_AVAILABLE_SECONDS = 60 * 60;

export function nsKey(source: NamespaceSource, name: string): string {
  return `ns:${source}:${name.toLowerCase()}`;
}

export function nsTtl(avail: Avail): number | null {
  if (avail === "taken") return NS_TTL_TAKEN_SECONDS;
  if (avail === "available") return NS_TTL_AVAILABLE_SECONDS;
  return null; // never cache "unknown"
}

export async function readNs(
  kv: KVNamespace,
  source: NamespaceSource,
  name: string,
): Promise<Avail | null> {
  const raw = await kv.get(nsKey(source, name));
  if (raw === "available" || raw === "taken") return raw;
  return null;
}

export async function writeNs(
  kv: KVNamespace,
  source: NamespaceSource,
  name: string,
  avail: Avail,
): Promise<void> {
  const ttl = nsTtl(avail);
  if (ttl === null) return; // never cache "unknown"
  await kv.put(nsKey(source, name), avail, { expirationTtl: ttl });
}

/**
 * Cache-first single-source check: read KV, on miss probe + write. Never throws.
 * On any error returns "unknown" without writing.
 */
export async function checkNamespaceCached(
  kv: KVNamespace,
  source: NamespaceSource,
  name: string,
  env?: NamespaceProbeEnv,
): Promise<Avail> {
  try {
    const hit = await readNs(kv, source, name);
    if (hit) return hit;
    const avail = await probeNamespace(source, name, env, kv);
    await writeNs(kv, source, name, avail);
    return avail;
  } catch {
    return "unknown";
  }
}
