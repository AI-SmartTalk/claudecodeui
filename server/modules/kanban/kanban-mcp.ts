#!/usr/bin/env node
// MCP stdio server that lets an agent read and fill the project's kanban board.
//
// Spawned by the agent CLI (Claude, Codex…) with the project as working
// directory; every tool call is forwarded to the CloudCLI server, which
// resolves the board from that directory. Deliberately dependency-free so it
// starts fast and runs from source (tsx) or compiled (node) alike.

type JsonRpcRequest = {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
};

type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

const apiUrl = (process.env.CLOUDCLI_KANBAN_API_URL || 'http://127.0.0.1:3001/api/kanban-mcp').replace(/\/$/, '');
const apiToken = process.env.CLOUDCLI_KANBAN_MCP_TOKEN || '';
const API_TIMEOUT_MS = 30_000;

const COLUMN_SCHEMA = {
  type: 'string',
  enum: ['backlog', 'todo', 'in_progress', 'ai_test', 'review', 'done'],
  description: 'Board column: backlog (not planned), todo (ready for an agent), in_progress, ai_test (the agent is verifying its own work), review (ready for the human to test), done.',
};

const PROVIDER_SCHEMA = {
  type: 'string',
  enum: ['claude', 'codex', 'cursor', 'opencode'],
  description: 'Agent for this card. Use provider="codex" to assign Codex. Omit to use the board default on creation or keep the current agent on update.',
};

const MODEL_SCHEMA = {
  type: ['string', 'null'],
  description: 'Model for the chosen agent. Null resets to its default. Changing provider resets the previous model unless a new one is supplied.',
};

const CARD_REF_SCHEMA = {
  type: 'string',
  description: 'Card id, or the ticket key of an imported card (e.g. SHOP-42).',
};

const SCHEDULED_AT_SCHEMA = {
  type: ['string', 'null'],
  description: 'Schedule the card: at that time it goes to "todo" on its own and its agent starts (when the usage quota is free, e.g. at night). '
    + 'Give "HH:MM" for the next time that clock time comes in the user\'s local time ("tonight at 2" = "02:00", "at midnight" = "00:00"), '
    + 'or "YYYY-MM-DD HH:MM" in local time for a given day ("tomorrow 2am" = tomorrow\'s date + " 02:00"), or ISO 8601 with offset. '
    + 'null or "" cancels the schedule. Until then the card waits outside "todo". The result gives the exact time retained (scheduledAtLocal) and the current time (now).',
};

const SCHEDULED_COLUMN_SCHEMA = {
  type: 'string',
  enum: ['todo', 'in_progress'],
  description: 'Where the schedule puts the card at that time: "todo" (default: queued for the autopilot, one card at a time) or "in_progress" (its agent starts right away, in parallel with the others). Only used with scheduledAt.',
};

