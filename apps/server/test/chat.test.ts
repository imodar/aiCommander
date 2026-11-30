import { describe, expect, it } from "vitest";
import { mergeChat, parseClaudeScreen } from "../src/direct/chat";

const RULE = "─".repeat(60);
// The shape of a real Claude Code 2.1 screen in tmux (NBSP after ❯ and ⎿, as it prints them).
const SCREEN = [
  "  Tip: something from Claude Code",
  "",
  "❯ Run the command: echo hi . Then reply with two short paragraphs about why the sky looks blue,",
  "  and end with a 3 item bullet list of colours.",
  "",
  "  Ran 1 shell command",
  "",
  "● The command printed hi.",
  "",
  "  Sunlight looks white, but it is a mix of every colour, and each colour has its own wavelength. When",
  "  the light passes through the air it scatters.",
  "",
  "  - Blue",
  "  - Orange",
  "",
  "● Write(note.txt)",
  "  ⎿  Wrote 1 lines to note.txt",
  "",
  "✻ Cooked for 11s · done 7:38 AM",
  "",
  RULE,
  "❯ ",
  RULE,
  "  ⏸ manual mode on · ? for shortcuts",
];

describe("parseClaudeScreen", () => {
  it("reads the owner's message, the agent's reply and tool calls, without the input box", () => {
    const m = parseClaudeScreen(SCREEN);
    expect(m.map((x) => x.role)).toEqual(["you", "tool", "agent", "tool"]);
    expect(m[0]!.text).toBe("Run the command: echo hi . Then reply with two short paragraphs about why the sky looks blue, and end with a 3 item bullet list of colours.");
    expect(m[1]!.text).toBe("Ran 1 shell command");
    expect(m[2]!.text).toContain("The command printed hi.\n\nSunlight looks white");
    expect(m[2]!.text).toContain("When the light passes");
    expect(m[2]!.text).toContain("- Blue\n- Orange");
    expect(m[3]!.text).toBe("Write(note.txt)\nWrote 1 lines to note.txt");
    expect(m.some((x) => /Cooked|manual mode/.test(x.text))).toBe(false);
  });

  it("keeps a permission question as what the agent asks now", () => {
    const m = parseClaudeScreen([
      "❯ make a note",
      "",
      "● Write(note.txt)",
      "",
      RULE,
      " Create file",
      " note.txt",
      "╌".repeat(40),
      "  1 hello",
      "╌".repeat(40),
      " Do you want to create note.txt?",
      " ❯ 1. Yes",
      "   2. Yes, allow all edits during this session (shift+tab)",
      "   3. No",
    ]);
    const ask = m[m.length - 1]!;
    expect(ask.role).toBe("ask");
    expect(ask.text).toContain("Do you want to create note.txt?");
    expect(ask.text).toContain("❯ 1. Yes");
    expect(ask.text).toContain("3. No");
    expect(ask.text).not.toContain("╌");
  });
});

describe("mergeChat", () => {
  const a = { role: "you" as const, text: "one" };
  const b = { role: "agent" as const, text: "two" };
  const c = { role: "you" as const, text: "three" };
  it("keeps what scrolled off the screen", () => {
    expect(mergeChat([a, b], [b, c])).toEqual([a, b, c]);
  });
  it("lets the newest message grow", () => {
    expect(mergeChat([a, { role: "agent", text: "tw" }], [{ role: "agent", text: "two and more" }])).toEqual([a, { role: "agent", text: "two and more" }]);
  });
  it("never keeps a question that has gone", () => {
    expect(mergeChat([a, { role: "ask", text: "Do you want?" }], [a, b])).toEqual([a, b]);
  });
});

describe("parseClaudeScreen, a full-screen question", () => {
  it("shows Claude Code's trust question as an ask", () => {
    const m = parseClaudeScreen(["", RULE, " Accessing workspace:", "", " /tmp/proj", "", " ❯ No, exit", "   Yes, I trust this folder", "", " Enter to confirm · Esc to cancel"]);
    expect(m).toHaveLength(1);
    expect(m[0]!.role).toBe("ask");
    expect(m[0]!.text).toContain("Yes, I trust this folder");
  });
});
