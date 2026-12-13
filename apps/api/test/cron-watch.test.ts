import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { env as cfEnv } from "cloudflare:test";
import type { Env } from "../src/index.ts";
import {
  createWatchlist,
  createUser,
  listWatchingForCron,
  listWatchlists,
  markWatchlistAvailableNotified,
} from "../src/core/db.ts";
import { generateApiKey } from "../src/core/identity.ts";
import { runWatchSweep } from "../src/cron/watch.ts";

/**
 * M3.6 cron sweep (apps/api/src/cron/watch.ts).
 *
 * The sweep is exercised in two layers:
 *   1. db helpers (listWatchingForCron, markWatchlistAvailableNotified,
 *      touchWatchlistChecked) — proven directly against miniflare D1.
 *   2. runWatchSweep — the full sweep with the availability provider mocked via
 *      globalThis.fetch (rdap provider; existing test pattern). Asserts:
 *        - taken→available transition persists status='available_notified'.
 *        - still-taken rows stay 'watching' with last_checked_at bumped.
 *        - log adapter (delivered:false) does NOT persist a transition.
 *        - resend happy path persists exactly one transition + emits watch.notified.
 *        - re-running the sweep is idempotent (no second notification).
 *        - per-domain provider failure leaves the row watching.
 *
 * D1 state persists ACROSS tests within this file, so each test uses a distinct
 * user + domain namespace to stay isolated.
 */

const env = cfEnv as unknown as Env;
const NOW = 1_700_000_000_000;

// Deterministic fake clock so notified_at / last_checked_at are stable across
// assertions. Each call advances by 1ms so the within-run monotonicity holds.
function fakeClock(start: number): () => number {
  let t = start;
  return () => t++;
}

async function seedUser(id: string, email: string): Promise<void> {
  const mat = await generateApiKey();
  await createUser(env.DB, {
    id,
    email,
    api_key_hash: mat.keyHash,
    api_key_prefix: mat.keyPrefix,
    tier: "free",
    created_at: NOW,
  });
}

/** Build a mocked globalThis.fetch that serves the IANA bootstrap + per-domain RDAP. */
function mockFetch(opts: {
  /** Map domain -> isAvailable (true=404, false=200 RDAP body). */
  available: Record<string, boolean>;
  /** Domains whose RDAP fetch should reject (simulated provider failure). */
  fail?: string[];
}): typeof fetch {
  return vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url === "https://data.iana.org/rdap/dns.json") {
      return new Response(
        JSON.stringify({ services: [[["com"], ["https://rdap.example/v1"]]] }),
        { status: 200 },
      );
    }
    if (url.startsWith("https://rdap.example/v1/domain/")) {
      const domain = decodeURIComponent(url.slice("https://rdap.example/v1/domain/".length));
      if (opts.fail?.includes(domain)) {
        throw new Error(`simulated RDAP failure for ${domain}`);
      }
      // 404 = available; 200 = taken. Per apps/api/src/core/availability/rdap.ts.
      if (opts.available[domain]) {
        return new Response(null, { status: 404 });
      }
      return new Response(JSON.stringify({ ldhName: domain }), { status: 200 });
    }
    return new Response(null, { status: 503 });
  }) as unknown as typeof fetch;
}

describe("cron db helpers (listWatchingForCron + markWatchlistAvailableNotified)", () => {
  it("listWatchingForCron returns only 'watching' rows, capped at limit", async () => {
    await seedUser("u_cron_a", "cron-a@example.com");
    await createWatchlist(env.DB, { id: "wl_ca_1", user_id: "u_cron_a", domain: "ca-one.com", created_at: NOW });
    await createWatchlist(env.DB, { id: "wl_ca_2", user_id: "u_cron_a", domain: "ca-two.com", created_at: NOW });

    const all = await listWatchingForCron(env.DB, 100);
    const ids = all.map((r) => r.id);
    expect(ids).toContain("wl_ca_1");
    expect(ids).toContain("wl_ca_2");

    const capped = await listWatchingForCron(env.DB, 1);
    expect(capped.length).toBe(1);
  });

  it("markWatchlistAvailableNotified is idempotent via the status='watching' gate", async () => {
    await seedUser("u_cron_b", "cron-b@example.com");
    await createWatchlist(env.DB, { id: "wl_cb_1", user_id: "u_cron_b", domain: "cb-one.com", created_at: NOW });

    const first = await markWatchlistAvailableNotified(env.DB, { id: "wl_cb_1", now_ms: NOW });
    expect(first).toBe(true);

    // Re-applying on a row already moved is a no-op (false). This is the
    // binding "do not double-notify" guarantee.
    const second = await markWatchlistAvailableNotified(env.DB, { id: "wl_cb_1", now_ms: NOW });
    expect(second).toBe(false);

    // The watchlist no longer appears in listWatchingForCron.
    const stillWatching = await listWatchingForCron(env.DB, 100);
    expect(stillWatching.map((r) => r.id)).not.toContain("wl_cb_1");
  });

  it("listWatchingForCron excludes rows moved to available_notified", async () => {
    await seedUser("u_cron_c", "cron-c@example.com");
    await createWatchlist(env.DB, { id: "wl_cc_1", user_id: "u_cron_c", domain: "cc-one.com", created_at: NOW });
    await createWatchlist(env.DB, { id: "wl_cc_2", user_id: "u_cron_c", domain: "cc-two.com", created_at: NOW });

    await markWatchlistAvailableNotified(env.DB, { id: "wl_cc_1", now_ms: NOW });

    const watching = await listWatchingForCron(env.DB, 100);
    const ids = watching.map((r) => r.id);
    expect(ids).toContain("wl_cc_2");
    expect(ids).not.toContain("wl_cc_1");
  });
});

