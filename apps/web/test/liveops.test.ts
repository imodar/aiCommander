import { newId, type EventEnvelope } from "@aicommander/contracts";
import { describe, expect, it } from "vitest";
import { reduceOps } from "../src/routes/LiveOps";
import { owner, projectId } from "./fixtures";

const base = { schemaVersion: 1, stream: `project/${projectId}`, projectId, recordedAt: "2026-11-26T10:00:00.000Z", actor: owner } as const;

describe("operations reducer", () => {
  it("tracks intent → result and keeps unknown outcomes visible", () => {
    const op = newId("operation");
    let ops = reduceOps(new Map(), {
      ...base, id: newId("event"), seq: 1, occurredAt: "2026-11-26T10:00:00.000Z", type: "operation.intent",
      payload: { operationId: op, action: "agent.dispatch", payloadHash: "a".repeat(64) },
    } as EventEnvelope);
    expect(ops.get(op)?.outcome).toBe("running");
    ops = reduceOps(ops, {
      ...base, id: newId("event"), seq: 2, occurredAt: "2026-11-26T10:00:05.000Z", type: "operation.result",
      payload: { operationId: op, outcome: "unknown" },
    } as EventEnvelope);
    expect(ops.get(op)).toMatchObject({ outcome: "unknown", action: "agent.dispatch", endedAt: "2026-11-26T10:00:05.000Z" });
  });
});
