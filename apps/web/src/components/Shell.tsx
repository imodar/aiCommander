import type { Project } from "@aicommander/contracts";
import { useEffect, useState, type ReactNode } from "react";
import { NavLink, Outlet, useLocation, useNavigate, useParams } from "react-router-dom";
import { api } from "../api/endpoints";
import type { StreamStatus } from "../api/events";
import type { IconName } from "../icons";
import { useAuth } from "../auth/AuthContext";
import { useApprovalSummary, useObserved, useProjectEvents, usePersistentState } from "../lib/hooks";
import { NeedsYou } from "./NeedsYou";
import { Button, Dot, Icon, type Tone } from "./ui";

interface NavItem {
  to: string;
  icon: IconName;
  label: string;
  short: string;
  needsProject?: boolean;
}

export interface NavGroup {
  group: string;
  items: NavItem[];
}

/** What is always in the sidebar: the projects and the one screen to work in a project. */
export function mainItems(pid: string | undefined): NavItem[] {
  const p = pid ? `/p/${encodeURIComponent(pid)}` : "";
  return [
    { to: "/", icon: "home", label: "Overview", short: "Home" },
    { to: "/projects", icon: "folder_managed", label: "Projects", short: "Projects" },
    { to: `${p}/work`, icon: "terminal", label: "Work", short: "Work", needsProject: true },
  ];
}

/** Everything else, behind the Advanced menu (nothing was removed). */
export function navItems(pid: string | undefined): NavGroup[] {
  const p = pid ? `/p/${encodeURIComponent(pid)}` : "";
  return [
    {
      group: "Workspace",
      items: [
        { to: `${p}/chat`, icon: "forum", label: "Command Room", short: "Chat", needsProject: true },
        { to: `${p}/sessions`, icon: "chat", label: "Sessions", short: "Sessions", needsProject: true },
        { to: `${p}/ops`, icon: "monitoring", label: "Live Operations", short: "Live Ops", needsProject: true },
        { to: `${p}/tower`, icon: "sensors", label: "Control Tower", short: "Tower", needsProject: true },
        { to: `${p}/setup`, icon: "deployed_code", label: "Project setup", short: "Setup", needsProject: true },
      ],
    },
    {
      group: "Intelligence",
      items: [
        { to: `${p}/steering`, icon: "edit", label: "Steering", short: "Steering", needsProject: true },
        { to: `${p}/brain`, icon: "menu_book", label: "Project Brain", short: "Brain", needsProject: true },
        { to: `${p}/instructions`, icon: "rule", label: "Effective Instructions", short: "Instructions", needsProject: true },
        { to: `${p}/agents`, icon: "smart_toy", label: "Agent Studio", short: "Agents", needsProject: true },
        { to: `${p}/team`, icon: "checklist", label: "Team & tasks", short: "Tasks", needsProject: true },
      ],
    },
    {
      group: "Infrastructure",
      items: [
        { to: "/infra", icon: "dns", label: "Servers & Docker", short: "Infra" },
        { to: `${p}/environments`, icon: "stacks", label: "Environments", short: "Environments", needsProject: true },
        { to: `${p}/endpoints`, icon: "account_tree", label: "Endpoints", short: "Endpoints", needsProject: true },
        { to: "/connections", icon: "hub", label: "Connections", short: "Connections" },
        { to: "/providers", icon: "swap_horiz", label: "Providers & Runtimes", short: "Providers" },
        { to: "/accounts", icon: "key", label: "Accounts & Keys", short: "Accounts" },
      ],
    },
    {
      group: "Governance",
      items: [
        { to: `${p}/approvals`, icon: "verified_user", label: "Approval Center", short: "Approvals", needsProject: true },
        { to: "/security", icon: "shield", label: "Security & Audit", short: "Audit" },
        { to: "/recovery", icon: "backup", label: "Backup & Recovery", short: "Recovery" },
        { to: `${p}/analytics`, icon: "analytics", label: "Analytics", short: "Analytics", needsProject: true },
        { to: "/states", icon: "grid_view", label: "Interface states", short: "States" },
      ],
    },
  ];
}

