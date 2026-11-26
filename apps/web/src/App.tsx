import { lazy, Suspense, type ReactNode } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useParams } from "react-router-dom";
import { AuthProvider, useAuth } from "./auth/AuthContext";
import { Shell } from "./components/Shell";
import { Button, Loading, StateBox } from "./components/ui";
import { CommandRoom } from "./routes/CommandRoom";
import { Infra } from "./routes/Infra";
import { LiveOps } from "./routes/LiveOps";
import { Login } from "./routes/Login";
import { Projects } from "./routes/Projects";

// Markdown rendering (marked + DOMPurify) is only needed on the Brain screen.
const Brain = lazy(() => import("./routes/Brain").then((m) => ({ default: m.Brain })));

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
  return <Navigate to={`/p/${encodeURIComponent(projectId)}/chat`} replace />;
}

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route element={<RequireAuth><Shell /></RequireAuth>}>
        <Route index element={<Projects />} />
        <Route path="infra" element={<Infra />} />
        <Route path="p/:projectId">
          <Route index element={<ProjectIndex />} />
          <Route path="chat" element={<CommandRoom />} />
          <Route path="chat/:sessionId" element={<CommandRoom />} />
          <Route path="ops" element={<LiveOps />} />
          <Route path="brain" element={<Suspense fallback={<Loading />}><Brain /></Suspense>} />
          <Route path="brain/:docId" element={<Suspense fallback={<Loading />}><Brain /></Suspense>} />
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
