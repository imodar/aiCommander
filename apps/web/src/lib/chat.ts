import type { DeliveryState, Message, MessageId } from "@aicommander/contracts";

/** A message as the UI holds it: server state, or a local send in flight / failed. */
export type ChatItem =
  | { local: false; message: Message }
  | { local: true; status: "sending" | "failed"; error?: string; message: Message };

const order = (a: ChatItem, b: ChatItem) =>
  a.message.timestamp < b.message.timestamp ? -1 : a.message.timestamp > b.message.timestamp ? 1 : a.message.id < b.message.id ? -1 : 1;

/*
 * Merge rules. The snapshot (GET messages) and the live stream (SSE) race:
 * an SSE event can arrive while an older snapshot is in flight, or after a
 * newer one. Both are applied with order-independent rules so whichever
 * lands last cannot lose data:
 *  - Messages are append-only, so the set of server messages is a union.
 *    A snapshot never removes a message we already received.
 *  - Delivery state only moves forward (rank below); an older copy cannot
 *    downgrade it. Same-rank terminal states keep the later one.
 */
const deliveryRank: Record<DeliveryState, number> = { persisted: 0, dispatched: 1, unknown: 2, delivered: 3, failed: 3 };

function newer(cur: DeliveryState, next: DeliveryState): DeliveryState {
  return deliveryRank[next] >= deliveryRank[cur] ? next : cur;
}

/** Server copies win over local placeholders with the same id; delivery never regresses. */
export function mergeServerMessages(items: ChatItem[], incoming: Message[]): ChatItem[] {
  const byId = new Map<string, ChatItem>(items.map((i) => [i.message.id, i]));
  for (const m of incoming) {
    const prev = byId.get(m.id);
    const deliveryState = prev && !prev.local ? newer(prev.message.deliveryState, m.deliveryState) : m.deliveryState;
    byId.set(m.id, { local: false, message: { ...m, deliveryState } });
  }
  return [...byId.values()].sort(order);
}

/** Apply a (re)loaded snapshot: union with what we already have, including live-received and unsent local messages. */
export function replaceSnapshot(items: ChatItem[], snapshot: Message[]): ChatItem[] {
  return mergeServerMessages(items, snapshot);
}

export function setDelivery(items: ChatItem[], id: MessageId, to: DeliveryState): ChatItem[] {
  return items.map((i) => (i.message.id === id ? { ...i, message: { ...i.message, deliveryState: newer(i.message.deliveryState, to) } } : i));
}

export function upsertLocal(items: ChatItem[], item: ChatItem & { local: true }): ChatItem[] {
  const rest = items.filter((i) => i.message.id !== item.message.id);
  // Never downgrade a server-confirmed copy back to a local placeholder.
  if (items.some((i) => i.message.id === item.message.id && !i.local)) return items;
  return [...rest, item].sort(order);
}

export const deliveryLabel: Record<DeliveryState, string> = {
  persisted: "Saved",
  dispatched: "Sent to runtime",
  delivered: "Delivered",
  failed: "Delivery failed",
  unknown: "Delivery unknown",
};
