// Server-only: signs in to a mailbox's SMTP and IMAP servers (nothing is sent), so a wrong password is caught before saving.
import nodemailer from "nodemailer";
import { ImapFlow } from "imapflow";
import type { Login } from "@/lib/mailboxes";

const reason = (e: unknown) => {
  const x = e as { message?: string; responseText?: string; authenticationFailed?: boolean; code?: string };
  if (x.authenticationFailed || x.code === "EAUTH") return "wrong username or password";
  if (x.code === "ENOTFOUND") return "server name not found";
  if (x.code === "ETIMEDOUT" || x.code === "ECONNREFUSED" || x.code === "ESOCKET") return "could not connect (check server name and port)";
  return (x.responseText || x.message || "failed").slice(0, 160);
};

/** null = both logins work; otherwise what is wrong, in plain words. */
export async function testMailbox(smtp: Login, imap: Login): Promise<string | null> {
  const t = nodemailer.createTransport({
    host: smtp.host, port: smtp.port, secure: smtp.secure, auth: { user: smtp.user, pass: smtp.password },
    connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 20_000,
  });
  const c = new ImapFlow({ host: imap.host, port: imap.port, secure: imap.secure, auth: { user: imap.user, pass: imap.password }, logger: false, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 20_000 });
  c.on("error", () => {});
  const [s, i] = await Promise.all([
    t.verify().then(() => null, reason),
    c.connect().then(async () => {
      await c.logout().catch(() => {});
      return null;
    }, reason),
  ]);
  t.close();
  c.close();
  return [s && `Sending (SMTP): ${s}`, i && `Receiving (IMAP): ${i}`].filter(Boolean).join(" · ") || null;
}
