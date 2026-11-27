import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Kpi } from "../src/components/Kpi";

afterEach(() => vi.unstubAllGlobals());

describe("Kpi", () => {
  it("shows the final number at once when the user prefers reduced motion", () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} }));
    render(<Kpi label="Open sessions" icon="forum" value={42} />);
    const n = screen.getByText("42");
    expect(n.getAttribute("data-count-to")).toBe("42");
  });

  it("shows Unknown, never 0, when the value is unknown", () => {
    render(<Kpi label="Pending approvals" icon="verified_user" value={null} />);
    expect(screen.getByText("Unknown")).toBeTruthy();
    expect(screen.queryByText("0")).toBeNull();
  });

  it("counts up to the value when motion is allowed", async () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }));
    render(<Kpi label="Projects" icon="folder_managed" value={7} />);
    expect(await screen.findByText("7", {}, { timeout: 2000 })).toBeTruthy();
  });
});
