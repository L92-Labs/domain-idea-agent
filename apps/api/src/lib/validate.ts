import type { Context } from "hono";
import { z } from "zod";

export type Parsed<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

/** Parse + validate a JSON request body against a Zod schema. Never throws. */
export async function parseBody<T>(
  c: Context,
  schema: z.ZodType<T>,
): Promise<Parsed<T>> {
  let json: unknown;
  try {
    json = await c.req.json();
  } catch {
    return { ok: false, error: "invalid or missing JSON body" };
  }
  const result = schema.safeParse(json);
  if (!result.success) {
    const message = result.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    return { ok: false, error: message };
  }
  return { ok: true, data: result.data };
}
