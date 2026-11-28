// A campaign's status as a badge, in words (the same on the list and on the campaign itself). `queued` is how many of its
// messages still wait in the outbox: a stored SENT only means "handed to the outbox", so until that empties it reads Sending.
import { Badge, type Tone } from "@/components/ui";
import { prettyDateTime } from "@/server/dates";

const STATUS: Record<string, [string, Tone]> = {
  DRAFT: ["Draft", "gray"], SCHEDULED: ["Scheduled", "blue"], SENDING: ["Sending", "blue"], SENT: ["Sent", "green"], CANCELLED: ["Cancelled", "gray"],
};

export function CampaignBadge({ status, queued }: { status: string; queued: number }) {
  const [label, tone] = STATUS[status === "SENT" && queued > 0 ? "SENDING" : status] ?? [status.charAt(0) + status.slice(1).toLowerCase(), "gray" as Tone];
  return <Badge tone={tone}>{label}</Badge>;
}

/** When, in the same words as the badge. The moment a campaign was cancelled isn't stored, only when it was queued. */
export function campaignWhen(c: { status: string; scheduledFor: Date | null; sentAt: Date | null; createdAt: Date }, queued: number) {
  if (!c.sentAt) return `Created ${prettyDateTime(c.createdAt)}`;
  if (c.status === "SCHEDULED") return `Goes out ${prettyDateTime(c.scheduledFor ?? c.sentAt)}`;
  const at = prettyDateTime(c.sentAt);
  return c.status === "CANCELLED" ? `Cancelled (queued ${at})` : queued > 0 ? `Queued ${at}` : `Sent ${at}`;
}
