// Next inlines these at build time. Production cannot enter the development
// branch, even if a visitor sends a localhost Origin header.
export const API_ORIGIN = process.env.NEXT_PUBLIC_API_ORIGIN ||
  (process.env.NODE_ENV === "development" ? "http://localhost:8787" : "");

export const LOCAL_API_DEVELOPMENT = process.env.NODE_ENV === "development" &&
  /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/.test(API_ORIGIN);

// A dev UI pointed at the deployed API still requires a real token.
export const TURNSTILE_SITE_KEY = LOCAL_API_DEVELOPMENT ? "" :
  process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || "REPLACE_WITH_YOUR_SITE_KEY";
