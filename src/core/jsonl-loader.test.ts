import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAllSessions } from './jsonl-loader.js';

const usage = {
  input_tokens: 1,
  output_tokens: 10,
  cache_creation_input_tokens: 100,
  cache_read_input_tokens: 1000,
};

function reply(id: string, second: number, block: object, extra: object = {}) {
  return {
    type: 'assistant',
    timestamp: `2026-12-01T10:00:${String(second).padStart(2, '0')}.000Z`,
    message: { id, role: 'assistant', model: 'claude-fable-5-2', usage, content: [block] },
    ...extra,
  };
}

function prompt(text: string, second: number, extra: object = {}) {
  return {
    type: 'user',
    timestamp: `2026-12-01T10:00:${String(second).padStart(2, '0')}.000Z`,
    message: { role: 'user', content: text },
    ...extra,
  };
}

const tool = (name: string) => ({ type: 'tool_use', name, input: {} });

function projects(files: Record<string, object[]>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'token-insight-'));
  for (const [rel, entries] of Object.entries(files)) {
    const p = path.join(root, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, entries.map((e) => JSON.stringify(e)).join('\n'));
  }
  return root;
}

test('a reply logged on several lines counts once and keeps every tool call', async () => {
  const projectsDir = projects({
    '-a/s1.jsonl': [
      prompt('hello', 0),
      reply('m1', 1, tool('Read')),
      prompt('tool result', 2),
      reply('m1', 3, tool('Edit')),
      reply('m2', 4, { type: 'text', text: 'done' }),
    ],
  });
  const [s] = await loadAllSessions({ projectsDir });
  assert.equal(s.totals.totalTokens, 2222);
  assert.equal(s.totals.turnCount, 4);
  assert.deepEqual(s.turns.flatMap((t) => t.toolCalls ?? []).map((c) => c.name), ['Read', 'Edit']);
});

test('a session copied to another project folder counts once, keeping the longer copy', async () => {
  const first = [prompt('hello', 0), reply('m1', 1, tool('Read'))];
  const projectsDir = projects({
    '-old/s1.jsonl': first,
    '-new/s1.jsonl': [...first, reply('m2', 2, tool('Edit'))],
  });
  const sessions = await loadAllSessions({ projectsDir });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].totals.totalTokens, 2222);
});

test('subagent usage counts toward its session but not as user prompts', async () => {
  const side = { isSidechain: true };
  const projectsDir = projects({
    '-a/s1.jsonl': [prompt('hello', 0), reply('m1', 1, tool('Agent'))],
    '-a/s1/subagents/agent-x.jsonl': [prompt('task', 2, side), reply('m2', 3, tool('Read'), side)],
    '-a/s1/subagents/workflows/w1/agent-y.jsonl': [reply('m3', 4, tool('Read'), side)],
  });
  const [s] = await loadAllSessions({ projectsDir });
  assert.equal(s.totals.totalTokens, 3333);
  assert.equal(s.totals.userTurnCount, 1);
  assert.equal(s.turns.filter((t) => t.isSidechain).length, 3);
});
