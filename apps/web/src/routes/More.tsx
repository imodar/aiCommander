import { NavLink, useParams } from "react-router-dom";
import { navItems } from "../components/Shell";
import { Icon, PageHeader } from "../components/ui";

/** Phone-sized index of every workspace (the bottom bar holds only five). */
export function More() {
  const { projectId } = useParams();
  return (
    <div className="max-w-xl mx-auto">
      <PageHeader title="All workspaces" subtitle={projectId ? undefined : "Choose a project to see project workspaces."} />
      <div className="flex flex-col gap-gutter-lg">
        {navItems(projectId).map((g) => {
          const items = g.items.filter((i) => !i.needsProject || projectId);
          if (!items.length) return null;
          return (
            <section key={g.group} className="flex flex-col gap-0.5">
              <h2 className="font-label text-label-sm text-on-surface-variant px-gutter-sm pb-1">{g.group}</h2>
              {items.map((it) => (
                <NavLink key={it.label} to={it.to} end={it.to === "/"} className={({ isActive }) => `flex items-center gap-gutter-sm px-gutter-sm py-2.5 rounded font-label text-label-md ${isActive ? "bg-primary text-on-primary" : "hover:bg-surface-container"}`}>
                  <Icon name={it.icon} />
                  {it.label}
                </NavLink>
              ))}
            </section>
          );
        })}
      </div>
    </div>
  );
}
