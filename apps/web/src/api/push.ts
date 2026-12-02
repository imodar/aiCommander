import { request } from "./client";

/* Owner notifications on this device (Web Push). The server only knows the push service's address. */

export interface PushDevice {
  id: string;
  label: string;
  createdAt: string;
  lastOkAt?: string;
  lastError?: string;
}

export interface PushConfig {
  available: boolean;
  reason?: string;
  publicKey?: string;
  devices: PushDevice[];
}

export const pushApi = {
  config: () => request<PushConfig>("/api/push/config").then((r) => r.data),
  subscribe: (endpoint: string, label: string) => request<{ id: string }>("/api/push/subscriptions", { method: "POST", body: { endpoint, label } }).then((r) => r.data),
  unsubscribe: (endpoint: string) => request<void>("/api/push/unsubscribe", { method: "POST", body: { endpoint } }).then(() => undefined),
  remove: (id: string) => request<void>(`/api/push/subscriptions/${encodeURIComponent(id)}`, { method: "DELETE" }).then(() => undefined),
  test: () => request<{ devices: Array<{ id: string; ok: boolean; status: number | null }> }>("/api/push/test", { method: "POST", body: {} }).then((r) => r.data),
};
