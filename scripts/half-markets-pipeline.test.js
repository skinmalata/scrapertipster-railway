'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { runHalfMarketsPipeline, normalizeTeam } = require('../src/services/halfMarketsPipeline');

function fixtureFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'half-markets-'));
  const file = path.join(dir, 'fixtures.json');
  fs.writeFileSync(file, JSON.stringify([
    {
      sport: 'soccer',
      league: 'Premier League',
      country: 'England',
      time: '20:00',
      home: 'Arsenal',
      away: 'Tottenham',
      matchId: 1
    }
  ]));
  return file;
}

test('normalizes football-data team names for matching', () => {
  assert.equal(normalizeTeam('1. FC Nürnberg'), '1 nurnberg');
  assert.equal(normalizeTeam('Nurnberg'), 'nurnberg');
  assert.equal(normalizeTeam('AS Nancy Lorraine'), 'nancy lorraine');
});

test('builds HSH, HT/FT and GG2+ outputs from football-data CSVs', async () => {
  const csv = fs.readFileSync(path.join(__dirname, '..', 'data', 'football-data', '2627', 'E0.csv'), 'utf8');
  const result = await runHalfMarketsPipeline({
    targetDates: ['2026-12-11'],
    csvFiles: [{ code: 'E0', text: csv }],
    fixturesFile: fixtureFile(),
    write: false,
    hshLimit: 5,
    htftLimit: 5,
    gg2Limit: 5,
    minHshProb: 0,
    minHshMargin: 0,
    minHshGoals: 0,
    minHtftProb: 0,
    minGg2Prob: 0
  });

  assert.equal(result.fixturesCount, 1);
  assert.equal(result.matchedCount, 1);
  assert.equal(result.htftMatches.length, 1);
  assert.equal(result.gg2PlusMatches.length, 1);
  assert.equal(result.htftMatches[0].source, 'football-data.co.uk');
  assert.equal(result.gg2PlusMatches[0].source, 'football-data.co.uk');
  assert.ok(result.scored[0].hsh2H >= 0 && result.scored[0].hsh2H <= 1);
  assert.ok(result.scored[0].gg2Prob >= 0);
  assert.equal(result.hshCache.meta.source, 'football-data.co.uk');
  assert.equal(result.hshCache.meta.secondHalfOnly, true);
});
