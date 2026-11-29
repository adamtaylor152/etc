// Right-hand column for a job/quote/invoice/request: internal notes (incl. the client's linked notes), the texts and calls
// about it, and its history: what happened, who did it and what they changed.
import Link from "next/link";
import { activityFeed, type FeedScope } from "@/server/activity";
import { notesFor, type NoteTarget } from "@/server/ops/notes";
import { ActivityFeed } from "./activity-feed";
import { NotesCard } from "./notes-card";
import { Card } from "./ui";

/** The texts and calls about a record. Nothing when there were none. */
export async function ConversationCard({ scope, clientId, path }: { scope: FeedScope; clientId: string; path: string }) {
  const items = await activityFeed(scope, { types: ["text", "call"], limit: 60 });
  if (!items.length) return null;
  return (
    <Card title="Conversation" actions={<Link href={`/messages/${clientId}`} className="inline-flex min-h-9 items-center text-sm font-semibold text-blue hover:text-blue-deep max-sm:min-h-11">Open in Messages</Link>}>
      <div className="max-h-[28rem] overflow-y-auto" tabIndex={0} role="region" aria-label="Conversation"><ActivityFeed items={items} base={path} types={["text", "call"]} hideChips full /></div>
    </Card>
  );
}

export async function RecordPanel({ businessId, target, clientId, path }: { businessId: string; target: NoteTarget; clientId: string; path: string }) {
  const [notes, feed] = await Promise.all([
    notesFor(businessId, { ...target, clientIdForDownstream: clientId }),
    activityFeed({ businessId, ...target }, { types: ["work", "money"], limit: 40 }),
  ]);
  return (
    <div className="space-y-5">
      <NotesCard notes={notes} target={target} path={path} />
      <ConversationCard scope={{ businessId, ...target }} clientId={clientId} path={path} />
      <Card title="History">
        <ActivityFeed items={feed} base={path} types={["work", "money"]} hideChips full collapse />
      </Card>
    </div>
  );
}
