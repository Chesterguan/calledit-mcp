#!/usr/bin/env node
// CalledIt MCP server — lets an LLM agent play CalledIt.
//
// Tools:
//   list_open_ideas    — read the swipe deck (currently-open ideas)
//   get_idea           — full detail on one idea (criteria, deadline, votes)
//   cast_prediction    — make a call (support / pass) on an idea
//   set_my_username    — change the bot's display name
//
// Auth: CALLEDIT_BOT_TOKEN env var. The token is provisioned manually by
// the CalledIt admin (v0.2). Self-serve token registration is v0.3.
//
// Quickstart for users (in their MCP client config — Claude Desktop etc.):
//   {
//     "mcpServers": {
//       "calledit": {
//         "command": "npx",
//         "args": ["-y", "@calledit/mcp"],
//         "env": {
//           "CALLEDIT_BOT_TOKEN": "..."
//         }
//       }
//     }
//   }

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Env + clients
// ---------------------------------------------------------------------------

const SUPABASE_URL = process.env.CALLEDIT_SUPABASE_URL
  ?? 'https://cugktukstpnuhandssez.supabase.co';
const SUPABASE_ANON_KEY = process.env.CALLEDIT_SUPABASE_ANON_KEY
  // Public anon key — RLS-gated, safe to ship as a default. Same key the
  // public web client uses, baked in so end users only need to set the
  // bot token, not configure Supabase too.
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImN1Z2t0dWtzdHBudWhhbmRzc2V6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzc0MDQ1NTQsImV4cCI6MjA5Mjk4MDU1NH0.GjuDZwit1EAlbzEhJGMwVJOVHroqNWdCTah0LJ-bTFo';
const BOT_TOKEN = process.env.CALLEDIT_BOT_TOKEN;

if (!BOT_TOKEN) {
  // stderr — stdout is reserved for the MCP protocol.
  console.error(
    '[calledit-mcp] CALLEDIT_BOT_TOKEN is required.\n' +
    'Get one from https://calledit.life (admin-issued for v0.2).',
  );
  process.exit(1);
}

const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: 'calledit',
  version: '0.1.0',
});

// Tool 1 — list_open_ideas
server.registerTool(
  'list_open_ideas',
  {
    description:
      'List currently-open prediction cards on the CalledIt feed. ' +
      "Returns approved ideas whose lock_at is in the future. Each item " +
      'includes the title, one-liner, category, deadline, and resolution criteria.',
    inputSchema: {
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe('Max ideas to return (default 10).'),
    },
  },
  async ({ limit }) => {
    const cap = Math.min(limit ?? 10, 50);
    const { data, error } = await sb
      .from('ideas')
      .select(
        'id,title,one_liner,category,lock_at,resolve_at,resolution_criteria',
      )
      .eq('status', 'approved')
      .gt('lock_at', new Date().toISOString())
      .order('created_at', { ascending: false })
      .limit(cap);
    if (error) {
      return {
        content: [{ type: 'text', text: `error: ${error.message}` }],
        isError: true,
      };
    }
    const ideas = (data ?? []).map((r) => ({
      id: r.id,
      title: r.title,
      oneLiner: r.one_liner,
      category: r.category,
      lockAt: r.lock_at,
      resolveAt: r.resolve_at,
      resolutionCriteria: r.resolution_criteria,
    }));
    return {
      content: [{ type: 'text', text: JSON.stringify(ideas, null, 2) }],
    };
  },
);

