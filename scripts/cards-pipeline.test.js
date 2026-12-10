const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildTeamProfiles,
  scoreFixtureWithReferees,
  poissonOver
} = require('../src/services/cardsPipeline');

const HEADER = 'Div,Date,HomeTeam,AwayTeam,HY,AY,HR,AR,Referee';

function csv(rows) {
  return [HEADER].concat(rows).join('\n');
}

const SAMPLE = csv([
  'E0,01/08/2026,Alpha,Beta,2,3,0,0,Ref One',
  'E0,08/08/2026,Beta,Alpha,4,2,0,0,Ref One',
  'E0,15/08/2026,Alpha,Beta,3,2,0,0,Ref One',
  'E0,22/08/2026,Beta,Alpha,1,2,0,0,Ref One'
]);

test('buildTeamProfiles aggregates cards, over-rates and referees', () => {
  const built = buildTeamProfiles([{ code: 'E0', text: SAMPLE }]);

  assert.equal(built.profiles.size, 2);
  const alpha = built.profiles.get('alpha');
  assert.ok(alpha, 'alpha profile exists');
  assert.equal(alpha.played, 4);
  assert.equal(alpha.avgTotal, 4.75);
  assert.equal(alpha.overSeason, 0.75);
  assert.equal(alpha.overLast10, 0.75);

  assert.equal(built.referees.size, 1);
  const ref = [...built.referees.values()][0];
  assert.equal(ref.matches, 4);
  assert.equal(ref.avgTotal, 4.75);

  assert.equal(built.globalAvgCards, 4.75);
});

test('poissonOver is monotonic in the rate', () => {
  assert.ok(poissonOver(4, 6) > poissonOver(4, 5));
  assert.ok(poissonOver(4, 5) > poissonOver(4, 4));
  assert.equal(poissonOver(4, 0), 0);
});

test('scoreFixtureWithReferees matches teams and bounds probability', () => {
  const built = buildTeamProfiles([{ code: 'E0', text: SAMPLE }]);
  const opts = {
    minMatchScore: 0.55,
    useReferee: true,
    refereeMinMatches: 5,
    globalAvgCards: built.globalAvgCards
  };

  const scored = scoreFixtureWithReferees(
    { home: 'Alpha', away: 'Beta', league: 'EPL', time: '17:45' },
    built.profiles,
    built.referees,
    opts
  );

  assert.equal(scored.matched, true);
  assert.ok(scored.expTotal > 0);
  assert.ok(scored.probability >= 35 && scored.probability <= 90);
  assert.equal(scored.home.profile.name, 'Alpha');
  assert.equal(scored.away.profile.name, 'Beta');
});

test('scoreFixtureWithReferees rejects unknown teams', () => {
  const built = buildTeamProfiles([{ code: 'E0', text: SAMPLE }]);
  const scored = scoreFixtureWithReferees(
    { home: 'Zzz Unknown', away: 'Qqq Nowhere', league: 'EPL', time: '17:45' },
    built.profiles,
    built.referees,
    { minMatchScore: 0.55, useReferee: false }
  );
  assert.equal(scored.matched, false);
});
