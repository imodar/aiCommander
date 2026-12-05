import { TowerSettings } from "@aicommander/contracts";
import { useEffect, useState } from "react";
import { towerApi, type TowerSettingsResponse } from "../../api/tower";
import { Drawer } from "../Drawer";
import { Field, fieldClass, KV } from "../OpsKit";
import { Button } from "../ui";
import { Empty, errMessage, usePlainLoad } from "./shared";

interface Form {
  planRef: string;
  deadline: string;
  gateNames: string;
  laneCapacity: string;
  taskDirs: string;
  evidenceDirs: string;
  modulesFile: string;
  roadmapFile: string;
}

const toForm = (s: TowerSettings): Form => ({
  planRef: s.planRef ?? "",
  deadline: s.deadline ?? "",
  gateNames: s.gateNames.join("\n"),
  laneCapacity: s.laneCapacity === null ? "" : String(s.laneCapacity),
  taskDirs: s.taskDirs.join("\n"),
  evidenceDirs: s.evidenceDirs.join("\n"),
  modulesFile: s.modulesFile ?? "",
  roadmapFile: s.roadmapFile ?? "",
});

const lines = (v: string) =>
  v
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);
const orNull = (v: string) => (v.trim() ? v.trim() : null);

/** The form as the server's TowerSettings (validated here first, then by the server). */
export function fromForm(f: Form): unknown {
  return {
    planRef: orNull(f.planRef),
    deadline: orNull(f.deadline),
    gateNames: lines(f.gateNames),
    laneCapacity: f.laneCapacity.trim() === "" ? null : Number(f.laneCapacity),
    taskDirs: lines(f.taskDirs),
    evidenceDirs: lines(f.evidenceDirs),
    modulesFile: orNull(f.modulesFile),
    roadmapFile: orNull(f.roadmapFile),
  };
}

export function SettingsDrawer({ projectId, onClose, onSaved }: { projectId: string; onClose: () => void; onSaved: () => void }) {
  const [load] = usePlainLoad<TowerSettingsResponse>((s) => towerApi.settings(projectId, s), [projectId]);
  const [form, setForm] = useState<Form | null>(null);
  const [effective, setEffective] = useState<TowerSettingsResponse["effective"] | null>(null);
  const [issues, setIssues] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (load.state === "ready") {
      setForm(toForm(load.data.settings));
      setEffective(load.data.effective);
    }
  }, [load.state, load.data]);

  const field = (k: keyof Form) => ({
    value: form?.[k] ?? "",
    onChange: (e: { target: { value: string } }) => {
      setSaved(false);
      setForm((f) => (f ? { ...f, [k]: e.target.value } : f));
    },
  });

  const save = async () => {
    if (!form) return;
    setSaved(false);
    const parsed = TowerSettings.safeParse(fromForm(form));
    if (!parsed.success) {
      setIssues(parsed.error.issues.map((i) => `${i.path.join(".") || "settings"}: ${i.message}`));
      return;
    }
    setIssues([]);
    setSaving(true);
    try {
      const r = await towerApi.saveSettings(projectId, parsed.data);
      setForm(toForm(r.settings));
      setEffective(r.effective);
      setSaved(true);
      onSaved();
    } catch (e) {
      setIssues([errMessage(e)]);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer title="Control Tower settings" onClose={onClose}>
      {load.state === "loading" && <Empty>Loading the settings…</Empty>}
      {load.error && <p className="text-error">Could not load the settings: {load.error.message}</p>}
      {form && (
        <form
          className="flex flex-col gap-gutter-sm"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {effective && (
            <KV
              rows={[
                ["Repository", effective.repo ?? "Unknown (no repository linked)"],
                ["Plan ref in use", effective.planRef ?? "Unknown"],
              ]}
            />
          )}
          <Field label="Plan ref (branch with the canonical planning files; empty = default branch)">
            <input className={fieldClass} {...field("planRef")} placeholder="e.g. integration" />
          </Field>
          <Field label="Deadline (YYYY-MM-DD; empty = read from the roadmap)">
            <input className={fieldClass} {...field("deadline")} placeholder="2027-03-31" />
          </Field>
          <Field label="Merge gate names (one per line)">
            <textarea className={fieldClass} rows={2} {...field("gateNames")} />
          </Field>
          <Field label="GLM lane capacity (slots; empty = as the lane states)">
            <input className={fieldClass} inputMode="numeric" {...field("laneCapacity")} />
          </Field>
          <Field label="Task folders (one per line; * for one level of phase folders)">
            <textarea className={fieldClass} rows={2} {...field("taskDirs")} />
          </Field>
          <Field label="Evidence folders (one per line)">
            <textarea className={fieldClass} rows={4} {...field("evidenceDirs")} />
          </Field>
          <Field label="Modules file">
            <input className={fieldClass} {...field("modulesFile")} />
          </Field>
          <Field label="Roadmap file">
            <input className={fieldClass} {...field("roadmapFile")} />
          </Field>
          {issues.length > 0 && (
            <ul role="alert" className="text-error font-body text-body-sm list-disc ps-gutter-lg">
              {issues.map((i) => (
                <li key={i}>{i}</li>
              ))}
            </ul>
          )}
          {saved && (
            <p role="status" className="text-success font-body text-body-sm">
              Saved. The tower re-reads its sources with these settings.
            </p>
          )}
          <div className="flex gap-gutter-sm">
            <Button type="submit" variant="primary" disabled={saving}>
              {saving ? "Saving…" : "Save settings"}
            </Button>
            <Button onClick={onClose}>Close</Button>
          </div>
        </form>
      )}
    </Drawer>
  );
}
