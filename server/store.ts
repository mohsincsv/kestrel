import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ChatSession, ChatSummary, Workspace } from "../shared/types.js";
import { KESTREL_HOME } from "./engine/crew.js";

const DATA_ROOT = KESTREL_HOME;
const WORKSPACES_FILE = join(DATA_ROOT, "workspaces.json");
const CHATS_DIR = join(DATA_ROOT, "chats");

function ensureDirs(): void {
  mkdirSync(DATA_ROOT, { recursive: true, mode: 0o700 });
  mkdirSync(CHATS_DIR, { recursive: true, mode: 0o700 });
}

function readJson<T>(filePath: string, fallback: T): T {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  ensureDirs();
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tmp, filePath);
}

export function listWorkspaces(): Workspace[] {
  ensureDirs();
  const items = readJson<Workspace[]>(WORKSPACES_FILE, []);
  return items.sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt));
}

export function getWorkspace(id: string): Workspace | null {
  return listWorkspaces().find((w) => w.id === id) ?? null;
}

export function saveWorkspace(workspace: Workspace): Workspace {
  const existing = listWorkspaces();
  const idx = existing.findIndex(
    (w) => w.id === workspace.id || w.path === workspace.path,
  );
  if (idx >= 0) {
    existing[idx] = { ...existing[idx], ...workspace };
  } else {
    existing.unshift(workspace);
  }
  writeJsonAtomic(WORKSPACES_FILE, existing);
  return existing[idx >= 0 ? idx : 0];
}

export function deleteWorkspace(id: string): boolean {
  const existing = listWorkspaces();
  const next = existing.filter((w) => w.id !== id);
  if (next.length === existing.length) return false;
  writeJsonAtomic(WORKSPACES_FILE, next);
  return true;
}

function chatFilePath(chatId: string): string {
  const safe = chatId.replace(/[^a-zA-Z0-9_-]/g, "");
  return join(CHATS_DIR, `${safe}.json`);
}

// Chat files written before engines existed have no `engine`; they are Claude Code chats.
function readChatFile(fp: string): ChatSession | null {
  const raw = readJson<(Omit<ChatSession, "engine"> & { engine?: ChatSession["engine"] }) | null>(fp, null);
  return raw ? { ...raw, engine: raw.engine ?? "claude-code" } : null;
}

export function getChat(chatId: string): ChatSession | null {
  ensureDirs();
  const fp = chatFilePath(chatId);
  if (!existsSync(fp)) return null;
  return readChatFile(fp);
}

export function saveChat(chat: ChatSession): ChatSession {
  writeJsonAtomic(chatFilePath(chat.id), chat);
  return chat;
}

export function deleteChat(chatId: string): boolean {
  const fp = chatFilePath(chatId);
  if (!existsSync(fp)) return false;
  try {
    unlinkSync(fp);
    return true;
  } catch {
    return false;
  }
}

export function listChatsForWorkspace(
  workspaceId: string,
  activeChatIds: Set<string>,
): ChatSummary[] {
  ensureDirs();
  const summaries: ChatSummary[] = [];
  for (const name of readdirSync(CHATS_DIR)) {
    if (!name.endsWith(".json")) continue;
    const chat = readChatFile(join(CHATS_DIR, name));
    if (!chat || chat.workspaceId !== workspaceId) continue;
    const lastMsg = chat.messages[chat.messages.length - 1];
    const preview = lastMsg
      ? lastMsg.text.replace(/\s+/g, " ").trim().slice(0, 110)
      : "Empty conversation";
    summaries.push({
      id: chat.id,
      workspaceId: chat.workspaceId,
      title: chat.title,
      engine: chat.engine,
      agentId: chat.agentId,
      modelTier: chat.modelTier,
      effort: chat.effort,
      permissionMode: chat.permissionMode,
      messageCount: chat.messages.length,
      preview,
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt,
      running: activeChatIds.has(chat.id),
    });
  }
  return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
