import { lazy, Suspense, type ReactNode } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useParams } from "react-router-dom";
import { AuthProvider, useAuth } from "./auth/AuthContext";
import { Shell } from "./components/Shell";
import { Button, Loading, StateBox } from "./components/ui";
import { CommandRoom } from "./routes/CommandRoom";
import { Infra } from "./routes/Infra";
import { LiveOps } from "./routes/LiveOps";
import { Login } from "./routes/Login";
import { Connections } from "./routes/Connections";
import { Environments } from "./routes/Environments";
import { Home } from "./routes/Home";
import { ImportWizard } from "./routes/ImportWizard";
import { Instructions } from "./routes/Instructions";
import { More } from "./routes/More";
import { AgentDetail, AgentStudio } from "./routes/AgentStudio";
import { TeamTasks } from "./routes/TeamTasks";
import { Analytics } from "./routes/Analytics";
import { Approvals } from "./routes/Approvals";
import { Endpoints } from "./routes/Endpoints";
import { Providers } from "./routes/Providers";
import { Accounts } from "./routes/Accounts";
import { Recovery } from "./routes/Recovery";
import { Security } from "./routes/Security";
import { ProjectSetup } from "./routes/ProjectSetup";
import { Projects } from "./routes/Projects";
import { Sessions } from "./routes/Sessions";
import { States } from "./routes/States";
import { Workspace } from "./routes/Workspace";

// Markdown rendering (marked + DOMPurify) is only needed on the Brain screen.
const Brain = lazy(() => import("./routes/Brain").then((m) => ({ default: m.Brain })));
// Steering previews Markdown with the same renderer.
const Steering = lazy(() => import("./routes/Steering").then((m) => ({ default: m.Steering })));
// The Factory Control Tower is large and renders Markdown (task bodies, evidence files).
const Tower = lazy(() => import("./routes/Tower").then((m) => ({ default: m.Tower })));

function RequireAuth({ children }: { children: ReactNode }) {
  const { auth, recheck } = useAuth();
  const loc = useLocation();
  if (auth.status === "checking") return <Loading label="Checking session…" />;
  if (auth.status === "unreachable")
    return (
      <StateBox icon="cloud_off" tone="warning" title="Control plane disconnected" action={<Button onClick={recheck}>Retry</Button>}>
        {auth.message}
      </StateBox>
    );
  if (auth.status === "signed-out") return <Navigate to="/login" replace state={{ from: loc.pathname }} />;
  return <>{children}</>;
}

function ProjectIndex() {
  const { projectId = "" } = useParams();
  return <Navigate to={`/p/${encodeURIComponent(projectId)}/work`} replace />;
}

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route element={<RequireAuth><Shell /></RequireAuth>}>
        <Route index element={<Home />} />
        <Route path="projects" element={<Projects />} />
        <Route path="import" element={<ImportWizard />} />
        <Route path="infra" element={<Infra />} />
        <Route path="connections" element={<Connections />} />
        <Route path="providers" element={<Providers />} />
        <Route path="accounts" element={<Accounts />} />
        <Route path="agents" element={<AgentStudio />} />
        <Route path="agents/:agentId" element={<AgentDetail />} />
        <Route path="security" element={<Security />} />
        <Route path="recovery" element={<Recovery />} />
        <Route path="states" element={<States />} />
        <Route path="more" element={<More />} />
        <Route path="p/:projectId">
          <Route index element={<ProjectIndex />} />
          <Route path="work" element={<Workspace />} />
          <Route path="chat" element={<CommandRoom />} />
          <Route path="chat/:sessionId" element={<CommandRoom />} />
          <Route path="sessions" element={<Sessions />} />
          <Route path="ops" element={<LiveOps />} />
          <Route path="tower" element={<Suspense fallback={<Loading />}><Tower /></Suspense>} />
          <Route path="instructions" element={<Instructions />} />
          <Route path="agents" element={<AgentStudio />} />
          <Route path="agents/:agentId" element={<AgentDetail />} />
          <Route path="environments" element={<Environments />} />
          <Route path="endpoints" element={<Endpoints />} />
          <Route path="approvals" element={<Approvals />} />
          <Route path="analytics" element={<Analytics />} />
          <Route path="more" element={<More />} />
          <Route path="brain" element={<Suspense fallback={<Loading />}><Brain /></Suspense>} />
          <Route path="brain/:docId" element={<Suspense fallback={<Loading />}><Brain /></Suspense>} />
          <Route path="setup" element={<ProjectSetup />} />
          <Route path="team" element={<TeamTasks />} />
          <Route path="steering" element={<Suspense fallback={<Loading />}><Steering /></Suspense>} />
          <Route path="steering/:docId" element={<Suspense fallback={<Loading />}><Steering /></Suspense>} />
        </Route>
        <Route path="*" element={<StateBox icon="explore_off" title="Page not found" />} />
      </Route>
    </Routes>
  );
}

export function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <AppRoutes />
      </BrowserRouter>
    </AuthProvider>
  );
}
