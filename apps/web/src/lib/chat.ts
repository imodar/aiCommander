import type { DeliveryState, Message, MessageId } from "@aicommander/contracts";

/** A message as the UI holds it: server state, or a local send in flight / failed. */
export type ChatItem =
  | { local: false; message: Message }
  | { local: true; status: "sending" | "failed"; error?: string; message: Message };

const order = (a: ChatItem, b: ChatItem) =>
  a.message.timestamp < b.message.timestamp ? -1 : a.message.timestamp > b.message.timestamp ? 1 : a.message.id < b.message.id ? -1 : 1;

/** Server copies always win over local placeholders with the same id. */
export function mergeServerMessages(items: ChatItem[], incoming: Message[]): ChatItem[] {
  const byId = new Map<string, ChatItem>(items.map((i) => [i.message.id, i]));
  for (const m of incoming) byId.set(m.id, { local: false, message: m });
  return [...byId.values()].sort(order);
}

/** Replace the snapshot but keep local sends the server does not know about yet. */
export function replaceSnapshot(items: ChatItem[], snapshot: Message[]): ChatItem[] {
  const ids = new Set(snapshot.map((m) => m.id));
  const pending = items.filter((i) => i.local && !ids.has(i.message.id));
  return mergeServerMessages(pending, snapshot);
}

export function setDelivery(items: ChatItem[], id: MessageId, to: DeliveryState): ChatItem[] {
  return items.map((i) => (i.message.id === id ? { ...i, message: { ...i.message, deliveryState: to } } : i));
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