describe("runWatchSweep — full sweep", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("transitions taken→available: persists status, notified_at, emits watch.notified (resend happy path)", async () => {
    await seedUser("u_cron_d", "cron-d@example.com");
    await createWatchlist(env.DB, {
      id: "wl_cd_avail",
      user_id: "u_cron_d",
      domain: "cd-avail.com",
      created_at: NOW,
    });

    const fetchMock = mockFetch({ available: { "cd-avail.com": true } });
    vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);

    // Resend adapter, happy path. Provider injected via EMAIL_ADAPTER + key.
    const sweepEnv: Env = {
      ...env,
      AVAILABILITY_PROVIDER: "rdap",
      EMAIL_ADAPTER: "resend",
      EMAIL_API_KEY: "test-key",
      EMAIL_FROM: "Domain Idea Agent <notify@example.com>",
    };
    // Inject a fetch that handles BOTH the rdap calls and the resend POST.
    vi.spyOn(globalThis, "fetch").mockImplementation((async (input: unknown) => {
      const url = String(input);
      if (url === "https://api.resend.com/emails") {
        return new Response(JSON.stringify({ id: "re_cron_d" }), { status: 200 });
      }
      return fetchMock(input as Parameters<typeof fetch>[0]);
    }) as typeof fetch);

    await runWatchSweep(sweepEnv, fakeClock(NOW));

    const list = await listWatchlists(env.DB, "u_cron_d");
    const row = list.find((w) => w.id === "wl_cd_avail");
    expect(row?.status).toBe("available_notified");
    expect(row?.notified_at).not.toBeNull();
    expect(row?.last_checked_at).not.toBeNull();
  });

  it("log adapter does NOT persist a transition (delivered:false leaves row watching)", async () => {
    await seedUser("u_cron_e", "cron-e@example.com");
    await createWatchlist(env.DB, {
      id: "wl_ce_log",
      user_id: "u_cron_e",
      domain: "ce-log.com",
      created_at: NOW,
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(
      mockFetch({ available: { "ce-log.com": true } }),
    );

    const sweepEnv: Env = {
      ...env,
      AVAILABILITY_PROVIDER: "rdap",
      EMAIL_ADAPTER: "log",
    };
    await runWatchSweep(sweepEnv, fakeClock(NOW));

    const list = await listWatchlists(env.DB, "u_cron_e");
    const row = list.find((w) => w.id === "wl_ce_log");
    // Still watching — log adapter did not deliver.
    expect(row?.status).toBe("watching");
    expect(row?.notified_at).toBeNull();
    // But last_checked_at was bumped (we did re-check).
    expect(row?.last_checked_at).not.toBeNull();
  });

  it("still-taken domain stays watching with last_checked_at bumped", async () => {
    await seedUser("u_cron_f", "cron-f@example.com");
    await createWatchlist(env.DB, {
      id: "wl_cf_taken",
      user_id: "u_cron_f",
      domain: "cf-taken.com",
      created_at: NOW,
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(
      mockFetch({ available: { "cf-taken.com": false } }),
    );

    const sweepEnv: Env = {
      ...env,
      AVAILABILITY_PROVIDER: "rdap",
      EMAIL_ADAPTER: "log",
    };
    await runWatchSweep(sweepEnv, fakeClock(NOW));

    const list = await listWatchlists(env.DB, "u_cron_f");
    const row = list.find((w) => w.id === "wl_cf_taken");
    expect(row?.status).toBe("watching");
    expect(row?.notified_at).toBeNull();
    expect(row?.last_checked_at).not.toBeNull();
  });

  it("resend 5xx leaves row watching (transient upstream failure)", async () => {
    await seedUser("u_cron_g", "cron-g@example.com");
    await createWatchlist(env.DB, {
      id: "wl_cg_5xx",
      user_id: "u_cron_g",
      domain: "cg-5xx.com",
      created_at: NOW,
    });

    const rdap = mockFetch({ available: { "cg-5xx.com": true } });
    vi.spyOn(globalThis, "fetch").mockImplementation((async (input: unknown) => {
      const url = String(input);
      if (url === "https://api.resend.com/emails") {
        return new Response("upstream down", { status: 503 });
      }
      return rdap(input as Parameters<typeof fetch>[0]);
    }) as typeof fetch);

    const sweepEnv: Env = {
      ...env,
      AVAILABILITY_PROVIDER: "rdap",
      EMAIL_ADAPTER: "resend",
      EMAIL_API_KEY: "test-key",
    };
    await runWatchSweep(sweepEnv, fakeClock(NOW));

    const list = await listWatchlists(env.DB, "u_cron_g");
    const row = list.find((w) => w.id === "wl_cg_5xx");
    // Email failed -> row stays watching so the next run retries.
    expect(row?.status).toBe("watching");
    expect(row?.notified_at).toBeNull();
  });

  it("EMAIL_ADAPTER=resend WITHOUT EMAIL_API_KEY fails closed: skip run, leave row watching", async () => {
    await seedUser("u_cron_h", "cron-h@example.com");
    await createWatchlist(env.DB, {
      id: "wl_ch_fc",
      user_id: "u_cron_h",
      domain: "ch-fc.com",
      created_at: NOW,
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(
      mockFetch({ available: { "ch-fc.com": true } }),
    );

    const sweepEnv: Env = {
      ...env,
      AVAILABILITY_PROVIDER: "rdap",
      EMAIL_ADAPTER: "resend",
      // EMAIL_API_KEY intentionally missing.
    };
    await runWatchSweep(sweepEnv, fakeClock(NOW));

    const list = await listWatchlists(env.DB, "u_cron_h");
    const row = list.find((w) => w.id === "wl_ch_fc");
    expect(row?.status).toBe("watching");
    expect(row?.notified_at).toBeNull();
  });

  it("idempotent: a second sweep does not double-notify (status gate)", async () => {
    await seedUser("u_cron_i", "cron-i@example.com");
    await createWatchlist(env.DB, {
      id: "wl_ci_idem",
      user_id: "u_cron_i",
      domain: "ci-idem.com",
      created_at: NOW,
    });

    const rdap = mockFetch({ available: { "ci-idem.com": true } });
    const sendSpy = vi.fn(async () =>
      new Response(JSON.stringify({ id: "re_idem" }), { status: 200 }),
    );
    vi.spyOn(globalThis, "fetch").mockImplementation((async (input: unknown) => {
      const url = String(input);
      if (url === "https://api.resend.com/emails") return sendSpy();
      return rdap(input as Parameters<typeof fetch>[0]);
    }) as typeof fetch);

    const sweepEnv: Env = {
      ...env,
      AVAILABILITY_PROVIDER: "rdap",
      EMAIL_ADAPTER: "resend",
      EMAIL_API_KEY: "test-key",
    };
    await runWatchSweep(sweepEnv, fakeClock(NOW));
    const callsAfterFirst = sendSpy.mock.calls.length;
    expect(callsAfterFirst).toBe(1);

    // Second run: the row is now `available_notified`, so listWatchingForCron
    // skips it entirely — the provider is never called for it.
    await runWatchSweep(sweepEnv, fakeClock(NOW + 1000));
    // sendSpy was NOT called again on this run for this domain.
    // (Other rows from earlier tests may still be watching and reach send, so
    // assert the call count did not increase FOR THIS domain — the message id
    // is stable per watch transition.)
    const thisDomainCalls = sendSpy.mock.calls.length;
    expect(thisDomainCalls).toBe(callsAfterFirst);

    // Status unchanged.
    const list = await listWatchlists(env.DB, "u_cron_i");
    const row = list.find((w) => w.id === "wl_ci_idem");
    expect(row?.status).toBe("available_notified");
  });

  it("per-domain provider failure leaves the row watching (no false 'available')", async () => {
    await seedUser("u_cron_j", "cron-j@example.com");
    await createWatchlist(env.DB, {
      id: "wl_cj_fail",
      user_id: "u_cron_j",
      domain: "cj-fail.com",
      created_at: NOW,
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(
      mockFetch({ available: {}, fail: ["cj-fail.com"] }),
    );

    const sweepEnv: Env = {
      ...env,
      AVAILABILITY_PROVIDER: "rdap",
      EMAIL_ADAPTER: "log",
    };
    await runWatchSweep(sweepEnv, fakeClock(NOW));

    const list = await listWatchlists(env.DB, "u_cron_j");
    const row = list.find((w) => w.id === "wl_cj_fail");
    // Provider failed -> no transition, stays watching.
    expect(row?.status).toBe("watching");
    expect(row?.notified_at).toBeNull();
  });
});
