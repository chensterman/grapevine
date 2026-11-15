import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { DevinNode, DevinSession } from "../src/index.ts";

/**
 * The two tables grapevine reads, as Devin CLI 3000.12 creates them. The rows below are written by
 * hand from Devin's schema and tool definitions; they are not a recording of a real session.
 */
const SCHEMA = `
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  working_directory TEXT NOT NULL,
  backend_type TEXT NOT NULL,
  model TEXT NOT NULL,
  agent_mode TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL, title TEXT, main_chain_id INTEGER, shell_last_seen_index INTEGER DEFAULT 0, cogs_json TEXT, workspace_dirs TEXT, hidden INTEGER NOT NULL DEFAULT 0, metadata TEXT);
CREATE TABLE message_nodes (
  row_id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  node_id INTEGER NOT NULL,
  parent_node_id INTEGER,
  chat_message TEXT NOT NULL,
  created_at INTEGER NOT NULL, metadata TEXT,
  FOREIGN KEY (session_id) REFERENCES sessions(id),
  UNIQUE(session_id, node_id)
);
`;

export const SESSION_ID = "devin-session-1";

const STARTED_AT = Date.UTC(2026, 10, 1, 18, 0, 0) / 1000;

/** A session that reads, edits, patches, runs a command and shares itself, with a rewound branch and a subagent. */
export function sessionRows(cwd = "/work/app"): { session: DevinSession; nodes: DevinNode[] } {
  const nodes: DevinNode[] = [];
  const add = (parent: number | null, message: Record<string, unknown>, metadata?: Record<string, unknown>) => {
    const id = nodes.length + 1;
    nodes.push({
      node_id: id,
      parent_node_id: parent,
      chat_message: JSON.stringify({ message_id: `message-${id}`, ...message }),
      created_at: STARTED_AT + id * 25,
      metadata: metadata ? JSON.stringify(metadata) : null,
    });
    return id;
  };
  const typed = (parent: number | null, content: string) =>
    add(parent, { role: "user", content, metadata: { is_user_input: true } });

  let last = add(null, { role: "system", content: "You are Devin, a coding agent." }, { is_system_prefix: true });
  last = typed(last, "Fix the webhook retry loop in src/webhooks/retry.ts so it backs off exponentially. Share this session.");
  last = add(last, { role: "user", content: "<rules>Call share_session only when the person asks.</rules>" });
  last = add(last, {
    role: "assistant",
    content: "I'll read the retry loop first.",
    tool_calls: [
      { id: "call-1", name: "read", arguments: { file_path: `${cwd}/src/webhooks/retry.ts` } },
      { id: "call-2", name: "read", arguments: JSON.stringify({ file_path: "src/webhooks/queue.ts" }) },
    ],
  });
  last = add(last, { role: "tool", tool_call_id: "call-1", content: "export async function retry() { /* fixed delay */ }" });
  last = add(last, {
    role: "assistant",
    content: "",
    tool_calls: [
      { id: "call-3", name: "mcp_call_tool", arguments: { server_name: "grapevine", tool_name: "share_session", arguments: {} } },
    ],
  });
  last = add(last, { role: "tool", tool_call_id: "call-3", content: "Sharing is on." });
  last = add(last, {
    role: "assistant",
    content: "",
    tool_calls: [
      {
        id: "call-4",
        name: "edit",
        arguments: { file_path: `${cwd}/src/webhooks/retry.ts`, old_string: "delay(1000)", new_string: "delay(backoff(attempt))" },
      },
      {
        id: "call-5",
        name: "apply_patch",
        arguments: "*** Begin Patch\n*** Add File: src/webhooks/backoff.ts\n+export const backoff = (n: number) => 2 ** n * 100;\n*** End Patch",
      },
      { id: "call-6", name: "exec", arguments: { command: "bun test src/webhooks" } },
    ],
  });
  last = add(last, { role: "tool", tool_call_id: "call-6", content: "3 pass, 0 fail" });
  const answered = add(last, { role: "assistant", content: "The retry loop now backs off exponentially." });
  last = typed(answered, "Also cap it at five attempts.");
  const head = add(last, { role: "assistant", content: "Capped at five attempts." });

  // A subagent's conversation is its own tree.
  const subagent = add(null, { role: "user", content: "Search for other retry loops." });
  add(subagent, {
    role: "assistant",
    content: "Subagent: found none.",
    tool_calls: [{ id: "call-7", name: "read", arguments: { file_path: `${cwd}/src/jobs/worker.ts` } }],
  });
  // The person sent this, then rewound to the message before it.
  typed(answered, "Actually, rewrite it in Rust.");

  return {
    session: {
      id: SESSION_ID,
      working_directory: cwd,
      main_chain_id: head,
      created_at: STARTED_AT,
      last_activity_at: STARTED_AT + 400,
    },
    nodes,
  };
}

/** Writes a Devin session database holding the session above. */
export function writeSessionsDb(path: string, cwd?: string): void {
  const { session, nodes } = sessionRows(cwd);
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec(SCHEMA);
  db.query(
    "INSERT INTO sessions (id, working_directory, backend_type, model, agent_mode, created_at, last_activity_at, main_chain_id) VALUES (?, ?, 'local', 'model', 'normal', ?, ?, ?)",
  ).run(session.id, session.working_directory ?? "", session.created_at ?? 0, session.last_activity_at ?? 0, session.main_chain_id ?? null);
  const insert = db.query(
    "INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at, metadata) VALUES (?, ?, ?, ?, ?, ?)",
  );
  for (const node of nodes) {
    insert.run(session.id, node.node_id, node.parent_node_id, node.chat_message, node.created_at, node.metadata ?? null);
  }
  db.close();
}
