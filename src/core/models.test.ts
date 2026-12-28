import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pricingFor } from './pricing.js';
import { modelRecs } from './recommendations.js';
import type { Session } from './types.js';

function sessionWith(tokensByModel: Record<string, number>): Session {
  const turns = Object.entries(tokensByModel).map(([model, inputTokens]) => ({
    model,
    inputTokens,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
  }));
  return { turns } as unknown as Session;
}

test('specific versions win over the family prefix', () => {
  assert.equal(pricingFor('claude-fable-5-2').outputPerMTok, 40);
  assert.equal(pricingFor('claude-fable-5').outputPerMTok, 50);
  assert.equal(pricingFor('claude-opus-5-6').outputPerMTok, 20);
  assert.equal(pricingFor('claude-opus-5').outputPerMTok, 25);
  assert.equal(pricingFor('claude-opus-4-8').outputPerMTok, 25);
  assert.equal(pricingFor('claude-opus-4-1-20250805').outputPerMTok, 75);
  assert.equal(pricingFor('claude-haiku-4-5-20251001').outputPerMTok, 5);
});

test('Fable usage triggers the model recommendation', () => {
  const recs = modelRecs([sessionWith({ 'claude-fable-5-2': 60, 'claude-sonnet-5-6': 40 })]);
  assert.equal(recs.length, 1);
  assert.match(recs[0].title, /60%/);
});

test('mostly Sonnet usage does not', () => {
  assert.equal(modelRecs([sessionWith({ 'claude-fable-5-2': 30, 'claude-sonnet-5-6': 70 })]).length, 0);
});
