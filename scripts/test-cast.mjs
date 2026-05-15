// Test cast_prediction end-to-end. Casts on a real idea, then deletes the
// resulting prediction row via service role to keep prod data clean.
//
//   CALLEDIT_BOT_TOKEN=<seed-bot-token> node scripts/test-cast.mjs

import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { readFileSync } from 'node:fs';

const here = fileURLToPath(import.meta.url);
const repoRoot = resolve(here, '..', '..', '..');
const entry = resolve(here, '..', '..', 'dist', 'index.js');

const env = {};
for (const line of readFileSync(resolve(repoRoot, 'web/.env.local'), 'utf8').split('\n')) {
  const m = line.match(/^([A-Z_]+)=(.+)$/); if (m) env[m[1]] = m[2];
}
const sbAdmin = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

const token = process.env.CALLEDIT_BOT_TOKEN;
if (!token) { console.error('Set CALLEDIT_BOT_TOKEN'); process.exit(1); }

// Find the bot's user_id (so we can clean up its prediction row after)
const { data: profile } = await sbAdmin.from('profiles').select('user_id,username').eq('bot_token', token).maybeSingle();
if (!profile) { console.error('Token not found in profiles'); process.exit(1); }
console.log(`Testing as bot: ${profile.username}`);

// Insert a temp idea for this test (will delete in cleanup)
const { data: tempIdea, error: insErr } = await sbAdmin.from('ideas').insert({
  title: 'MCP cast test — temporary',
  one_liner: 'Auto-deleted after test',
  description: 'Temp row created by mcp/scripts/test-cast.mjs',
  category: 'real-world',
  media_url: 'https://images.unsplash.com/photo-fake/test',
  lock_at: new Date(Date.now() + 7*86400000).toISOString(),
  resolve_at: new Date(Date.now() + 14*86400000).toISOString(),
  tiers: [],
  status: 'approved',
  reviewed_by: 'mcp-test-setup',
  reviewed_at: new Date().toISOString(),
  resolution_criteria: 'Will be deleted before resolve',
  verification_source_type: 'manual',
}).select('id,title').single();
if (insErr) { console.error('temp idea insert failed:', insErr.message); process.exit(1); }
const target = tempIdea;
console.log(`Will cast on temp idea: ${target.id.slice(0, 8)}…`);

// Spawn MCP server, run cast_prediction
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
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.id != null && pending.has(msg.id)) { const { resolve: r } = pending.get(msg.id); pending.delete(msg.id); r(msg); }
    } catch {}
  }
});
const send = (method, params) => {
  const id = nextId++;
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((r) => pending.set(id, { resolve: r }));
};
const note = (method, params) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');

let createdPredId = null;
try {
  await send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'cast-test', version: '0' } });
  note('notifications/initialized', {});

  const result = await send('tools/call', {
    name: 'cast_prediction',
    arguments: {
      ideaId: target.id,
      choice: 'support',
      confidence: 'med',
      why: 'mcp smoke test — please ignore',
    },
  });
  const text = result.result?.content?.[0]?.text ?? '(empty)';
  const isError = result.result?.isError === true;
  console.log(`  cast_prediction returned ${isError ? '\x1b[31mERROR\x1b[0m' : '\x1b[32mOK\x1b[0m'}: ${text}`);

  if (!isError) {
    const m = text.match(/prediction id: ([a-f0-9-]+)/);
    if (m) createdPredId = m[1];
  }

  // Verify the row landed in DB
  const { data: pred } = await sbAdmin.from('predictions').select('id,choice,confidence,why').eq('user_id', profile.user_id).eq('idea_id', target.id).maybeSingle();
  if (pred) {
    console.log(`  DB row: choice=${pred.choice}, confidence=${pred.confidence}, why="${pred.why}"`);
    createdPredId = pred.id;
  } else {
    console.log(`  \x1b[31mDB row not found\x1b[0m`);
  }
} finally {
  proc.kill();

  // Cleanup: delete the temp idea (predictions cascade via FK on delete cascade)
  const { error: delErr } = await sbAdmin.from('ideas').delete().eq('id', target.id);
  console.log(`  cleanup: ${delErr ? `failed (${delErr.message})` : 'deleted temp idea + prediction'}`);
}
