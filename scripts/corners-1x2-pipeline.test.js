const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildTeamProfiles,
  outcomeProbabilities,
  scoreFixture
} = require('../src/services/corners1x2Pipeline');
const { shouldPreserveExistingCornersCache } = require('../src/services/cornersPipeline');

const HEADER = 'Div,Date,HomeTeam,AwayTeam,HC,AC';

function csv(rows) {
  return [HEADER].concat(rows).join('\n');
}

const SAMPLE = csv([
  'E0,01/08/2026,Alpha,Beta,6,4',
  'E0,08/08/2026,Beta,Alpha,3,7',
  'E0,15/08/2026,Alpha,Beta,5,5',
  'E0,22/08/2026,Beta,Alpha,2,6',
  'E0,29/08/2026,Alpha,Gamma,7,3',
  'E0,05/09/2026,Beta,Gamma,4,4'
]);

test('buildTeamProfiles aggregates corner totals and outcomes', () => {
  const profiles = buildTeamProfiles([{ code: 'E0', text: SAMPLE }]);

  assert.equal(profiles.size, 3);
  const alpha = profiles.get('alpha');
  assert.ok(alpha);
  assert.equal(alpha.played, 5);
  assert.equal(alpha.homeFor, 6);
  assert.equal(alpha.homeAgainst, 4);
  assert.equal(alpha.awayFor, 6.5);
  assert.equal(alpha.homeWinRate, 2 / 3);
  assert.equal(alpha.homeDrawRate, 1 / 3);
  assert.equal(alpha.awayWinRate, 1);
  assert.equal(alpha.last10HomeWinRate, 2 / 3);

  const beta = profiles.get('beta');
  assert.equal(beta.homeLossRate, 2 / 3);
  assert.equal(beta.awayDrawRate, 0.5);
  assert.equal(beta.awayLossRate, 0.5);
});

test('outcomeProbabilities is normalised and symmetric', () => {
  const probabilities = outcomeProbabilities(5, 5);
  const total = probabilities.home + probabilities.draw + probabilities.away;

  assert.ok(Math.abs(total - 1) < 1e-9);
  assert.ok(Math.abs(probabilities.home - probabilities.away) < 1e-9);
  assert.ok(probabilities.draw > 0);
  assert.ok(probabilities.draw < probabilities.home);
});

test('scoreFixture matches teams and returns a bounded corner 1X2 pick', () => {
  const profiles = buildTeamProfiles([{ code: 'E0', text: SAMPLE }]);
  const scored = scoreFixture(
    { home: 'Alpha', away: 'Beta', league: 'Premier League', time: '17:45' },
    profiles,
    { minMatchScore: 0.55 }
  );

  assert.equal(scored.matched, true);
  assert.equal(scored.h.name, 'Alpha');
  assert.equal(scored.a.name, 'Beta');
  assert.equal(scored.expectedHome, 5.75);
  assert.equal(scored.expectedAway, 4.25);
  assert.ok(scored.expectedTotal > 0);
  assert.ok(['home', 'draw', 'away'].includes(scored.selection));
  assert.ok(scored.selectionProb >= 0.25 && scored.selectionProb <= 0.92);
  const total = scored.probabilities.home + scored.probabilities.draw + scored.probabilities.away;
  assert.ok(Math.abs(total - 1) < 1e-9);
});

test('scoreFixture rejects unknown teams', () => {
  const profiles = buildTeamProfiles([{ code: 'E0', text: SAMPLE }]);
  const scored = scoreFixture(
    { home: 'Zzz Unknown', away: 'Qqq Nowhere', league: 'Premier League', time: '17:45' },
    profiles,
    { minMatchScore: 0.55 }
  );

  assert.equal(scored.matched, false);
});

test('corners pipeline preserves a same-day verified cache', () => {
  const date = '2026-12-15';
  const matches = Array.from({ length: 9 }, (_, i) => ({ match: `Verified ${i}` }));
  const verified = {
    date,
    source: 'football-data+espn+tips44+corneredge (verified 2026-12-15)',
    matches
  };
  const insightOnly = {
    date,
    source: 'football-data+espn',
    matches: matches.map((match) => ({ ...match, insights: ['External confirmation: Tips44 70% (Over 8.5)'] }))
  };

  assert.equal(shouldPreserveExistingCornersCache(verified, date), true);
  assert.equal(shouldPreserveExistingCornersCache({ ...verified, date: '2026-12-14' }, date), false);
  assert.equal(shouldPreserveExistingCornersCache(insightOnly, date), true);
  assert.equal(shouldPreserveExistingCornersCache({ ...verified, source: 'football-data+espn', matches }, date), false);
  assert.equal(shouldPreserveExistingCornersCache({ ...verified, matches: matches.slice(0, 2) }, date), false);
});
