// Persistent assistant chat history per signed-in account.
// An account keeps its latest MAX_STORED_CHATS chats, each bounded to
// MAX_STORED_CHAT_MESSAGES rows so storage stays compact. Every read, write and
// delete is scoped to the owner. Confirmation tokens are never stored.

import type pg from "pg";
import { pool } from "./db.js";

export const MAX_STORED_CHATS = 50;
/** Per chat. */
export const MAX_STORED_CHAT_MESSAGES = 80;
export const MAX_CHAT_TITLE_LENGTH = 120;
export const CHAT_PREVIEW_LENGTH = 160;
export const MAX_STORED_CONTENT_LENGTH = 8000;

export interface StoredChatMessage {
  id: number;
  role: "user" | "assistant";
  content: string;
  tools: string[];
  suggestions: string[];
  created_at: string;
}

interface ChatMessageRow {
  id: string;
  role: "user" | "assistant";
  content: string;
  tools: string[] | null;
  suggestions: string[] | null;
  created_at: Date;
}

/** Strips signed confirmation tokens before persisting user messages. */
export function normalizeStoredUserMessage(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("chat-confirm ")) return "(confirmed the pending change)";
  if (trimmed.startsWith("chat-decline ")) return "(cancelled the pending change)";
  return trimmed.slice(0, MAX_STORED_CONTENT_LENGTH);
}

/** Normalizes assistant reply text to fit the stored column bounds. */
export function normalizeStoredAssistantMessage(raw: string): string {
  return raw.trim().slice(0, MAX_STORED_CONTENT_LENGTH);
}

/** A stored chat as its owner's list shows it. */
export interface ChatSummary {
  id: string;
  /** The first thing the person wrote. */
  title: string;
  /** The start of the newest message. */
  preview: string;
  last_message_at: string;
}

const CONTEXT_PREFIX = /^\[Context: [^\n]+\]\n/;

/** One line of text, cut by characters so an emoji is never split. */
function oneLine(text: string, max: number): string {
  return Array.from(text.replace(/\s+/g, " ").trim()).slice(0, max).join("");
}

/** The first message without the page context the web app may put before it. */
export function chatTitle(firstMessage: string): string {
  return oneLine(firstMessage.replace(CONTEXT_PREFIX, ""), MAX_CHAT_TITLE_LENGTH) || "…";
}

export async function listChats(sellerId: string): Promise<ChatSummary[]> {
  const { rows } = await pool.query<{
    id: string; title: string; last_message_at: Date; content: string | null;
  }>(
    `SELECT c.id, c.title, c.last_message_at, last.content
       FROM chats c
       LEFT JOIN LATERAL (
         SELECT m.content FROM chat_messages m WHERE m.chat_id = c.id ORDER BY m.id DESC LIMIT 1
       ) last ON true
      WHERE c.seller_id = $1
      ORDER BY c.last_message_at DESC, c.id
      LIMIT $2`,
    [sellerId, MAX_STORED_CHATS],
  );
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    preview: oneLine(row.content ?? "", CHAT_PREVIEW_LENGTH),
    last_message_at: row.last_message_at.toISOString(),
  }));
}

export async function ownsChat(sellerId: string, chatId: string): Promise<boolean> {
  const { rows } = await pool.query("SELECT 1 FROM chats WHERE id = $1 AND seller_id = $2", [
    chatId,
    sellerId,
  ]);
  return rows.length > 0;
}

/** Null when the chat is not this account's, whether or not it exists. */
export async function loadChat(
  sellerId: string,
  chatId: string,
): Promise<StoredChatMessage[] | null> {
  if (!(await ownsChat(sellerId, chatId))) return null;
  const { rows } = await pool.query<ChatMessageRow>(
    `SELECT id::text AS id, role, content, tools, suggestions, created_at
       FROM chat_messages
      WHERE chat_id = $1 AND seller_id = $2
      -- Qualified: a bare "id" here binds to the text alias above and sorts "9" after "88".
      ORDER BY chat_messages.id DESC
      LIMIT $3`,
    [chatId, sellerId, MAX_STORED_CHAT_MESSAGES],
  );
  return rows.reverse().map((row) => ({
    id: Number(row.id),
    role: row.role,
    content: row.content,
    tools: row.tools ?? [],
    suggestions: row.suggestions ?? [],
    created_at: row.created_at.toISOString(),
  }));
}

