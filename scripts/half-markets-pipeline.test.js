'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { runHalfMarketsPipeline, normalizeTeam, mergeHshCache } = require('../src/services/halfMarketsPipeline');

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

test('merges Forebet and Football-Data HSH picks and deduplicates overlapping fixtures', () => {
  const date = '2026-12-11';
  const pick = (home, away, margin, source) => ({
    home,
    away,
    source,
    hsh: { pick: '2H', prob: 0.7, margin }
  });
  const merged = mergeHshCache(null, {
    dates: { [date]: [pick('Arsenal', 'Tottenham', 0.12, 'football-data.co.uk'), pick('Chelsea', 'Everton', 0.1, 'football-data.co.uk')] },
    meta: { source: 'football-data.co.uk' }
  }, [date], 30, 'Africa/Lagos', {
    dates: { [date]: [pick('Arsenal FC', 'Tottenham', 0.2, 'forebet.com'), pick('Real Madrid', 'Barcelona', 0.15, 'forebet.com')] }
  });

  assert.equal(merged.dates[date].length, 3);
  assert.equal(merged.dates[date].find((p) => normalizeTeam(p.home) === 'arsenal').source, 'forebet.com');
  assert.deepEqual(merged.meta.sources, ['football-data.co.uk', 'forebet.com']);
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
