// Smartlead's "Bulk upload email accounts" CSV. Smartlead's sign-in has no way to create a mailbox and its API needs the
// Pro plan, so on the Base plan this one file adds every mailbox at once. Column names and order = Smartlead's own
// sample sheet (help centre article 12, "Bulk Add Email Account").
import type { MailboxCreds } from "@/lib/mailboxes";

export const SMARTLEAD_COLUMNS = [
  "from_name", "from_email", "user_name", "password", "smtp_host", "smtp_port", "imap_host", "imap_port", "max_email_per_day",
  "custom_tracking_url", "warmup_enabled", "total_warmup_per_day", "daily_rampup", "reply_rate_percentage", "bcc", "signature",
  "different_reply_to_address", "imap_user_name", "imap_password",
] as const;

const cell = (v: string | number) => {
  const s = String(v);
  return /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function smartleadCsv(boxes: MailboxCreds[], opt: { dailyLimit: number; warmup: boolean }): string {
  const rows = boxes.map((b) => {
    const ownImapLogin = b.imap.user !== b.smtp.user || b.imap.password !== b.smtp.password;
    const r: Partial<Record<(typeof SMARTLEAD_COLUMNS)[number], string | number>> = {
      from_name: b.name || b.email.split("@")[0],
      from_email: b.email,
      user_name: b.smtp.user,
      password: b.smtp.password,
      smtp_host: b.smtp.host,
      smtp_port: b.smtp.port,
      imap_host: b.imap.host,
      imap_port: b.imap.port,
      max_email_per_day: opt.dailyLimit,
      warmup_enabled: opt.warmup ? "TRUE" : "FALSE",
      ...(opt.warmup ? { total_warmup_per_day: Math.min(20, opt.dailyLimit), daily_rampup: 5, reply_rate_percentage: 30 } : {}),
      ...(ownImapLogin ? { imap_user_name: b.imap.user, imap_password: b.imap.password } : {}),
    };
    return SMARTLEAD_COLUMNS.map((c) => cell(r[c] ?? "")).join(",");
  });
  return [SMARTLEAD_COLUMNS.join(","), ...rows].join("\r\n") + "\r\n";
}
