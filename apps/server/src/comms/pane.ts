/*
 * What a native session's terminal is showing right now, decided from tmux's own facts (the pane's
 * current command) and the last lines of its screen. Pure, so every rule is tested on captured screens.
 *
 * Automated delivery may only ever type into `claude-idle`: Claude Code's own input box, empty, with
 * no permission prompt, question, dialog or shell in front of it. Everything else is reported with its
 * reason and the message stays queued. Unknown is never treated as idle.
 */

export type PaneClass =
  /** Claude Code's input box is empty and nothing else asks for input. The only state a wake may type into. */
  | "claude-idle"
  /** Claude Code is working on a turn ("esc to interrupt"). */
  | "claude-busy"
  /** A tool permission prompt is open (Yes / Yes, and don't ask again / No). */
  | "claude-permission"
  /** A question, menu or dialog (trust, theme, login, numbered choice) is open. */
  | "claude-dialog"
  /** Someone has text in the input box (the owner is typing, or an earlier wake was not submitted). */
  | "claude-typing"
  /** A plain shell runs in the pane: Claude Code is not running there. */
  | "shell"
  /** The pane is gone or its process ended. */
  | "dead"
  /** Not recognised. Never typed into. */
  | "unknown";

export interface PaneObservation {
  /** tmux #{pane_current_command}; "" when not known. */
  command: string;
  /** Captured lines (plain text); null when the screen could not be read. */
  lines: string[] | null;
  dead?: boolean;
}

export interface PaneVerdict {
  cls: PaneClass;
  /** One short sentence for people: why a message is or is not delivered now. */
  reason: string;
  /** Text in Claude Code's input box, when the box was found. */
  input?: string;
}

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ash", "fish", "ksh", "tcsh", "csh", "login"]);
/**
 * A horizontal border line of Claude Code's input box. Besides a plain rule it may carry text inside it
 * (a named session shows its name in the top border: "──── orch ─"), and older versions draw a rounded
 * box ("╭────╮", "╰────╯"). A border is mostly box-drawing characters and starts or ends with one.
 */
export function isRule(line: string): boolean {
  const t = line.trim();
  if (t.length < 8) return false;
  const box = (t.match(/[─━═╌]/g) ?? []).length;
  const visible = t.replace(/\s/g, "").length;
  return box >= 8 && box / visible >= 0.6 && /^[─━═╭╰┌└]/.test(t) && /[─━═╮╯┐┘]$/.test(t);
}
const RULE = { test: isRule };
const PROMPT = /^\s*(?:│\s*)?[❯>][\s ]?(.*?)\s*(?:│\s*)?$/;
const CLAUDE_UI = /Claude Code|\? for shortcuts|esc to interrupt|bypass permissions|accept edits on|auto-accept edits|plan mode on|manual mode on|auto mode on|shift\+tab to cycle|\/effort/i;
const BUSY = /esc to interrupt|ctrl\+c to interrupt/i;
const PERMISSION = /Do you want to (?:proceed|make this edit|create|allow|run|fetch|use)|Yes, and don't ask again|No, and tell Claude what to do|Allow (?:once|always)\b|Permission (?:rule|request)/i;
const DIALOG = /Do you trust the files|Choose the text style|Select login method|Press Enter to continue|Enter to confirm|❯\s*(?:✔\s*)?\d+\.\s|\(y\/n\)|Paste code here|Esc to cancel|I am using this for local development/i;

/** The input box: the last text line between two horizontal rules, starting with the prompt mark. */
function inputBox(lines: string[]): { found: boolean; text: string } {
  for (let i = lines.length - 1; i >= 2; i--) {
    if (!RULE.test(lines[i]!)) continue;
    // Walk up over the box's content lines to the rule above it.
    let j = i - 1;
    const body: string[] = [];
    while (j >= 0 && !RULE.test(lines[j]!) && i - j <= 12) body.unshift(lines[j--]!);
    if (j < 0 || !RULE.test(lines[j]!) || body.length === 0) continue;
    const first = PROMPT.exec(body[0]!.replace(/ /g, " "));
    if (!first) continue;
    const text = [first[1] ?? "", ...body.slice(1).map((l) => l.trim())].join("\n").trim();
    return { found: true, text };
  }
  return { found: false, text: "" };
}

export function classifyPane(o: PaneObservation): PaneVerdict {
  if (o.dead) return { cls: "dead", reason: "the session's process has ended" };
  const cmd = (o.command || "").trim().toLowerCase();
  if (o.lines === null) return { cls: "unknown", reason: "the session's screen could not be read" };
  const lines = o.lines.map((l) => l.replace(/\r/g, ""));
  while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
  const tail = lines.slice(-40);
  const text = tail.join("\n");
  const claudeCmd = cmd === "claude" || cmd === "node" || /^claude/.test(cmd) || /^\d+\.\d+\.\d+$/.test(cmd);
  if (SHELLS.has(cmd)) return { cls: "shell", reason: `a ${cmd} shell is running there, not Claude Code` };
  if (!claudeCmd && !CLAUDE_UI.test(text)) return { cls: "unknown", reason: cmd ? `"${cmd}" runs there, not recognised as Claude Code` : "nothing recognisable runs there" };
  if (BUSY.test(tail.slice(-12).join("\n"))) return { cls: "claude-busy", reason: "Claude Code is working on a turn" };
  if (PERMISSION.test(text)) return { cls: "claude-permission", reason: "Claude Code is waiting on a permission prompt" };
  const box = inputBox(tail);
  if (DIALOG.test(tail.slice(-25).join("\n")) && !box.found) return { cls: "claude-dialog", reason: "Claude Code shows a question or dialog" };
  if (!box.found) {
    // What was seen, without screen content: enough to tell a layout Commander does not know from a busy screen.
    const borders = tail.filter((l) => RULE.test(l)).length;
    const prompt = tail.some((l) => PROMPT.test(l.replace(/\u00a0/g, " ")) && /^\s*(?:│\s*)?[❯>]/.test(l));
    return { cls: "unknown", reason: `Claude Code's input box is not visible (border lines seen: ${borders}, prompt line seen: ${prompt ? "yes" : "no"})` };
  }
  if (box.text) return { cls: "claude-typing", reason: "there is text in Claude Code's input box", input: box.text };
  if (!CLAUDE_UI.test(text)) return { cls: "unknown", reason: "an input box is visible but Claude Code's status line is not" };
  return { cls: "claude-idle", reason: "Claude Code is ready for input", input: "" };
}

/**
 * The only text a wake types into a session. Fixed, ASCII, no digits (a digit could pick an option in
 * a menu that opened in between), no message content: the content is read by the agent itself, through
 * its authenticated check_inbox tool, which is also the receiver's acknowledgment.
 */
export const WAKE_TEXT = "Commander inbox: new messages are waiting for you. Call the check_inbox tool of the commander MCP server to read them, then answer each with reply_to_message.";
