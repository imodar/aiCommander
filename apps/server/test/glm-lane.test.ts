import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { laneEnabled, readGlmLane, readLaneScreen, requestFields, scriptSetting } from "../src/direct/glm-lane";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" });

describe("GLM coder lane", () => {
  it("reads settings, the enabled flag and request fields", () => {
    expect(scriptSetting(': "${GLM_MAX_PARALLEL:=4}"       # at once\n: "${GLM_DAILY_CAP:=40}"', "GLM_DAILY_CAP")).toBe("40");
    expect(scriptSetting("GLM_DAILY_CAP=12\n", "GLM_DAILY_CAP")).toBe("12");
    expect(laneEnabled("lanes:\n  glm_coder:\n    enabled: true\n    max: 4\n  other:\n    enabled: false\n")).toBe(true);
    expect(laneEnabled("lanes:\n  glm_coder:\n    enabled: false\n")).toBe(false);
    expect(laneEnabled("lanes: {}\n")).toBeNull();
    expect(requestFields("---\nrole: backend-dev\nbranch: task/P2-9\ntitle: Port the router\n---\nbody")).toEqual({ summary: "Port the router", role: "backend-dev", branch: "task/P2-9" });
    expect(requestFields("# Fix the login form\n\nrole: frontend-dev\n").summary).toBe("Fix the login form");
  });

  it("shows the service's rounds: at work with their commits, waiting, answered", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "aic-glm-"));
    dirs.push(root);
    const base = path.join(root, "glm");
    const work = path.join(root, "plus");
    const origin = "https://github.com/imodar/plusINTRANET.git";
    await mkdir(path.join(base, "bin"), { recursive: true });
    await writeFile(path.join(base, "bin", "glm-coder-serve.sh"), "#!/bin/sh\n");
    await writeFile(path.join(base, "bin", "glm-coder-common.sh"), ': "${GLM_MAX_PARALLEL:=4}"\n: "${GLM_DAILY_CAP:=40}"\n');
    // The lane's trusted main checkout, fetched just now (the heartbeat).
    await mkdir(path.join(base, "main", ".plan"), { recursive: true });
    sh(path.join(base, "main"), "init", "-q");
    sh(path.join(base, "main"), "remote", "add", "origin", origin);
    await writeFile(path.join(base, "main", ".plan", "config.yaml"), "lanes:\n  glm_coder:\n    enabled: true\n");
    await writeFile(path.join(base, "main", ".git", "FETCH_HEAD"), "");
    // The work folder with three requests.
    await mkdir(path.join(work, ".doc", "requests", "code"), { recursive: true });
    sh(work, "init", "-q");
    sh(work, "remote", "add", "origin", origin);
    const req = path.join(work, ".doc", "requests", "code");
    await writeFile(path.join(req, "r-001"), "role: backend-dev\nbranch: task/P2-1\ntitle: Port the router\n");
    await writeFile(path.join(req, "r-002"), "role: frontend-dev\ntitle: Login form\n");
    await writeFile(path.join(req, "r-000"), "title: Old one\n");
    await writeFile(path.join(req, "r-000.outcome"), "status: done\npr: 41\n");
    await utimes(path.join(req, "r-000.outcome"), new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
    // r-001 is at work: its clone has a commit of its own and a file changing.
    const wt = path.join(base, "wt", "r-001");
    await mkdir(wt, { recursive: true });
    sh(wt, "init", "-q", "-b", "task/P2-1");
    await writeFile(path.join(wt, "a.ts"), "1");
    sh(wt, "add", "a.ts");
    sh(wt, "commit", "-q", "-m", "router: first slice");
    await writeFile(path.join(wt, "b.ts"), "2");

    const lane = (await readGlmLane(base, work))!;
    expect(lane).toMatchObject({ name: "glm-coder", alive: true, paused: null, parallel: 4, dailyCap: 40, startedToday: 1 });
    expect(lane.logFix).toMatch(/^setfacl -m u:\S+:x \S+\/runner$/);
    expect(lane.rounds.map((r) => [r.id, r.state])).toEqual([
      ["r-001", "working"],
      ["r-002", "queued"],
      ["r-000", "answered"],
    ]);
    expect(lane.rounds[0]).toMatchObject({ role: "backend-dev", branch: "task/P2-1", summary: "Port the router", commits: ["router: first slice"], uncommitted: 1, log: null });
    expect(lane.rounds[2]!.outcome).toBe("status: done pr: 41");

    // Readable logs (root made the runner folder passable) show each round's last lines.
    await mkdir(path.join(base, "runner", "log"), { recursive: true });
    await writeFile(path.join(base, "runner", "log", "r-001.log"), "start\nreading spec\nwriting router.ts\n");
    const withLog = (await readGlmLane(base, work))!;
    expect(withLog.logFix).toBeNull();
    expect(withLog.rounds[0]!.log).toEqual(["start", "reading spec", "writing router.ts"]);

    // The round's "screen": its log, or (log folder closed) what it committed and is changing.
    expect(await readLaneScreen(base, "r-001")).toMatchObject({ log: ["start", "reading spec", "writing router.ts"], logFix: null, activity: [expect.stringMatching(/^commit \w+ \d\d:\d\d  router: first slice$/), "changing ?? b.ts"] });
    await writeFile(path.join(base, "runner", "log", "serve.log"), "glm-coder-serve started\nstart r-001\n");
    expect((await readLaneScreen(base, "serve"))!.log).toEqual(["glm-coder-serve started", "start r-001"]);
    expect(await readLaneScreen(base, "../zai.key")).toBeNull();
    await rm(path.join(base, "runner"), { recursive: true });
    expect(await readLaneScreen(base, "r-001")).toMatchObject({ log: null, logFix: expect.stringMatching(/setfacl/) });

    // STOP pauses it; another repository's lane is not this project's.
    await writeFile(path.join(base, "STOP"), "");
    expect((await readGlmLane(base, work))!.paused).toMatch(/STOP/);
    sh(work, "remote", "set-url", "origin", "https://github.com/imodar/other.git");
    expect(await readGlmLane(base, work)).toBeNull();
    expect(await readGlmLane(path.join(root, "nothing"), work)).toBeNull();
  });
});
