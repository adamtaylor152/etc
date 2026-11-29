// Booking by phone takes two calls (ops/voice.ts book): the read-back, then the same details with confirmed true. Tests
// about what gets booked go through both, answering "no" to any snow question they don't set.
import { tools } from "@/server/ops/voice";

export async function booked(bid: string, caller: string, a: Record<string, unknown>, callId?: string) {
  const all = { corner_lot: false, icemelt: false, clear_cars: 0, ...a };
  const first = await tools.book(bid, caller, all, callId);
  return "read_back" in first ? tools.book(bid, caller, { ...all, confirmed: true }, callId) : first;
}
