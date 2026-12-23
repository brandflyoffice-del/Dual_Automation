// Simple brute-force brake per client address: 8 wrong passwords per 15 minutes (login form and password re-checks).
const WINDOW = 15 * 60_000;
const MAX_FAILS = 8;
const fails = new Map<string, number[]>();

function clientKey(req: Request) {
  return (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || req.headers.get("x-real-ip") || "local";
}

/** Minutes to wait before another try, or 0 when a try is allowed. */
export function brakeMinutes(req: Request): number {
  const now = Date.now();
  const recent = (fails.get(clientKey(req)) || []).filter((t) => now - t < WINDOW);
  return recent.length >= MAX_FAILS ? Math.ceil((WINDOW - (now - recent[0])) / 60_000) : 0;
}

export function noteFail(req: Request) {
  const now = Date.now();
  const key = clientKey(req);
  fails.set(key, [...(fails.get(key) || []).filter((t) => now - t < WINDOW), now]);
}

export function clearFails(req: Request) {
  fails.delete(clientKey(req));
}

export const brakeMessage = (min: number) => `Too many attempts. Try again in ${min} minute${min === 1 ? "" : "s"}.`;
