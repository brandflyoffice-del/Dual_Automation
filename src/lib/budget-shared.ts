// Monthly lead budget (Mailboxes & Limits page): plain arithmetic, safe for the browser.
import { SEQUENCE_STEPS } from "@/lib/constants";

/** Emails one lead gets when nobody replies. */
export const EMAILS_PER_LEAD = SEQUENCE_STEPS.length;
export const WORKDAYS_PER_MONTH = 22;
/** Apify plans that matter here (apify.com/pricing, checked 2026-12-22). Lead and mobile prices are the b2b-leads-finder actor's. */
export const APIFY_PLANS = [
  { id: "FREE", name: "Free", price: 0, credit: 5, lead: 0.003, phone: 0.005 },
  { id: "STARTER", name: "Starter", price: 19, credit: 19, lead: 0.0025, phone: 0.004 },
] as const;
/** Contacts the Smartlead Base plan stores (helpcenter.smartlead.ai, article 439, checked 2026-12-22). */
export const SMARTLEAD_BASE_CONTACTS = 2000;

export type Budget = {
  apify: {
    plan: string | null;
    limitUsd: number;
    usedUsd: number;
    resetsAt: string | null;
    /** the billing month before this one */
    last: { usedUsd: number; leads: number; phones: number } | null;
  };
  /** null = Smartlead could not be read */
  smartlead: { mailboxes: number; perDay: number; waiting: number; stored: number; contactLimit: number | null } | null;
};

/** Mon-Fri days after today, up to and including the end date. */
export function workdaysUntil(end: Date, now = new Date()): number {
  let n = 0;
  for (let t = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + 86_400_000; t <= end.getTime(); t += 86_400_000) {
    const d = new Date(t).getUTCDay();
    if (d !== 0 && d !== 6) n++;
  }
  return n;
}

export function planBudget(mailboxes: number, perMailbox: number, phoneShare: number) {
  const emailsPerDay = mailboxes * perMailbox;
  const leads = Math.floor((emailsPerDay * WORKDAYS_PER_MONTH) / EMAILS_PER_LEAD);
  const options = APIFY_PLANS.map((p) => {
    const each = p.lead + p.phone * phoneShare;
    return { ...p, cost: leads * each, maxLeads: Math.floor(p.credit / each) };
  });
  // the cheapest plan with a 10 % margin, because search results never land exactly on the plan
  const best = options.find((o) => o.cost * 1.1 <= o.credit) ?? null;
  const starter = options[1];
  const mailboxesForStarter = perMailbox > 0 ? Math.ceil((starter.maxLeads * EMAILS_PER_LEAD) / WORKDAYS_PER_MONTH / perMailbox) : 0;
  return { emailsPerDay, leads, options, best, starter, mailboxesForStarter };
}