/** Bottom bar on phones: Home, Work, Approvals, More (every other page is in More). */
function mobileItems(pid: string | undefined): NavItem[] {
  const p = pid ? `/p/${encodeURIComponent(pid)}` : "";
  const items: NavItem[] = [{ to: "/", icon: "home", label: "Overview", short: "Home" }];
  if (pid) {
    items.push(
      { to: `${p}/work`, icon: "terminal", label: "Work", short: "Work" },
      { to: `${p}/approvals`, icon: "verified_user", label: "Approval Center", short: "Approvals" },
    );
  } else {
    items.push({ to: "/projects", icon: "folder_managed", label: "Projects", short: "Projects" });
  }
  items.push({ to: pid ? `${p}/more` : "/more", icon: "more_horiz", label: "More", short: "More" });
  return items;
}

export const streamTone: Record<StreamStatus, Tone> = { live: "success", connecting: "neutral", reconnecting: "warning", offline: "error" };
export const streamLabel: Record<StreamStatus, string> = {
  live: "Live events connected",
  connecting: "Connecting to live events",
  reconnecting: "Reconnecting to live events",
  offline: "Live events disconnected",
};

function ThemeDirToggles() {
  const [theme, setTheme] = usePersistentState<"light" | "dark">(
    "ac.theme",
    document.documentElement.classList.contains("dark") ? "dark" : "light",
  );
  const [dir, setDir] = usePersistentState<"ltr" | "rtl">("ac.dir", document.documentElement.dir === "rtl" ? "rtl" : "ltr");
  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);
  useEffect(() => {
    document.documentElement.dir = dir;
  }, [dir]);
  const cls = "w-9 h-9 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-surface-container";
  return (
    <>
      <button type="button" className={cls} aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`} onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
        <Icon name={theme === "dark" ? "light_mode" : "dark_mode"} />
      </button>
      <button type="button" className={cls} aria-label={`Switch to ${dir === "rtl" ? "left-to-right" : "right-to-left"} layout`} onClick={() => setDir(dir === "rtl" ? "ltr" : "rtl")}>
        <Icon name="format_textdirection_r_to_l" />
      </button>
    </>
  );
}

function ProjectPicker({ current }: { current: Project | null }) {
  const nav = useNavigate();
  const [projects] = useObserved((s) => api.projects(s), []);
  const list = projects.state === "ready" ? (projects.data ?? []) : [];
  return (
    <label className="flex flex-col gap-gutter-xs">
      <span className="font-label text-label-sm text-on-surface-variant px-gutter-xs">Active project</span>
      <select
        className="w-full px-gutter-md py-2 rounded-full bg-surface-container-lowest border border-transparent focus-visible:border-primary font-title text-title-sm"
        value={current?.id ?? ""}
        onChange={(e) => e.target.value && nav(`/p/${encodeURIComponent(e.target.value)}/work`)}
      >
        <option value="">{list.length ? "Choose a project" : "No projects"}</option>
        {list.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Workspace a path belongs to, ignoring ids inside it (/p/:pid/chat/:sid -> "p:<pid>:chat"). */
export function sectionKey(pathname: string): string {
  const parts = pathname.split("/").filter(Boolean);
  return parts[0] === "p" ? `p:${parts[1] ?? ""}:${parts[2] ?? ""}` : (parts[0] ?? "");
}

export function Shell() {
  const location = useLocation();
  const { projectId } = useParams();
  const { auth, logout } = useAuth();
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const signOut = () => {
    setLogoutError(null);
    logout().catch((e: unknown) => setLogoutError(`Sign-out failed, you are still signed in. ${e instanceof Error ? e.message : ""}`));
  };
  const [collapsed, setCollapsed] = usePersistentState<"0" | "1">("ac.sidebar", "0");
  const [project] = useObserved(projectId ? (s) => api.project(projectId, s) : null, [projectId]);
  const current = project.state === "ready" ? project.data : null;
  const stream = useProjectEvents(projectId, {});
  const groups = navItems(projectId);
  const mains = mainItems(projectId).filter((it) => !it.needsProject || projectId);
  const [advanced, setAdvanced] = usePersistentState<"0" | "1">("ac.advanced", "0");
  const advancedOpen = advanced === "1" || groups.some((g) => g.items.some((it) => it.to !== "/" && location.pathname.startsWith(it.to) && (!it.needsProject || projectId)));
  const mini = collapsed === "1";
  const approvals = useApprovalSummary();
  const pendingHere = projectId ? (approvals?.byProject[projectId] ?? 0) : 0;
  const badgeFor = (it: NavItem) => (it.to.endsWith("/approvals") ? pendingHere : 0);

  const linkCls = ({ isActive }: { isActive: boolean }) =>
    `flex items-center gap-gutter-sm px-gutter-md py-2 rounded-full font-label text-label-lg transition-colors duration-100 ${
      isActive ? "bg-primary text-on-primary font-semibold" : "text-on-surface-variant hover:bg-surface-container hover:text-on-surface"
    } ${mini ? "justify-center" : ""}`;

  return (
    <div className="min-h-screen flex bg-surface">
      <aside
        className={`hidden lg:flex ${mini ? "w-20" : "w-60"} shrink-0 h-screen sticky top-0 bg-surface border-e border-outline-variant flex-col justify-between transition-[width] duration-200 ease-surface-enter`}
      >
        <div className="flex flex-col gap-gutter-md p-gutter-md overflow-y-auto">
          <div className={`flex items-center ${mini ? "justify-center" : "justify-between"} gap-gutter-sm pb-gutter-sm`}>
            {!mini && (
              <div className="flex items-center gap-gutter-sm min-w-0">
                <div className="w-9 h-9 rounded-full bg-primary text-on-primary flex items-center justify-center shrink-0">
                  <Icon name="terminal" size={18} />
                </div>
                <div className="flex flex-col min-w-0">
                  <span className="font-headline text-headline-md">AI Command</span>
                  <span className="font-label text-label-sm text-on-surface-variant">Self-Hosted Ops</span>
                </div>
              </div>
            )}
            <button
              type="button"
              aria-label={mini ? "Expand sidebar" : "Collapse sidebar"}
              aria-expanded={!mini}
              onClick={() => setCollapsed(mini ? "0" : "1")}
              className="w-9 h-9 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-surface-container"
            >
              <Icon name="dock_to_left" className="flip-rtl" />
            </button>
          </div>
          {!mini && <ProjectPicker current={current} />}
          <nav aria-label="Primary navigation" className="flex flex-col gap-gutter-md">
            <div className="flex flex-col gap-0.5">
              {mains.map((it) => (
                <NavLink key={it.label} to={it.to} end={it.to === "/"} className={linkCls} title={mini ? it.label : undefined}>
                  <Icon name={it.icon} />
                  {!mini && <span className="flex-1">{it.label}</span>}
                </NavLink>
              ))}
            </div>
            <button
              type="button"
              aria-expanded={advancedOpen}
              onClick={() => setAdvanced(advancedOpen ? "0" : "1")}
              className={`flex items-center gap-gutter-sm px-gutter-md py-2 rounded-full font-label text-label-md text-on-surface-variant hover:bg-surface-container ${mini ? "justify-center" : ""}`}
              title="Advanced pages"
            >
              <Icon name="more_horiz" />
              {!mini && <span className="flex-1 text-start">Advanced</span>}
            </button>
            {advancedOpen && groups.map((g) => {
              const visible = g.items.filter((it) => !it.needsProject || projectId);
              if (!visible.length) return null;
              return (
                <div key={g.group} className="flex flex-col gap-0.5">
                  {!mini && <span className="font-label text-label-sm text-on-surface-variant px-gutter-sm pb-1">{g.group}</span>}
                  {visible.map((it) => (
                    <NavLink key={it.label} to={it.to} end={it.to === "/"} className={linkCls} title={mini ? it.label : undefined}>
                      <Icon name={it.icon} />
                      {!mini && <span className="flex-1">{it.label}</span>}
                      {badgeFor(it) > 0 && (
                        <span aria-label={`${badgeFor(it)} pending`} className="min-w-5 h-5 px-1 rounded-full bg-error text-on-error font-label text-label-sm flex items-center justify-center">
                          {badgeFor(it)}
                        </span>
                      )}
                    </NavLink>
                  ))}
                </div>
              );
            })}
          </nav>
        </div>
        <div className="p-gutter-md flex flex-col gap-gutter-xs">
          {!mini && auth.status === "signed-in" && (
            <span className="font-label text-label-sm text-on-surface-variant truncate">Signed in as {auth.actor.displayName ?? auth.actor.id}</span>
          )}
          <button type="button" onClick={signOut} className={linkCls({ isActive: false })}>
            <Icon name="logout" className="flip-rtl" />
            {!mini && <span>Sign out</span>}
          </button>
        </div>
      </aside>

      <div className="flex-1 min-w-0 flex flex-col">
        <header className="sticky top-0 z-20 h-14 bg-surface border-b border-outline-variant px-gutter-md lg:px-gutter-xl flex items-center justify-between gap-gutter-sm">
          <div className="flex items-center gap-gutter-sm min-w-0">
            <div className="lg:hidden w-8 h-8 rounded-full bg-primary text-on-primary flex items-center justify-center shrink-0">
              <Icon name="terminal" size={16} />
            </div>
            <span className="font-title text-title-sm truncate">{current?.name ?? (projectId ? "…" : "All projects")}</span>
            {projectId && <Dot tone={streamTone[stream]} label={streamLabel[stream]} />}
            {projectId && stream !== "live" && (
              <span className="font-label text-label-sm text-on-surface-variant hidden sm:inline">{streamLabel[stream]}</span>
            )}
          </div>
          <div className="flex items-center gap-gutter-xs shrink-0">
            <NeedsYou />
            <ThemeDirToggles />
            <button
              type="button"
              className="lg:hidden w-9 h-9 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-surface-container"
              aria-label="Sign out"
              onClick={signOut}
            >
              <Icon name="logout" className="flip-rtl" />
            </button>
          </div>
        </header>
        {logoutError && (
          <div role="alert" className="flex items-center justify-between gap-gutter-sm px-gutter-md py-gutter-xs bg-error-container text-on-error-container font-body text-body-sm">
            <span>{logoutError}</span>
            <span className="flex gap-gutter-xs shrink-0">
              <Button onClick={signOut} className="py-0.5">Retry</Button>
              <Button variant="ghost" onClick={() => setLogoutError(null)} className="py-0.5">Dismiss</Button>
            </span>
          </div>
        )}
        <main className="flex-1 min-w-0 p-page-margin lg:p-gutter-xl pb-24 lg:pb-gutter-xl">
          <div key={sectionKey(location.pathname)} className="page-enter">
            <Outlet />
          </div>
        </main>
      </div>

      <MobileNav items={mobileItems(projectId)} badgeFor={badgeFor} />
    </div>
  );
}

function MobileNav({ items, badgeFor }: { items: NavItem[]; badgeFor: (it: NavItem) => number }) {
  return (
    <nav
      aria-label="Mobile navigation"
      className="lg:hidden fixed bottom-0 inset-x-0 z-20 h-16 box-content bg-surface border-t border-outline-variant px-gutter-sm grid items-center"
      style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))`, paddingBottom: "env(safe-area-inset-bottom)" }}
    >
      {items.map((it) => (
        <NavLink
         
          key={it.label}
          to={it.to}
          end={it.to === "/"}
          className={({ isActive }) => `flex flex-col items-center justify-center gap-0.5 py-1 ${isActive ? "text-primary" : "text-on-surface-variant"}`}
        >
          {({ isActive }) => (
            <>
              <span className="relative">
                <Icon name={it.icon} size={20} filled={isActive} />
                {badgeFor(it) > 0 && (
                  <span aria-label={`${badgeFor(it)} pending`} className="absolute -top-1 -end-2 min-w-4 h-4 px-0.5 rounded-full bg-error text-on-error text-[10px] leading-4 text-center">
                    {badgeFor(it)}
                  </span>
                )}
              </span>
              <span className="font-label text-label-sm">{it.short}</span>
            </>
          )}
        </NavLink>
      ))}
    </nav>
  );
}

export function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="flex flex-col gap-gutter-sm">
      <div className="flex items-center justify-between gap-gutter-sm">
        <h2 className="font-title text-title-md">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

