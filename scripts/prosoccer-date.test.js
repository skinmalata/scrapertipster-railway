const test = require('node:test');
const assert = require('node:assert/strict');
const { getProSoccerUrl, parseProSoccerPage, findMissedMatches } = require('../src/services/scraper');
const { recoverMissedFixtures } = require('./gh-pages-scraper');

function rowHtml(time, match, p1, px, p2, tipClass) {
  return `<tr><td>EN1</td><td>${time}</td><td>${match}</td><td>${p1}</td><td>${px}</td><td>${p2}</td><td><span class="sctip ${tipClass}"></span></td></tr>`;
}

function pageHtml(headings, rows, scriptSrc = '') {
  return `<html><head><title>ProSoccer</title>${scriptSrc ? `<script src="${scriptSrc}"></script>` : ''}</head><body>${headings}<table id="tblPredictions"><tbody>${rows}</tbody></table></body></html>`;
}

test('ProSoccer date is read from the dated heading, not the marketing h1', () => {
  const html = pageHtml(
    '<h1>More than two decades of free predictions, help us continue into the third.</h1><h1 class="text-center">Intelligent Football Predictions for Wednesday 23 December 2026</h1>',
    rowHtml('19:45', 'STRANREAR - ANNAN', 64, 22, 14, 'tip_p1')
  );
  const parsed = parseProSoccerPage(html, '2026-12-23');
  assert.equal(parsed.actualDate, '2026-12-23');
  assert.equal(parsed.matches.length, 1);
  assert.equal(parsed.matches[0].date, '2026-12-23');
  assert.equal(parsed.matches[0].match, 'STRANREAR - ANNAN');
  assert.equal(parsed.matches[0].source, 'prosoccer');
});

test('ProSoccer date falls back to the more_info script when no heading has a date', () => {
  const html = pageHtml(
    '<h1>More than two decades of free predictions, help us continue into the third.</h1>',
    rowHtml('12:00', 'ARIS - NIKI VOLOY', 77, 15, 8, 'tip_p1'),
    '/en/football/predictions/data/more_info_2026-12-23.js'
  );
  const parsed = parseProSoccerPage(html, '2026-12-23');
  assert.equal(parsed.actualDate, '2026-12-23');
  assert.equal(parsed.matches.length, 1);
});

test('ProSoccer rows from a mismatched page date are rejected instead of mislabeled', () => {
  const html = pageHtml(
    '<h1>Intelligent Football Predictions for Tuesday 22 December 2026</h1>',
    rowHtml('20:00', 'LIVERPOOL - BOURNEMOUTH', 75, 15, 10, 'tip_p1')
  );
  const parsed = parseProSoccerPage(html, '2026-12-23');
  assert.equal(parsed.actualDate, '2026-12-22');
  assert.deepEqual(parsed.matches, []);
});

test('cached ProSoccer rows and out-of-range dates are not resurrected into fresh data', () => {
  const cached = {
    matches: [
      { match: 'LIVERPOOL - BOURNEMOUTH', date: '2026-12-23', source: 'prosoccer' },
      { match: 'OLD FIXTURE', date: '2026-12-01' },
      { match: 'STATAREA TODAY', date: '2026-12-23' },
      { match: 'STATAREA YESTERDAY', date: '2026-12-22' }
    ]
  };
  const fresh = {
    dates: ['2026-12-23', '2026-12-22', '2026-12-24'],
    matches: [{ match: 'STRANREAR - ANNAN', date: '2026-12-23' }]
  };
  assert.deepEqual(findMissedMatches(cached, fresh), [
    { match: 'STATAREA TODAY', date: '2026-12-23' },
    { match: 'STATAREA YESTERDAY', date: '2026-12-22' }
  ]);
});

test('static build recovery does not resurrect stale cached ProSoccer rows', () => {
  const committed = {
    matches: [
      { match: 'LIVERPOOL - BOURNEMOUTH', date: '2026-12-23', source: 'prosoccer' },
      { match: 'STATAREA MISSED', date: '2026-12-23' },
      { match: 'OLD FIXTURE', date: '2026-12-01' }
    ]
  };
  const fresh = {
    dates: ['2026-12-23', '2026-12-22', '2026-12-24'],
    matches: [{ match: 'STRANREAR - ANNAN', date: '2026-12-23' }],
    totalMatches: 1
  };
  const recovered = recoverMissedFixtures(fresh, committed);
  assert.deepEqual(recovered.matches.map(m => m.match), ['STATAREA MISSED', 'STRANREAR - ANNAN']);
  assert.equal(recovered.totalMatches, 2);
});

test('ProSoccer URLs follow the calendar weekday of the requested date', () => {
  assert.equal(getProSoccerUrl('2026-12-23'), 'https://www.prosoccer.gr/en/football/predictions/Wednesday.html');
  assert.equal(getProSoccerUrl('2026-12-22'), 'https://www.prosoccer.gr/en/football/predictions/Tuesday.html');
});
