import type { CreateProjectInput, Message, OpenSessionInput, Project, Session } from "@aicommander/contracts";
import { get, getObserved, post, seg } from "./client";
import type { AppendMessageRequest, LoginRequest, MeResponse } from "./types";

export const api = {
  login: (body: LoginRequest) => post<void>("/api/auth/login", body),
  logout: () => post<void>("/api/auth/logout"),
  me: (signal?: AbortSignal) => get<MeResponse>("/api/auth/me", signal),

  projects: (signal?: AbortSignal) => getObserved<Project[]>("/api/projects", signal),
  project: (pid: string, signal?: AbortSignal) => getObserved<Project>(`/api/projects/${seg(pid)}`, signal),
  createProject: (body: CreateProjectInput) => post<Project>("/api/projects", body).then((r) => r.data),

  sessions: (pid: string, signal?: AbortSignal) => getObserved<Session[]>(`/api/projects/${seg(pid)}/sessions`, signal),
  session: (pid: string, sid: string, signal?: AbortSignal) =>
    getObserved<Session>(`/api/projects/${seg(pid)}/sessions/${seg(sid)}`, signal),
  openSession: (pid: string, body: OpenSessionInput) =>
    post<Session>(`/api/projects/${seg(pid)}/sessions`, body).then((r) => r.data),

  /** Owner only. open | paused | archived | closed; the store enforces what each allows. */
  setSessionStatus: (pid: string, sid: string, to: Session["status"], reason?: string) =>
    post<Session>(`/api/projects/${seg(pid)}/sessions/${seg(sid)}/status`, { to, ...(reason ? { reason } : {}) }).then((r) => r.data),

  messages: (pid: string, sid: string, signal?: AbortSignal) =>
    getObserved<Message[]>(`/api/projects/${seg(pid)}/sessions/${seg(sid)}/messages`, signal),
  /** 201 = new, 200 = idempotent duplicate of an earlier attempt with the same id. */
  appendMessage: (pid: string, sid: string, body: AppendMessageRequest) =>
    post<Message>(`/api/projects/${seg(pid)}/sessions/${seg(sid)}/messages`, body).then((r) => r.data),

  brainIndex: <T>(pid: string, signal?: AbortSignal) => getObserved<T>(`/api/projects/${seg(pid)}/brain`, signal),
  brainDoc: <T>(pid: string, docId: string, signal?: AbortSignal) =>
    getObserved<T>(`/api/projects/${seg(pid)}/brain/${seg(docId)}`, signal),

  /** Owner-only. Reads the project's workspace source read-only. */
  importBrain: (pid: string, sourceIndex = 0) => post<unknown>(`/api/projects/${seg(pid)}/brain/import`, { sourceIndex }).then((r) => r.data),

  infra: <T>(path: string, signal?: AbortSignal) => getObserved<T>(`/api/infra/${path}`, signal),
};
