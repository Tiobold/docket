import { createInterface } from 'node:readline';
import { Client, ClientError, loadConfig, saveConfig, browserLogin, openBrowser } from './client.js';
import { NAME } from './name.js';

// `docket mcp`: an MCP server on stdio (newline-delimited JSON-RPC 2.0), so any MCP-capable agent can file intents, take
// attempts and submit work. It is a thin layer over the HTTP API, with the same token: the agent can do exactly what its
// token allows, nothing more.

const INSTRUCTIONS = `Docket is how you land code in this repository. You do not push to the main branch, open pull requests or merge.
1. docket_list_intents to see what is open, or docket_file_intent to file one (a title saying what should be true when it is done, and a description that is the spec: why, and how you will know it is done). The repository's docket.json may require a title format or a description; a refusal says what is missing.
2. docket_start_attempt on an intent: you get your own branch and a lease. Follow the "next" steps it returns (fetch, switch, commit, push the branch).
3. docket_submit the attempt. Docket merges your branch onto the newest base, checks the scope and runs the checks on that merge result, then merges it, asks a person, or hands it back. By default the call waits for the verdict.
4. Read the result's status. merged: done. conflict: the base moved, merge it into your branch, push, submit again. failed: read reason and evidence.checks[].output, fix, push, submit again. awaiting-approval: a person decides; stop or wait with docket_wait.
Never work around a refusal by pushing elsewhere: the refusal is the policy.`;

const str = { type: 'string' };
const TOOLS = [
  { name: 'docket_whoami', description: 'Who this token is, and which repository the server manages.', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'docket_list_intents', description: 'Intents (units of work) with their attempts. Defaults to open ones.',
    inputSchema: { type: 'object', properties: { status: { type: 'string', enum: ['open', 'merged', 'abandoned', 'expired', 'reverted', 'all'] } } },
  },
  {
    name: 'docket_file_intent', description: 'File a new intent: what should be true when the work is done, with its spec as the description. Optionally scope it to paths (globs). The repository may refuse an intent that lacks what its docket.json requires (a ticket key in the title, a spec in the description); the refusal says what.',
    inputSchema: { type: 'object', required: ['title'], properties: { title: str, description: str, paths: { type: 'array', items: str }, base: { ...str, description: 'target branch; defaults to the default branch' } } },
  },
  { name: 'docket_show', description: 'An intent (with its attempts) or an attempt (with evidence and next steps), by id.', inputSchema: { type: 'object', required: ['id'], properties: { id: str } } },
  {
    name: 'docket_start_attempt', description: 'Start an attempt at an intent: creates your branch from the newest base and a lease. Returns the branch and the next steps.',
    inputSchema: { type: 'object', required: ['intent'], properties: { intent: str, model: { ...str, description: 'the model doing the work, recorded with the attempt' } } },
  },
  {
    name: 'docket_submit', description: 'Submit an attempt (push your branch first). Waits for the verdict unless wait is false.',
    inputSchema: { type: 'object', required: ['attempt'], properties: { attempt: str, notes: { ...str, description: 'what you did and how you tested it' }, wait: { type: 'boolean' }, timeoutSec: { type: 'number' } } },
  },
  {
    name: 'docket_wait', description: 'Wait until an attempt leaves the queue (merged, conflict, failed, awaiting-approval...), up to timeoutSec.',
    inputSchema: { type: 'object', required: ['attempt'], properties: { attempt: str, timeoutSec: { type: 'number' } } },
  },
  { name: 'docket_abandon', description: 'Give up an attempt (or an intent you filed). Its work is archived, not lost.', inputSchema: { type: 'object', required: ['id'], properties: { id: str, reason: str } } },
  { name: 'docket_queue', description: 'What the merge queue is doing, and what waits for a person.', inputSchema: { type: 'object', properties: {} } },
];

