import { timingSafeEqual } from "node:crypto";
import { config } from "@/lib/config";

/** /api/internal/* is for the n8n workflow only: the x-fenebris-secret header must match WEBHOOK_SECRET. */
export function internalAuthorized(req: Request) {
  if (!config.webhookSecret) return false;
  const got = Buffer.from(req.headers.get("x-fenebris-secret") ?? "");
  const want = Buffer.from(config.webhookSecret);
  return got.length === want.length && timingSafeEqual(got, want);
}
