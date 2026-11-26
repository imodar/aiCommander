import type { ReactNode } from "react";
import { ApiRequestError } from "../api/client";
import { Badge, Card, ErrorState, Loading, NotConnected, PageHeader, StateBox } from "../components/ui";

/*
 * Reference for the required UI states (Stitch: required_ui_error_states).
 * These are the real components every page uses, rendered with example
 * inputs so the owner can check wording, colour, dark mode and RTL in one
 * place. The page says plainly that it is a reference, not live data.
 */

const ex = (status: number, code: ApiRequestError["error"]["code"], message: string, retryable: boolean) =>
  new ApiRequestError(status, { code, message, retryable });

const noop = () => undefined;

export function States() {
  return (
    <div className="max-w-6xl mx-auto flex flex-col gap-gutter-lg">
      <PageHeader title="Interface states" subtitle="How each page shows loading, errors, missing integrations and empty data." actions={<Badge tone="warning">Reference only</Badge>} />
      <p role="note" className="font-body text-body-sm text-on-surface-variant">
        Every panel below is the component pages really use, rendered with an example message. None of it reflects the current state of your system.
      </p>
      <div className="grid gap-gutter-lg md:grid-cols-2">
        <Example label="Loading">
          <Loading label="Loading sessions…" />
        </Example>
        <Example label="Control plane disconnected (network, 502–504)">
          <ErrorState error={ex(0, "unavailable", "The control plane did not respond.", true)} onRetry={noop} what="sessions" />
        </Example>
        <Example label="Integration not connected (endpoint missing)">
          <NotConnected what="Approval Center" />
        </Example>
        <Example label="Permission denied (403)">
          <ErrorState error={ex(403, "forbidden", "Only the owner can archive sessions.", false)} what="session" />
        </Example>
        <Example label="Server error">
          <ErrorState error={ex(500, "internal", "Storage returned an unexpected error.", true)} onRetry={noop} what="project brain" />
        </Example>
        <Example label="Storage integrity problem">
          <ErrorState error={ex(500, "storage_corrupt", "A stored record failed its checksum. Writes are refused until it is repaired.", false)} what="messages" />
        </Example>
        <Example label="Empty">
          <StateBox icon="folder_open" title="No projects yet">Create a project to open sessions and start a conversation.</StateBox>
        </Example>
        <Example label="Unknown value">
          <div className="p-gutter-lg flex items-center gap-gutter-sm">
            <span className="font-label text-label-md">CPU load</span>
            <span className="font-mono text-mono-md text-on-surface-variant">Unknown</span>
            <span className="font-body text-body-sm text-on-surface-variant">Unknown values are never shown as zero.</span>
          </div>
        </Example>
      </div>
    </div>
  );
}

function Example({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Card className="overflow-hidden">
      <div className="px-gutter-md py-gutter-xs border-b border-outline-variant font-label text-label-sm text-on-surface-variant">Example: {label}</div>
      {children}
    </Card>
  );
}
