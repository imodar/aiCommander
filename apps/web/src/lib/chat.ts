import type { DeliveryState, Message, MessageId } from "@aicommander/contracts";

/** A message as the UI holds it: server state, or a local send in flight / failed. */
export type ChatItem =
  | { local: false; message: Message }
  | { local: true; status: "sending" | "failed"; error?: string; message: Message };

const order = (a: ChatItem, b: ChatItem) =>
  a.message.timestamp < b.message.timestamp ? -1 : a.message.timestamp > b.message.timestamp ? 1 : a.message.id < b.message.id ? -1 : 1;

/*
 * Conversation state as a pure reducer (safe under React StrictMode, which
 * runs updaters twice). Inputs race: the snapshot (GET messages), the send
 * acknowledgement (POST), and the live stream (SSE) can land in any order.
 *
 *  - Messages are append-only, so the set of server messages is a union.
 *    Nothing ever removes a message we already received.
 *  - Delivery state follows event order, not a fixed rank: delivery can go
 *    failed -> dispatched on a retry. Every live event carries the stream
 *    sequence number of session/<sid>/messages; a change applies only if its
 *    seq is newer than the last one applied to that message.
 *  - Snapshots and POST responses carry no sequence number. They reflect
 *    every event the server had recorded when they were read, so they win
 *    over events received before the request started, and events received
 *    after it started are re-applied on top in seq order. If one of those is
 *    older than the snapshot, the newer event follows on the stream, so the
 *    state converges; a stream gap triggers a fresh snapshot (onResync).
 *  - Delivery changes for a message not known yet are kept and applied
 *    once the message arrives.
 *  - Only the newest event per message (highest seq) is kept. Replays only
 *    ever need that one, so nothing a pending snapshot depends on can be
 *    evicted, and memory grows with messages, not with events.
 */

export interface DeliveryEvent {
  id: MessageId;
  to: DeliveryState;
  /** Stream sequence number (session/<sid>/messages). */
  seq: number;
  /** Local receive counter, to tell which events a snapshot may predate. */
  rx: number;
}

export interface ChatState {
  readonly items: readonly ChatItem[];
  /** Last applied stream seq per message. */
  readonly seqOf: Readonly<Record<string, number>>;
  /** Newest delivery event per message id (highest seq). */
  readonly latest: Readonly<Record<string, DeliveryEvent>>;
}

export type ChatAction =
  /** GET messages or a POST acknowledgement; `startedRx` = receive counter when the request began. */
  | { type: "snapshot"; messages: readonly Message[]; startedRx: number }
  | { type: "appended"; message: Message; seq: number; rx: number }
  | { type: "delivery"; event: DeliveryEvent }
  | { type: "local"; item: ChatItem & { local: true } };

export const initialChat: ChatState = { items: [], seqOf: {}, latest: {} };

function withServer(items: readonly ChatItem[], m: Message): ChatItem[] {
  let found = false;
  const out = items.map((i) => {
    if (i.message.id !== m.id) return i;
    found = true;
    return { local: false as const, message: m };
  });
  if (!found) out.push({ local: false, message: m });
  return out.sort(order);
}

/** Apply logged events for `ids` that pass `pick`, newest seq per message, if newer than what is applied. */
function replay(state: ChatState, ids: ReadonlySet<string>, pick: (e: DeliveryEvent) => boolean): ChatState {
  const latest = new Map<string, DeliveryEvent>();
  for (const id of ids) {
    const e = state.latest[id];
    if (e && pick(e)) latest.set(id, e);
  }
  if (latest.size === 0) return state;
  const seqOf = { ...state.seqOf };
  const items = state.items.map((i) => {
    const e = latest.get(i.message.id);
    if (!e || i.local) return i;
    seqOf[e.id] = Math.max(seqOf[e.id] ?? 0, e.seq);
    return { ...i, message: { ...i.message, deliveryState: e.to } };
  });
  return { ...state, items, seqOf };
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case "local": {
      const { item } = action;
      // Never downgrade a server-confirmed copy back to a local placeholder.
      if (state.items.some((i) => i.message.id === item.message.id && !i.local)) return state;
      const rest = state.items.filter((i) => i.message.id !== item.message.id);
      return { ...state, items: [...rest, item].sort(order) };
    }
    case "snapshot": {
      let items = state.items;
      const ids = new Set<string>();
      for (const m of action.messages) {
        items = withServer(items, m);
        ids.add(m.id);
      }
      // A snapshot may predate events received after its request started: re-apply those (by seq).
      return replay({ ...state, items }, ids, (e) => e.rx > action.startedRx);
    }
    case "appended": {
      const { message, seq } = action;
      const existing = state.items.find((i) => i.message.id === message.id && !i.local);
      const applied = state.seqOf[message.id] ?? 0;
      if (existing && applied >= seq) return state;
      // The append itself carries the state at append time; a copy we already hold
      // (snapshot or POST ack) is at least as new, so keep its delivery state.
      const copy = existing ? { ...message, deliveryState: existing.message.deliveryState } : message;
      const next: ChatState = { ...state, items: withServer(state.items, copy), seqOf: { ...state.seqOf, [message.id]: seq } };
      return replay(next, new Set([message.id]), (e) => e.seq > seq);
    }
    case "delivery": {
      const e = action.event;
      const prev = state.latest[e.id];
      const latest = !prev || e.seq > prev.seq ? { ...state.latest, [e.id]: e } : state.latest;
      const applied = state.seqOf[e.id] ?? 0;
      const known = state.items.some((i) => i.message.id === e.id && !i.local);
      if (!known || e.seq <= applied) return latest === state.latest ? state : { ...state, latest };
      return {
        latest,
        seqOf: { ...state.seqOf, [e.id]: e.seq },
        items: state.items.map((i) => (i.message.id === e.id && !i.local ? { ...i, message: { ...i.message, deliveryState: e.to } } : i)),
      };
    }
  }
}

export const deliveryLabel: Record<DeliveryState, string> = {
  persisted: "Saved",
  dispatched: "Sent to runtime",
  delivered: "Delivered",
  failed: "Delivery failed",
  unknown: "Delivery unknown",
};
