import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

// §4 error envelope: { error: { code, message } }
export function errorResponse(
  c: Context,
  code: string,
  message: string,
  status: ContentfulStatusCode,
) {
  return c.json({ error: { code, message } }, status);
}