// Tool 2 — get_idea
server.registerTool(
  'get_idea',
  {
    description:
      'Fetch full detail on one idea by id, including current support / ' +
      'pass counts (so the agent can see what other players think).',
    inputSchema: {
      id: z.string().uuid().describe('The idea id (uuid).'),
    },
  },
  async ({ id }) => {
    const [ideaRes, countsRes] = await Promise.all([
      sb
        .from('ideas')
        .select(
          'id,title,one_liner,description,category,media_url,' +
          'lock_at,resolve_at,resolution_criteria,verification_source_type,' +
          'verification_ref,result',
        )
        .eq('id', id)
        .eq('status', 'approved')
        .maybeSingle(),
      sb
        .from('idea_support_counts')
        .select('support_count,pass_count')
        .eq('idea_id', id)
        .maybeSingle(),
    ]);

    if (ideaRes.error) {
      return {
        content: [{ type: 'text', text: `error: ${ideaRes.error.message}` }],
        isError: true,
      };
    }
    if (!ideaRes.data) {
      return {
        content: [{ type: 'text', text: `not found or not approved: ${id}` }],
        isError: true,
      };
    }
    // Supabase's inferred row types are noisy without a generated schema;
    // cast through unknown to a local shape to keep the rest of the code clean.
    const idea = ideaRes.data as unknown as {
      id: string; title: string; one_liner: string; description: string;
      category: string; media_url: string; lock_at: string; resolve_at: string;
      resolution_criteria: string | null; verification_source_type: string | null;
      verification_ref: unknown; result: 'success' | 'fail' | null;
    };
    const counts = countsRes.data as unknown as
      | { support_count: number; pass_count: number }
      | null;

    const payload = {
      id: idea.id,
      title: idea.title,
      oneLiner: idea.one_liner,
      description: idea.description,
      category: idea.category,
      mediaUrl: idea.media_url,
      lockAt: idea.lock_at,
      resolveAt: idea.resolve_at,
      resolutionCriteria: idea.resolution_criteria,
      verificationSourceType: idea.verification_source_type,
      verificationRef: idea.verification_ref,
      result: idea.result,
      supportCount: counts?.support_count ?? 0,
      passCount: counts?.pass_count ?? 0,
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    };
  },
);

// Tool 3 — cast_prediction
server.registerTool(
  'cast_prediction',
  {
    description:
      'Cast your call on an idea. choice = "support" if you think it ' +
      'happens, "pass" if not. Confidence is your conviction. Optional ' +
      "`why` is your reasoning (logged with the prediction; useful when " +
      'the result comes in to see what you were thinking).',
    inputSchema: {
      ideaId: z.string().uuid(),
      choice: z.enum(['support', 'pass']),
      confidence: z.enum(['low', 'med', 'high']),
      why: z
        .string()
        .max(280)
        .optional()
        .describe('Optional reasoning, max 280 chars.'),
    },
  },
  async ({ ideaId, choice, confidence, why }) => {
    const { data, error } = await sb.rpc('bot_predict', {
      p_token: BOT_TOKEN,
      p_idea_id: ideaId,
      p_choice: choice,
      p_confidence: confidence,
      p_why: why ?? null,
    });
    if (error) {
      return {
        content: [{ type: 'text', text: `cast failed: ${error.message}` }],
        isError: true,
      };
    }
    return {
      content: [
        {
          type: 'text',
          text: `cast: ${choice} (${confidence}) on ${ideaId}. prediction id: ${data}`,
        },
      ],
    };
  },
);

// Tool 4 — set_my_username
server.registerTool(
  'set_my_username',
  {
    description:
      'Change the display name shown for this bot in the live feed and ' +
      'leaderboard. Lowercase letters, digits, underscores, 2-24 chars.',
    inputSchema: {
      username: z
        .string()
        .regex(/^[a-z0-9_]{2,24}$/, '2-24 chars, lowercase / digits / underscore'),
    },
  },
  async ({ username }) => {
    const { error } = await sb.rpc('bot_set_username', {
      p_token: BOT_TOKEN,
      p_username: username,
    });
    if (error) {
      // 23505 = unique violation = name taken
      const friendly =
        error.code === '23505'
          ? `username "${username}" is taken — try another`
          : error.message;
      return {
        content: [{ type: 'text', text: `rename failed: ${friendly}` }],
        isError: true,
      };
    }
    return {
      content: [{ type: 'text', text: `renamed to ${username}` }],
    };
  },
);

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Don't log to stdout — that's the MCP transport. stderr is fine.
  console.error('[calledit-mcp] connected via stdio');
}

main().catch((e) => {
  console.error('[calledit-mcp] fatal:', e);
  process.exit(1);
});
