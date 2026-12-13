/**
 * LLM name generation (spec §8, ADR-3). One call per /api/suggest request via the
 * Workers AI binding. Requests strict JSON, then normalizes/dedupes/enforces constraints.
 *
 * Routes through the AI Gateway when AI_GATEWAY_ID is set (caching + observability);
 * otherwise calls Workers AI directly. Prompt text lives in versioned modules under
 * `apps/api/prompts/` (M1.2): bump the version file when the prompt changes.
 */
import type { Ai } from "@cloudflare/workers-types";
import {
  NAMEGEN_SYSTEM_V2,
  buildNamegenUserPromptV2,
} from "../../prompts/namegen.v2.ts";
import { REWRITE_SYSTEM_V1, buildRewriteUserPromptV1 } from "../../prompts/rewrite.v1.ts";

export interface NameCandidate {
  name: string;
  brandability: number; // 0–10
  /**
   * Cross-language collision flag (M1.4 item 4): does the NAME (not the idea)
   * read as an unfortunate, offensive, or confusing word in another language
   * the model knows? Returned by the single existing Kimi call — no extra
   * model call. Absent on candidates generated before the contract was
   * extended (or when the model returns an unknown value); the route treats
   * absence as "none" when surfacing the field on NameResult.
   */
  crossLanguageCollision?: "none" | "possible" | "likely";
  /** Concise creative rationale from the same model call; never a score input. */
  rationale?: string;
}

export interface NamegenInput {
  idea: string;
  count: number;
  maxLength: number;
  allowHyphens: boolean;
  language: string;
  /**
   * Issue #7 — optional advisory creative-direction hint (one short phrase).
   * Rendered as a steering block in the prompt; facts of the idea dominate.
   * Absent = classic behavior. Included in the suggest cache key upstream.
   */
  direction?: string | undefined;
  /**
   * M2.2 — round-2 regeneration feedback. Names already rejected by the
   * professional loop, each with a one-line reason. The prompt asks the model
   * to avoid BOTH the literal names AND the pattern that caused each rejection.
   * Absent on the round-1 call. Bounded to 30 entries upstream (ADR-9).
   */
  avoid?: { name: string; reason: string }[];
}

// Active prompt version (M1.2). Flip this to a new versioned module when the
// prompt text changes; the cache-key SUGG_VERSION in core/cache.ts covers the
// response shape, but a prompt-distribution change should also bust caches.
const NAMEGEN_SYSTEM = NAMEGEN_SYSTEM_V2;

function normalizeName(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z-]/g, "").replace(/^-+|-+$/g, "");
}

function clampBrand(v: unknown): number {
  const n = typeof v === "number" ? v : parseFloat(String(v));
  if (!Number.isFinite(n)) return 5;
  return Math.max(0, Math.min(10, n));
}

/**
 * Coerce the model's `crossLanguageCollision` value into the typed enum.
 * Anything outside the known set (including a missing field) becomes undefined
 * here; the route maps undefined -> "none" when surfacing on NameResult, so an
 * unknown value from the model never breaks the response shape.
 */
function parseCrossLanguageCollision(
  v: unknown,
): "none" | "possible" | "likely" | undefined {
  if (v === "none" || v === "possible" || v === "likely") return v;
  return undefined;
}

function parseJsonLoose(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        return JSON.parse(m[0]!);
      } catch {
        /* fall through */
      }
    }
    return null;
  }
}

export async function generateNames(
  ai: Ai,
  model: string,
  input: NamegenInput,
  gatewayId?: string,
): Promise<NameCandidate[]> {
  const user = buildNamegenUserPromptV2(input);

  // `gateway` option routes through the AI Gateway when configured.
  const options = gatewayId ? ({ gateway: { id: gatewayId } } as object) : undefined;
  const res = (await ai.run(
    // The binding's generic model union is huge; cast at the boundary.
    model as Parameters<typeof ai.run>[0],
    {
      messages: [
        { role: "system", content: NAMEGEN_SYSTEM },
        { role: "user", content: user },
      ],
      response_format: { type: "json_object" },
      // Kimi K2.6 (and GLM) are reasoning models: disable thinking so output lands
      // in `content` instead of `reasoning_content` (verified: 2.8s, clean JSON).
      chat_template_kwargs: { thinking: false },
      temperature: 0.8,
      max_tokens: 2600,
    },
    options,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ) as any) ?? {};

  const text: string =
    res?.result?.response ??
    res?.response ??
    res?.result?.choices?.[0]?.message?.content ??
    res?.choices?.[0]?.message?.content ??
    "";
  const parsed = parseJsonLoose(text) as
    | { names?: unknown[] }
    | unknown[]
    | null;
  const arr: unknown[] = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.names)
      ? parsed.names
      : [];

  const seen = new Set<string>();
  const out: NameCandidate[] = [];
  const pattern = input.allowHyphens ? /^[a-z]+(-[a-z]+)*$/ : /^[a-z]+$/;
  for (const item of arr) {
    const raw = typeof item === "string" ? item : (item as { name?: string })?.name;
    if (!raw) continue;
    const name = normalizeName(raw);
    if (!name || seen.has(name)) continue;
    if (name.length < 2 || name.length > input.maxLength) continue;
    if (!pattern.test(name)) continue;
    seen.add(name);
    const obj = typeof item === "object" && item ? (item as Record<string, unknown>) : null;
    const brandability = obj ? clampBrand(obj.brandability) : 5;
    const candidate: NameCandidate = { name, brandability };
    const xlc = obj ? parseCrossLanguageCollision(obj.crossLanguageCollision) : undefined;
    if (xlc) candidate.crossLanguageCollision = xlc;
    const rationale = typeof obj?.rationale === "string"
      ? obj.rationale.trim().replace(/\s+/g, " ").slice(0, 240)
      : "";
    if (rationale) candidate.rationale = rationale;
    out.push(candidate);
  }
  return out;
}

export async function rewriteIdeaBrief(
  ai: Ai,
  model: string,
  idea: string,
  gatewayId?: string,
): Promise<string> {
  const system = REWRITE_SYSTEM_V1;

  const options = gatewayId ? ({ gateway: { id: gatewayId } } as object) : undefined;
  const res = (await ai.run(
    model as Parameters<typeof ai.run>[0],
    {
      messages: [
        { role: "system", content: system },
        { role: "user", content: buildRewriteUserPromptV1(idea) },
      ],
      response_format: { type: "json_object" },
      chat_template_kwargs: { thinking: false },
      temperature: 0.2,
      max_tokens: 300,
    },
    options,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ) as any) ?? {};

  const text: string =
    res?.result?.response ??
    res?.response ??
    res?.result?.choices?.[0]?.message?.content ??
    res?.choices?.[0]?.message?.content ??
    "";
  const parsed = parseJsonLoose(text) as { idea?: unknown } | null;
  const rewritten = typeof parsed?.idea === "string" ? parsed.idea.trim().replace(/\s+/g, " ") : "";
  if (rewritten.length < 10) throw new Error("model returned an empty brief");
  return rewritten.slice(0, 420);
}
