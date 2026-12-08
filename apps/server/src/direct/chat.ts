import { isRule, restoreSanitized } from "../comms/pane";
/*
 * The conversation of a Claude Code session, read from its own screen (tmux scrollback). No model
 * reads or rewrites anything: the owner's lines are the lines after Claude Code's prompt mark, the
 * agent's replies are the blocks it prints after "●", tool calls are "● Tool(args)" with their
 * "⎿" output. The input box at the bottom and the spinner/status lines are left out.
 */

export interface ChatMessage {
  /** ask: a question Claude Code shows now (a permission prompt); answered with its keys. */
  role: "you" | "agent" | "tool" | "note" | "ask";
  text: string;
}

// The input box's border, also with a session name in it or with rounded corners (comms/pane.ts).
const RULE = { test: isRule };
const PROMPT = /^(?:│\s*)?[>❯][\s\u00a0]?(.*?)\s*│?$/;
const BULLET = /^●\s?(.*)$/;
const OUTPUT = /^\s*⎿\s*(.*)$/;
const TOOL = /^[A-Z][A-Za-z0-9_.:-]*(?:\(.*\)?)?\s*(?:…)?$/;
const SPINNER = /^[✻✽✢✳✶✦✧*·⏺◐◓◑◒]\s+\S.*(?:\bfor \d|…|\.\.\.|\(esc to interrupt|\d+s\b)/;
const BOX = /^[╭│╰╮╯┌└├]/;
const MAX_TOOL_LINES = 6;
/** Claude Code's folded tool groups ("Ran 2 shell commands", "Read 3 files", "Did not run 1 call"). */
const GROUP = /^ {2}(?:Ran|Did not run|Read|Edited|Wrote|Searched|Fetched|Listed|Updated|Created|Called|Used|Found)\b[^.]{0,70}$/;

/** Messages on a captured Claude Code screen, oldest first. Pure, for tests. */
export function parseClaudeScreen(raw: string[]): ChatMessage[] {
  let lines = restoreSanitized(raw.map((l) => l.replace(/\s+$/, ""))).lines;
  // The bottom of the screen is Claude Code's own: the input box (between two rules) or a question
  // (after one rule). The input box is left out; a question is kept, as what the agent asks now.
  let ask: string | null = null;
  let last = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 40); i--)
    if (RULE.test(lines[i]!)) {
      last = i;
      break;
    }
  if (last >= 0) {
    let cut = last;
    for (let i = last - 1; i >= Math.max(0, last - 6); i--) if (RULE.test(lines[i]!)) cut = i;
    const bottom = lines.slice(cut);
    if (bottom.some((l) => /Do you want|Would you like|Enter to confirm|❯\s*\d+\.\s/.test(l))) {
      ask = bottom
        .filter((l) => l.trim() && !RULE.test(l) && !/^\s*╌{4,}/.test(l))
        .map((l) => l.trim())
        .join("\n")
        .slice(0, 3000);
    }
    lines = lines.slice(0, cut);
  }
  const width = Math.max(40, ...lines.map((l) => l.length));

  const out: Array<ChatMessage & { parts: string[]; toolLines?: number }> = [];
  let cur = null as (typeof out)[number] | null;
  const start = (role: ChatMessage["role"], first: string) => {
    cur = { role, text: "", parts: [first] };
    out.push(cur);
  };
  let afterBlank = false;
  for (const line of lines) {
    if (!line.trim()) {
      if (cur && cur.parts[cur.parts.length - 1] !== "") cur.parts.push("");
      afterBlank = true;
      continue;
    }
    const blank = afterBlank;
    afterBlank = false;
    if (blank && GROUP.test(line)) {
      start("tool", line.trim());
      cur!.toolLines = 0;
      continue;
    }
    if (SPINNER.test(line) || BOX.test(line) || RULE.test(line)) {
      cur = null;
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = PROMPT.exec(line))) {
      start("you", m[1]!);
      continue;
    }
    if ((m = BULLET.exec(line))) {
      const body = m[1]!;
      if (TOOL.test(body)) {
        start("tool", body);
        cur!.toolLines = 0;
      } else start("agent", body);
      continue;
    }
    if ((m = OUTPUT.exec(line))) {
      const c = cur as (typeof out)[number] | null;
      if (c?.role === "tool") {
        if ((c.toolLines ?? 0) < MAX_TOOL_LINES) c.parts.push(m[1]!);
        else if (c.toolLines === MAX_TOOL_LINES) c.parts.push("…");
        c.toolLines = (c.toolLines ?? 0) + 1;
      } else if (c?.role === "agent") c.parts.push(m[1]!);
      else {
        start("note", m[1]!);
      }
      continue;
    }
    const c = cur as (typeof out)[number] | null;
    if (!c) continue;
    // Below the owner's message, an indented block after a blank line is Claude Code's, not theirs.
    if (c.role === "you" && blank) {
      start("note", line.trim());
      continue;
    }
    const text = line.replace(/^ {1,2}/, "");
    if (c.role === "tool") {
      if ((c.toolLines ?? 0) < MAX_TOOL_LINES) c.parts.push(text.trim());
      c.toolLines = (c.toolLines ?? 0) + 1;
      continue;
    }
    c.parts.push(text);
  }
  const msgs: ChatMessage[] = out.map((m) => ({ role: m.role, text: join(m.parts, width) })).filter((m) => m.text.length > 0);
  if (ask) msgs.push({ role: "ask", text: ask });
  return msgs;
}

