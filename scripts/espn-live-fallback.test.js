const test = require('node:test');
const assert = require('node:assert/strict');
const { parseEspnMinute, parseEspnForm, parseEspnBoxscoreStats } = require('../src/services/scrapeLive');

test('ESPN minute parsing handles first half, second half and clock fallback', () => {
  assert.equal(parseEspnMinute({ period: 1, displayClock: "41'", clock: 2460 }), 41);
  assert.equal(parseEspnMinute({ period: 1, displayClock: "46'", clock: 2760 }), 45);
  assert.equal(parseEspnMinute({ period: 2, displayClock: "67'", clock: 1320 }), 67);
  assert.equal(parseEspnMinute({ period: 2, displayClock: "22'", clock: 1320 }), 67);
  assert.equal(parseEspnMinute({ period: 2, clock: 1320 }), 67);
  assert.equal(parseEspnMinute({}), 0);
});

test('ESPN form strings map to match count and points', () => {
  assert.deepEqual(parseEspnForm('WLLWD'), { matches: 5, points: 7 });
  assert.equal(parseEspnForm(''), null);
  assert.equal(parseEspnForm('unknown'), null);
});

test('ESPN boxscore statistics map to the in-play stats shape', () => {
  const parsed = parseEspnBoxscoreStats({
    statistics: [
      { name: 'shotsOnTarget', displayValue: '2' },
      { name: 'totalShots', displayValue: '6' },
      { name: 'wonCorners', displayValue: '5' },
      { name: 'possessionPct', displayValue: '65' },
      { name: 'redCards', displayValue: '1' }
    ]
  });
  assert.deepEqual(parsed, {
    shotsOnGoal: 2,
    shotsOffGoal: 4,
    corners: 5,
    possession: 65,
    totalShots: 6,
    redCards: 1
  });
});