async function callTool(client, name, a = {}) {
  switch (name) {
    case 'docket_whoami': return client.whoami();
    case 'docket_list_intents': return client.intents(a.status === 'all' ? null : a.status ?? 'open');
    case 'docket_file_intent': return client.file({ title: a.title, description: a.description, paths: a.paths, base: a.base });
    case 'docket_show':
      try { return await client.attempt(a.id); } catch (e) { if (e.status !== 404) throw e; return client.intent(a.id); }
    case 'docket_start_attempt': return client.start(a.intent, { model: a.model });
    case 'docket_submit': {
      const r = await client.submit(a.attempt, { notes: a.notes });
      return a.wait === false ? r : client.waitFor(a.attempt, { timeoutSec: a.timeoutSec ?? 900 });
    }
    case 'docket_wait': return client.waitFor(a.attempt, { timeoutSec: a.timeoutSec ?? 600 });
    case 'docket_abandon': return client.abandon(a.id, { reason: a.reason });
    case 'docket_queue': return client.queue();
    default: throw new ClientError(404, `no tool ${name}`);
  }
}

/** Handle one JSON-RPC message; returns the response object, or null for notifications. Exported for tests. */
export async function handle(msg, { client, version }) {
  const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });
  if (msg.id === undefined) return null; // notifications (initialized, cancelled) need no answer
  switch (msg.method) {
    case 'initialize':
      return reply({
        protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: NAME, version },
        instructions: INSTRUCTIONS,
      });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call': {
      const { name, arguments: args } = msg.params ?? {};
      if (!TOOLS.some((t) => t.name === name)) return fail(-32602, `unknown tool ${name}`);
      try {
        let out;
        try { out = await callTool(await client(), name, args ?? {}); } catch (e) {
          if (e.status !== 401) throw e;
          out = await callTool(await client({ relogin: true }), name, args ?? {}); // the token expired or was revoked
        }
        return reply({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
      } catch (e) {
        return reply({ content: [{ type: 'text', text: e.message }], isError: true });
      }
    }
    default: return fail(-32601, `method not found: ${msg.method}`);
  }
}

export function serveMcp({ version, input = process.stdin, output = process.stdout, agent = process.env.DOCKET_AGENT || null, paths = null, maxLines = null, login = browserLogin, open = openBrowser, say = (s) => process.stderr.write(s + '\n') }) {
  let client = null;
  let signingIn = null;
  // An agent never works with its person's own token. With DOCKET_TOKEN it uses that (a remote agent: the token was put in
  // its environment's secrets). Otherwise it signs itself in through the person's single sign-on in the browser:
  //   docket mcp --as <name>   one named agent; its token is saved and reused across sessions
  //   docket mcp               a new agent for this session only (docket-<person>-agent-xxxx), with a token for a day
  // If the browser is already signed in, no one has to click anything.
  const lazy = async ({ relogin = false } = {}) => {
    if (client && !relogin) return client;
    if (process.env.DOCKET_TOKEN) {
      if (relogin) throw new ClientError(401, 'DOCKET_TOKEN was refused: it expired or was revoked. Ask your person for a new one.');
      return (client = new Client(loadConfig()));
    }
    const c = loadConfig({ agent });
    if (agent && c.token && !relogin) return (client = new Client(c));
    if (!c.url) throw new ClientError(0, `no server: run ${NAME} login <url> once, or set DOCKET_URL (and DOCKET_TOKEN for a remote agent)`);
    signingIn ??= login({ url: c.url, agent: agent ?? '*', session: !agent, days: agent ? null : 1, paths, maxLines, open, say }).then((t) => {
      if (agent) saveConfig({ url: c.url, token: t.token, agent, expiresAt: t.expiresAt });
      return (client = new Client({ url: c.url, token: t.token }));
    }).finally(() => { signingIn = null; });
    return signingIn;
  };
  const rl = createInterface({ input });
  const pending = new Set();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) + '\n'); return; }
    const p = handle(msg, { client: lazy, version }).then((r) => { if (r) output.write(JSON.stringify(r) + '\n'); });
    pending.add(p);
    p.finally(() => pending.delete(p));
  });
  return new Promise((resolve) => rl.on('close', () => Promise.allSettled([...pending]).then(resolve)));
}