/** Lines the terminal wrapped become one line again; short lines, lists and code stay apart. */
function join(parts: string[], width: number): string {
  let s = "";
  let prev = "";
  for (const p of parts) {
    if (p === "") {
      s += "\n\n";
      prev = "";
      continue;
    }
    const wrapped = prev && prev.length >= width * 0.6 && !/^(\s*[-*•]|\s*\d+[.)]|\s{2,}|```|\|)/.test(p) && !/[:.]$/.test(prev) ? " " : prev ? "\n" : "";
    s += wrapped + (wrapped === " " ? p.trimStart() : p);
    prev = p;
  }
  return s.replace(/\n{3,}/g, "\n\n").trim();
}

const same = (a: ChatMessage, b: ChatMessage) => a.role === b.role && a.text === b.text;
const settled = (m: ChatMessage[]) => m.filter((x) => x.role !== "ask");

/**
 * The conversation kept so far plus what the screen shows now. The screen holds only the last part
 * of the scrollback, so it is lined up with what was kept: the kept list up to where the screen
 * starts, then the screen (its last message may have grown since). Pure, for tests.
 */
export function mergeChat(keptAll: ChatMessage[], screen: ChatMessage[], max = 400): ChatMessage[] {
  // A question on screen is never kept: it is shown while it is there.
  const kept = settled(keptAll);
  if (!kept.length) return screen.slice(-max);
  if (!screen.length) return kept;
  // The screen's first message may be cut at the top: line up on it, else on the next one.
  for (const j of [0, 1, 2]) {
    if (j >= screen.length) break;
    for (let i = kept.length - 1; i >= 0; i--) {
      if (same(kept[i]!, screen[j]!)) return [...kept.slice(0, i), ...screen.slice(j)].slice(-max);
    }
  }
  // The newest kept message still growing: the screen continues from it.
  const last = kept[kept.length - 1]!;
  if (screen[0]!.role === last.role && screen[0]!.text.startsWith(last.text)) return [...kept.slice(0, -1), ...screen].slice(-max);
  return [...kept, ...screen].slice(-max);
}

/** The question Claude Code shows at the bottom of its screen now, with its numbered options (null = none). Pure, for tests. */
export function askOf(lines: string[] | null): { question: string; options: Array<{ key: string; label: string }> } | null {
  if (!lines) return null;
  const ask = parseClaudeScreen(lines).find((m) => m.role === "ask");
  if (!ask) return null;
  const options = [...ask.text.matchAll(/^(?:❯\s*)?([1-9])\.\s+(.+)$/gm)].map((x) => ({ key: x[1]!, label: x[2]!.slice(0, 200) }));
  const question = ask.text
    .split("\n")
    .filter((l) => !/^(?:❯\s*)?[1-9]\.\s+/.test(l))
    .join("\n")
    .trim()
    .slice(0, 1500);
  return { question, options: options.slice(0, 9) };
}