/** False when the chat is not this account's, whether or not it exists. */
export async function deleteChat(sellerId: string, chatId: string): Promise<boolean> {
  const result = await pool.query("DELETE FROM chats WHERE id = $1 AND seller_id = $2", [
    chatId,
    sellerId,
  ]);
  return (result.rowCount ?? 0) > 0;
}

async function latestChatId(db: pg.Pool | pg.PoolClient, sellerId: string): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    "SELECT id FROM chats WHERE seller_id = $1 ORDER BY last_message_at DESC, id LIMIT 1",
    [sellerId],
  );
  return rows[0]?.id ?? null;
}

/** The latest chat's messages: what a client that does not know about chats shows. */
export async function loadChatHistory(sellerId: string): Promise<StoredChatMessage[]> {
  const chatId = await latestChatId(pool, sellerId);
  return (chatId && (await loadChat(sellerId, chatId))) || [];
}

/**
 * Stores one question and its answer, and returns the chat they went to.
 *
 * `chatId` is an existing chat, null to start one, or undefined for the latest
 * chat (a client that does not know about chats). Returns null when nothing was
 * stored: an empty turn, or a chat that is gone, since a chat deleted while the
 * assistant was answering must not come back.
 */
export async function appendChatTurn(
  sellerId: string,
  turn: {
    userContent: string;
    assistantContent: string;
    tools?: readonly string[];
    suggestions?: readonly string[];
  },
  chatId?: string | null,
): Promise<string | null> {
  const userContent = normalizeStoredUserMessage(turn.userContent);
  const assistantContent = normalizeStoredAssistantMessage(turn.assistantContent);
  if (!userContent || !assistantContent) return null;

  const tools = (turn.tools ?? []).filter((t) => typeof t === "string" && t.length > 0).slice(0, 12);
  const suggestions = (turn.suggestions ?? [])
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .slice(0, 3);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const target = chatId === undefined ? await latestChatId(client, sellerId) : chatId;
    const { rows } = target
      ? await client.query<{ id: string }>(
          `UPDATE chats SET last_message_at = clock_timestamp()
            WHERE id = $1 AND seller_id = $2 RETURNING id`,
          [target, sellerId],
        )
      : await client.query<{ id: string }>(
          `INSERT INTO chats (seller_id, title, last_message_at)
           VALUES ($1, $2, clock_timestamp()) RETURNING id`,
          [sellerId, chatTitle(userContent)],
        );
    const storedIn = rows[0]?.id;
    if (!storedIn) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query(
      `INSERT INTO chat_messages (seller_id, chat_id, role, content)
       VALUES ($1, $2, 'user', $3)`,
      [sellerId, storedIn, userContent],
    );
    await client.query(
      `INSERT INTO chat_messages (seller_id, chat_id, role, content, tools, suggestions)
       VALUES ($1, $2, 'assistant', $3, $4::text[], $5::text[])`,
      [sellerId, storedIn, assistantContent, tools, suggestions],
    );
    await client.query(
      `DELETE FROM chat_messages
        WHERE chat_id = $1
          AND id NOT IN (
            SELECT id FROM chat_messages WHERE chat_id = $1 ORDER BY id DESC LIMIT $2
          )`,
      [storedIn, MAX_STORED_CHAT_MESSAGES],
    );
    if (!target) {
      await client.query(
        `DELETE FROM chats
          WHERE seller_id = $1
            AND id NOT IN (
              SELECT id FROM chats WHERE seller_id = $1
               ORDER BY last_message_at DESC, id LIMIT $2
            )`,
        [sellerId, MAX_STORED_CHATS],
      );
    }
    await client.query("COMMIT");
    return storedIn;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** "New chat" on a client that does not know about chats: removes only the latest one. */
export async function clearChatHistory(sellerId: string): Promise<void> {
  const chatId = await latestChatId(pool, sellerId);
  if (chatId) await deleteChat(sellerId, chatId);
}