const tools: ToolDefinition[] = [
  {
    name: 'kanban_list_cards',
    description: 'List the cards of the kanban board of the current project (id, ticket key, title, column, provider, model, agent status, short description). Use it before creating cards to avoid duplicates.',
    inputSchema: {
      type: 'object',
      properties: {
        column: COLUMN_SCHEMA,
        query: { type: 'string', description: 'Optional text to filter titles and descriptions.' },
      },
    },
  },
  {
    name: 'kanban_get_card',
    description: 'Read one card in full: description, comments, attachments, linked conversations.',
    inputSchema: { type: 'object', properties: { card: CARD_REF_SCHEMA }, required: ['card'] },
  },
  {
    name: 'kanban_create_card',
    description: 'Create a card on the board of the current project. Write the description in markdown: context, what to do, acceptance criteria, how to test, files involved. New cards go to the backlog unless a column is given.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short imperative title (one line).' },
        description: { type: 'string', description: 'Markdown description of the work.' },
        column: COLUMN_SCHEMA,
        provider: PROVIDER_SCHEMA,
        model: MODEL_SCHEMA,
        scheduledAt: SCHEDULED_AT_SCHEMA,
        scheduledColumn: SCHEDULED_COLUMN_SCHEMA,
      },
      required: ['title', 'description'],
    },
  },
  {
    name: 'kanban_update_card',
    description: 'Update a card: provider (agent), model, title, description, column or schedule (scheduledAt). Moving a card to in_progress launches its agent right away, in parallel with the other cards in progress (refused with a clear message when the project already runs its maximum of parallel agents). Moving a card to todo leaves it to the autopilot queue (one card at a time). Moving a card linked to Jira also moves its ticket. Moving a scheduled card by hand cancels its schedule.',
    inputSchema: {
      type: 'object',
      properties: {
        card: CARD_REF_SCHEMA,
        title: { type: 'string' },
        description: { type: 'string' },
        column: COLUMN_SCHEMA,
        provider: PROVIDER_SCHEMA,
        model: MODEL_SCHEMA,
        scheduledAt: SCHEDULED_AT_SCHEMA,
        scheduledColumn: SCHEDULED_COLUMN_SCHEMA,
      },
      required: ['card'],
    },
  },
  {
    name: 'kanban_comment',
    description: 'Add a comment to a card, as the agent, optionally with files (screenshots, test output) shown to the author as proof. It does not relaunch any agent.',
    inputSchema: {
      type: 'object',
      properties: {
        card: CARD_REF_SCHEMA,
        body: { type: 'string', description: 'Markdown comment.' },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Absolute paths of files on this machine to attach (screenshots: png, jpg, webp, gif; or logs). Copied into the card, at most 10 files of 10 MB each.',
        },
      },
      required: ['card', 'body'],
    },
  },
  {
    name: 'kanban_run_card',
    description: 'Launch or resume the dedicated agent of a card, in the card\'s own conversation (for example "resume the development" or "rerun the tests and fix failures"). Pending user comments on the card are delivered with it. Returns once the agent has started: the card becomes `running`. Refuses if an agent is already working on the card, unless `restart` is true. Only cards of this project are accepted. Ask the user to confirm before calling it.',
    inputSchema: {
      type: 'object',
      properties: {
        card: CARD_REF_SCHEMA,
        prompt: { type: 'string', description: 'Optional instruction for the agent, sent instead of the default follow-up (e.g. "rerun the tests and fix what fails").' },
        newSession: { type: 'boolean', description: 'Start a fresh conversation instead of resuming the card\'s existing one. Default false.' },
        restart: { type: 'boolean', description: 'Only set when the user explicitly asks: stop the agent currently working on the card, then relaunch it. Default false.' },
      },
      required: ['card'],
    },
  },
  {
    name: 'kanban_stop_card',
    description: 'Stop the agent currently working on a card; the card goes back to idle and keeps its conversation. Does nothing if no agent is working on it. Only cards of this project are accepted. Ask the user to confirm before calling it.',
    inputSchema: { type: 'object', properties: { card: CARD_REF_SCHEMA }, required: ['card'] },
  },
];

async function callKanbanApi(toolName: string, input: Record<string, unknown>): Promise<unknown> {
  if (!apiToken) {
    throw new Error('CLOUDCLI_KANBAN_MCP_TOKEN is not configured.');
  }
  const response = await fetch(`${apiUrl}/tools/${encodeURIComponent(toolName)}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
    // The server finds the board from the directory the agent works in.
    body: JSON.stringify({ ...input, cwd: process.cwd() }),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  const data = await response.json().catch(() => ({})) as { success?: boolean; data?: unknown; error?: unknown };
  if (!response.ok || data.success === false) {
    const error = data.error as { message?: string } | string | undefined;
    throw new Error((typeof error === 'string' ? error : error?.message) || `Kanban API request failed (${response.status})`);
  }
  return data.data;
}

async function handleMessage(message: JsonRpcRequest): Promise<unknown> {
  if (message.method === 'initialize') {
    return {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'cloudcli-kanban', version: '1.0.0' },
    };
  }
  if (message.method === 'tools/list') {
    return { tools };
  }
  if (message.method === 'tools/call') {
    const params = message.params || {};
    const name = typeof params.name === 'string' ? params.name : '';
    if (!tools.some((tool) => tool.name === name)) {
      throw new Error(`Unknown tool: ${name}`);
    }
    const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
    try {
      const result = await callKanbanApi(name, args);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      // A tool error the model can read and recover from, rather than a protocol failure.
      return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
    }
  }
  if (message.method.startsWith('notifications/')) {
    return undefined;
  }
  throw new Error(`Unsupported method: ${message.method}`);
}

function writeMessage(message: Record<string, unknown>): void {
  // MCP stdio: one JSON-RPC message per line.
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let newlineIndex: number;
  while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
    const raw = buffer.slice(0, newlineIndex).trim();
    buffer = buffer.slice(newlineIndex + 1);
    if (!raw) continue;
    void (async () => {
      let request: JsonRpcRequest;
      try {
        request = JSON.parse(raw) as JsonRpcRequest;
      } catch (error) {
        writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: String(error) } });
        return;
      }
      try {
        const result = await handleMessage(request);
        if (request.id !== undefined) writeMessage({ jsonrpc: '2.0', id: request.id, result });
      } catch (error) {
        if (request.id !== undefined) {
          writeMessage({
            jsonrpc: '2.0',
            id: request.id,
            error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
          });
        }
      }
    })();
  }
});
