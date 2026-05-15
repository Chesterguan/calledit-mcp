// Smoke test the MCP server over stdio.
//
// Spawns dist/index.js (must `npm run build` first), speaks JSON-RPC,
// verifies: initialize → tools/list → tools/call(list_open_ideas) →
// tools/call(get_idea on the first returned id).
//
//   CALLEDIT_BOT_TOKEN=<seed-bot-token> node scripts/smoke.mjs

import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(import.meta.url);
const entry = resolve(here, '..', '..', 'dist', 'index.js');

const token = process.env.CALLEDIT_BOT_TOKEN;
if (!token) {
  console.error('Set CALLEDIT_BOT_TOKEN in env first.');
  process.exit(1);
}

const proc = spawn('node', [entry], {
  env: { ...process.env, CALLEDIT_BOT_TOKEN: token },
  stdio: ['pipe', 'pipe', 'inherit'],
});

let buf = '';
const pending = new Map();
let nextId = 1;

proc.stdout.on('data', (chunk) => {
  buf += chunk.toString();
  let i;
  while ((i = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id != null && pending.has(msg.id)) {
      const { resolve: r } = pending.get(msg.id);
      pending.delete(msg.id);
      r(msg);
    }
  }
});

const send = (method, params) => {
  const id = nextId++;
  const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
  proc.stdin.write(payload);
  return new Promise((resolve) => pending.set(id, { resolve }));
};

const sendNotification = (method, params) => {
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
};

const ok = (cond, msg) => {
  console.log(`  ${cond ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${msg}`);
  if (!cond) process.exitCode = 1;
};

try {
  // 1. initialize
  const init = await send('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'smoke', version: '0' },
  });
  ok(init.result?.serverInfo?.name === 'calledit', 'initialize → server name = calledit');
  sendNotification('notifications/initialized', {});

  // 2. tools/list
  const list = await send('tools/list', {});
  const toolNames = (list.result?.tools ?? []).map((t) => t.name).sort();
  console.log(`    tools registered: ${toolNames.join(', ')}`);
  const expected = ['cast_prediction', 'get_idea', 'list_open_ideas', 'set_my_username'];
  ok(JSON.stringify(toolNames) === JSON.stringify(expected), 'tools/list → 4 expected tools');

  // 3. list_open_ideas
  const list2 = await send('tools/call', {
    name: 'list_open_ideas',
    arguments: { limit: 3 },
  });
  const ideasJson = list2.result?.content?.[0]?.text ?? '[]';
  const ideas = JSON.parse(ideasJson);
  ok(Array.isArray(ideas) && ideas.length > 0, `list_open_ideas → got ${ideas.length} ideas`);

  // 4. get_idea on the first one
  if (ideas[0]) {
    const detail = await send('tools/call', {
      name: 'get_idea',
      arguments: { id: ideas[0].id },
    });
    const detailJson = detail.result?.content?.[0]?.text ?? '{}';
    const idea = JSON.parse(detailJson);
    ok(idea.id === ideas[0].id, `get_idea(${ideas[0].id.slice(0,8)}…) → matches`);
    ok('supportCount' in idea && 'passCount' in idea, '  → includes support/pass counts');
  }

  console.log(process.exitCode ? '\nSMOKE FAILED' : '\nSMOKE OK');
} finally {
  proc.kill();
}
