'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

process.env.SPORTYBUILDER_HISTORY_FILE = path.join(os.tmpdir(), 'wft-sporty-learning-' + process.pid + '.json');
const learning = require('../src/services/sportyBuilderHistory');

test('normalizes every Sporty Code Generator market for feedback tracking', () => {
  assert.equal(learning.normalizeLeg({ category: 'over25', tip: 'Over 2.5' }).marketKey, 'goals-ou');
  assert.equal(learning.normalizeLeg({ category: 'bttsno', tip: 'BTTS No', marketLabel: 'Both Teams Not to Score (No)' }).selection, 'no');
  assert.equal(learning.normalizeLeg({ category: 'corners', tip: 'Over 8.5 Corners' }).line, 8.5);
  assert.equal(learning.normalizeLeg({ category: 'corners1x2', tip: 'Home' }).marketKey, 'corners-1x2');
  assert.equal(learning.normalizeLeg({ category: 'teamcorners', tip: 'Away Under 3.5 Corners' }).team, 'away');
  assert.equal(learning.normalizeLeg({ category: 'highestscoringhalf', tip: '2nd Half' }).selection, 'second');
  assert.equal(learning.normalizeLeg({ sport: 'basketball', category: 'basketball-total', tip: 'Over 190.5', total: 190.5 }).marketKey, 'points-ou');
});

test('settles football, corner, half and basketball selections', () => {
  const score = { home: 2, away: 1 };
  assert.equal(learning.evaluateLeg({ category: '1x2', tip: '1' }, { score: score, finished: true }), 'won');
  assert.equal(learning.evaluateLeg({ category: 'over35', tip: 'Over 3.5' }, { score: score, finished: true }), 'lost');
  assert.equal(learning.evaluateLeg({ category: 'btts', tip: 'BTTS Yes' }, { score: score, finished: true }), 'won');
  assert.equal(learning.evaluateLeg({ category: 'dnb', tip: 'Home (1)' }, { score: { home: 1, away: 1 }, finished: true }), 'push');
  assert.equal(learning.evaluateLeg({ category: 'corners', tip: 'Over 8.5 Corners' }, { score: score, corners: { home: 5, away: 4, total: 9 }, finished: true }), 'won');
  assert.equal(learning.evaluateLeg({ category: 'corners1x2', tip: 'Away' }, { score: score, corners: { home: 4, away: 6 }, finished: true }), 'won');
  assert.equal(learning.evaluateLeg({ category: 'highestscoringhalf', tip: '2nd Half' }, { score: score, halves: { first: { home: 0, away: 0 }, second: { home: 2, away: 1 } }, finished: true }), 'won');
  assert.equal(learning.evaluateLeg({ sport: 'basketball', category: 'basketball-total', tip: 'Under 190.5', total: 190.5 }, { score: { home: 100, away: 88 }, finished: true }), 'won');
  assert.equal(learning.evaluateLeg({ category: 'cards', tip: 'Over 4.5 Cards' }, { score: score, finished: true }), 'pending');
});

test('scores ticket quality from win probability and learned market weights', () => {
  const legs = [
    { category: '1x2', tip: '1', odds: 1.5, probability: 0.65 },
    { category: 'over25', tip: 'Over 2.5', odds: 1.8, probability: 0.55 }
  ];
  const weights = { global: 0, market: {}, league: {}, team: {}, sampleSize: 20 };
  const strong = learning.scoreTicket(legs, weights);
  const weak = learning.scoreTicket([{ category: '1x2', tip: '1', odds: 6, probability: 0.1 }], weights);
  assert.ok(strong.score > weak.score);
  assert.ok(strong.score >= 1 && strong.score <= 10);
  assert.ok(weak.score >= 1 && weak.score <= 10);
  assert.equal(strong.estimatedWinProbability, 0.3575);
});

test('recorded tickets receive an id, quality score and pending outcome', () => {
  const result = learning.recordTicket({
    success: true,
    targetOdds: 2,
    totalOdds: 2.1,
    legCount: 1,
    generatedAt: new Date().toISOString(),
    code: 'TESTCODE',
    legs: [{ match: 'Team A - Team B', home: 'Team A', away: 'Team B', category: '1x2', tip: '1', odds: 2.1, probability: 0.48 }]
  });
  assert.ok(result.ticketId);
  assert.ok(result.codeQualityScore >= 1 && result.codeQualityScore <= 10);
  assert.equal(result.codeQualityRating.length > 0, true);
  const history = learning.getPublicHistory(1, 5);
  assert.equal(history.length, 0);
  fs.rmSync(process.env.SPORTYBUILDER_HISTORY_FILE, { force: true });
});

test('exposes persistence status for deployment verification', () => {
  const status = learning.persistenceStatus();
  assert.equal(typeof status.supabase, 'boolean');
  assert.equal(typeof status.storage, 'boolean');
  assert.equal(typeof status.trackedTickets, 'number');
  assert.ok(status.object.endsWith('.json'));
});
