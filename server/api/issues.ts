import type { ConversationMessage, Issue, IssueProject, IssueStatus } from "../../shared/types.js";
import { type Actor, insertMessage, listAll } from "./conversations.js";
import { ApiError, db, newId, now, transaction } from "./db.js";

export const ISSUE_STATUSES = ["backlog", "todo", "in_progress", "in_review", "done", "canceled"] as const satisfies readonly IssueStatus[];

/** Prefix for issues filed without a project. */
const DEFAULT_KEY_PREFIX = "KES";

interface IssueRow {
  id: string;
  workspace_id: string;
  key: string;
  title: string;
  body: string;
  status: IssueStatus;
  assignee_id: string | null;
  project_id: string | null;
  created_at: string;
  updated_at: string;
}

function toIssue(row: IssueRow): Issue {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    key: row.key,
    title: row.title,
    body: row.body,
    status: row.status,
    assigneeId: row.assignee_id,
    projectId: row.project_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface ProjectRow {
  id: string;
  workspace_id: string;
  key: string;
  name: string;
  created_at: string;
}

const toProject = (row: ProjectRow): IssueProject => ({ id: row.id, workspaceId: row.workspace_id, key: row.key, name: row.name, createdAt: row.created_at });

export function listProjects(workspaceId: string): IssueProject[] {
  return (db.prepare("SELECT * FROM issue_projects WHERE workspace_id = ? ORDER BY key").all(workspaceId) as unknown as ProjectRow[]).map(toProject);
}

export function createProject(workspaceId: string, input: { key: string; name: string }): IssueProject {
  return transaction(() => {
    const key = input.key.trim().toUpperCase();
    if (db.prepare("SELECT 1 FROM issue_projects WHERE workspace_id = ? AND key = ?").get(workspaceId, key)) {
      throw new ApiError(409, `Project ${key} already exists`);
    }
    const id = newId("prj");
    db.prepare("INSERT INTO issue_projects (id, workspace_id, key, name, created_at) VALUES (?, ?, ?, ?, ?)").run(id, workspaceId, key, input.name.trim(), now());
    return toProject(db.prepare("SELECT * FROM issue_projects WHERE id = ?").get(id) as unknown as ProjectRow);
  });
}

function projectIn(workspaceId: string, projectId: string): ProjectRow {
  const row = db.prepare("SELECT * FROM issue_projects WHERE id = ? AND workspace_id = ?").get(projectId, workspaceId) as ProjectRow | undefined;
  if (!row) throw new ApiError(400, `Project ${projectId} is not in this workspace`);
  return row;
}

export function getIssue(id: string): Issue {
  const row = db.prepare("SELECT * FROM issues WHERE id = ?").get(id) as IssueRow | undefined;
  if (!row) throw new ApiError(404, `Issue ${id} not found`);
  return toIssue(row);
}

export interface IssueFilter {
  status?: IssueStatus;
  assigneeId?: string;
  projectId?: string;
  q?: string;
}

export function listIssues(workspaceId: string, filter: IssueFilter): Issue[] {
  const rows = db
    .prepare(
      `SELECT * FROM issues WHERE workspace_id = $ws
       AND ($status IS NULL OR status = $status)
       AND ($assignee IS NULL OR assignee_id = $assignee)
       AND ($project IS NULL OR project_id = $project)
       AND ($q IS NULL OR instr(lower(title || ' ' || body || ' ' || key), lower($q)) > 0)
       ORDER BY rowid DESC`,
    )
    .all({ ws: workspaceId, status: filter.status ?? null, assignee: filter.assigneeId ?? null, project: filter.projectId ?? null, q: filter.q ?? null });
  return (rows as unknown as IssueRow[]).map(toIssue);
}

export interface IssueFields {
  title: string;
  body: string;
  status: IssueStatus;
  assigneeId: string | null;
  projectId: string | null;
}

export function createIssue(workspaceId: string, input: Pick<IssueFields, "title"> & Partial<IssueFields>): Issue {
  return transaction(() => {
    const prefix = input.projectId ? projectIn(workspaceId, input.projectId).key : DEFAULT_KEY_PREFIX;
    const { n } = db
      .prepare("SELECT COALESCE(MAX(CAST(substr(key, length($prefix) + 2) AS INTEGER)), 0) + 1 AS n FROM issues WHERE workspace_id = $ws AND key LIKE $prefix || '-%'")
      .get({ ws: workspaceId, prefix }) as { n: number };
    const id = newId("iss");
    const stamp = now();
    db.prepare(
      "INSERT INTO issues (id, workspace_id, key, title, body, status, assignee_id, project_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, workspaceId, `${prefix}-${n}`, input.title.trim(), input.body ?? "", input.status ?? "todo", input.assigneeId ?? null, input.projectId ?? null, stamp, stamp);
    return getIssue(id);
  });
}

export function updateIssue(id: string, patch: Partial<IssueFields>): Issue {
  return transaction(() => {
    const next = { ...getIssue(id), ...patch };
    if (patch.projectId) projectIn(next.workspaceId, patch.projectId);
    db.prepare("UPDATE issues SET title = ?, body = ?, status = ?, assignee_id = ?, project_id = ?, updated_at = ? WHERE id = ?").run(
      next.title.trim(),
      next.body,
      next.status,
      next.assigneeId,
      next.projectId,
      now(),
      id,
    );
    return getIssue(id);
  });
}

export function issueComments(id: string): ConversationMessage[] {
  return listAll("issue", getIssue(id).id);
}

export function commentOnIssue(id: string, input: { actor: Actor; body: string; parentId?: string | null }): ConversationMessage {
  const issue = getIssue(id);
  return insertMessage({ workspaceId: issue.workspaceId, subjectKind: "issue", subjectId: issue.id, parentId: input.parentId ?? null, actor: input.actor, body: input.body });
}
