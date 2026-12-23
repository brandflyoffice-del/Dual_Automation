import { PageHeader } from "@/components/page-header";
import { AddMailboxes } from "@/components/mailboxes/add-mailboxes";
import { LeadBudget } from "@/components/mailboxes/lead-budget";
import { LimitsView } from "@/components/mailboxes/limits-view";

export const dynamic = "force-dynamic";

export default function MailboxesPage() {
  return (
    <>
      <PageHeader
        title="Mailboxes & Limits"
        description="Every mailbox's daily limit, what it sent today and what is left, warm-up, and each campaign's sending schedule. Changes are saved in Smartlead, no Smartlead login needed."
      />
      <div className="space-y-4">
        <AddMailboxes />
        <LeadBudget />
        <LimitsView />
      </div>
    </>
  );
}
