const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const chat = require('../public/sportybuilder-chat.js');
const { validateSportyFilters, matchesSportyFilters, withinTargetWindow, parseRecentForm, recordSignalFor, chooseRecordSignal, selectionAccuracyScore, selectionSafetyFactor, pickModelTotalLine, pickTeamCornerLine, findOptimalCombination, HSH_LOOKAHEAD_HOURS, SPORTYBUILDER_WINDOW_OPTIONS } = require('../src/services/sportyBuilder.js');

test('parses winning basketball request with minimum odds', () => {
  const result = chat.parseIntent('book 10 winning basketball matches with at least 2 odds each');

  assert.equal(result.recognized, true);
  assert.equal(result.intent.sport, 'basketball');
  assert.equal(result.intent.numLegs, 10);
  assert.equal(result.intent.minOddsPerLeg, 2);
  assert.equal(result.intent.straightWinsOnly, true);
  assert.match(result.errors.join(' '), /exceed the 50x ticket limit/);
});

test('parses winning corner matches without applying straight-win filter', () => {
  const result = chat.parseIntent('book 5 winning corner matches today');

  assert.equal(result.recognized, true);
  assert.deepEqual(result.intent.markets, ['corners']);
  assert.equal(result.intent.numLegs, 5);
  assert.equal(result.intent.straightWinsOnly, false);
  assert.equal(result.intent.suggestedTargetOdds, 7.59);
  assert.deepEqual(result.errors, []);
});

test('parses league, market and bare minimum odds', () => {
  const result = chat.parseIntent('EPL and La Liga BTTS with min 1.50');

  assert.equal(result.recognized, true);
  assert.deepEqual(result.intent.markets, ['btts']);
  assert.deepEqual(result.intent.leagues, ['premier league', 'la liga']);
  assert.equal(result.intent.minOddsPerLeg, 1.5);
});

test('parses easy football markets without mixing btts sides', () => {
  const under = chat.parseIntent('book 5 under 2.5 football matches');
  assert.equal(under.recognized, true);
  assert.deepEqual(under.intent.markets, ['under25']);
  assert.equal(under.intent.numLegs, 5);

  const no = chat.parseIntent('4 btts no matches min 1.30');
  assert.deepEqual(no.intent.markets, ['bttsno']);
  assert.equal(no.intent.minOddsPerLeg, 1.3);
  assert.equal(no.intent.numLegs, 4);

  const dc = chat.parseIntent('dc 12 premier league');
  assert.deepEqual(dc.intent.markets, ['dc12']);
  assert.deepEqual(dc.intent.leagues, ['premier league']);

  const over = chat.parseIntent('over 3.5 target 6x');
  assert.deepEqual(over.intent.markets, ['over35']);
  assert.equal(over.intent.targetOdds, 6);
  assert.equal(over.intent.numLegs, null);
});

test('does not confuse max odds with a match count', () => {
  const result = chat.parseIntent('min 3 max 2 football');

  assert.equal(result.intent.numLegs, null);
  assert.equal(result.intent.minOddsPerLeg, 3);
  assert.equal(result.intent.maxOddsPerLeg, 2);
  assert.match(result.errors.join(' '), /Maximum odds per leg must be greater/);
});

test('uses realistic target odds for highest scoring half legs', () => {
  const result = chat.parseIntent('5 highest scoring half matches');

  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.intent.markets, ['highestscoringhalf']);
  assert.equal(result.intent.numLegs, 5);
  assert.equal(result.intent.suggestedTargetOdds, 3.71);
});

test('parses natural count phrasings without mistaking them for target odds', () => {
  const straight = chat.parseIntent('give me five straight wins with min 1.40');
  assert.equal(straight.intent.numLegs, 5);
  assert.deepEqual(straight.intent.markets, ['1x2']);
  assert.equal(straight.intent.straightWinsOnly, true);
  assert.equal(straight.intent.minOddsPerLeg, 1.4);

  const accumulator = chat.parseIntent('3 x over 2.5 football');
  assert.equal(accumulator.intent.numLegs, 3);
  assert.deepEqual(accumulator.intent.markets, ['over25']);
  assert.equal(accumulator.intent.targetOdds, null);

  const legs = chat.parseIntent('4-leg btts no');
  assert.equal(legs.intent.numLegs, 4);
  assert.deepEqual(legs.intent.markets, ['bttsno']);

  const oneXTwo = chat.parseIntent('5 x 1x2 football');
  assert.equal(oneXTwo.intent.numLegs, 5);
  assert.deepEqual(oneXTwo.intent.markets, ['1x2']);
  assert.equal(oneXTwo.intent.targetOdds, null);
});

test('parses btts no aliases and spaced total lines', () => {
  const phrase = chat.parseIntent('both teams to score no with min 1.30');
  assert.deepEqual(phrase.intent.markets, ['bttsno']);
  assert.equal(phrase.intent.minOddsPerLeg, 1.3);

  const alias = chat.parseIntent('bttsng football');
  assert.deepEqual(alias.intent.markets, ['bttsno']);

  const totals = chat.parseIntent('o2 5 and u1 5 football');
  assert.deepEqual(totals.intent.markets, ['over25', 'under15']);
  assert.equal(totals.intent.numLegs, null);
});

test('parses natural odds phrasing, NBA shorthand and half qualifiers', () => {
  const odds = chat.parseIntent('odds at least 1.5 and odds at most 3 football');
  assert.equal(odds.intent.minOddsPerLeg, 1.5);
  assert.equal(odds.intent.maxOddsPerLeg, 3);

  const nba = chat.parseIntent('NBA moneyline accumulator odds 6 five legs');
  assert.equal(nba.intent.sport, 'basketball');
  assert.deepEqual(nba.intent.markets, ['1x2']);
  assert.equal(nba.intent.numLegs, 5);
  assert.equal(nba.intent.targetOdds, 6);

  const half = chat.parseIntent('2nd half over 1.5 football');
  assert.deepEqual(half.intent.markets, ['over15']);
});

test('highest scoring half fixtures use a longer lookahead than the default window', () => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  }).formatToParts(new Date(Date.now() + 48 * 3600 * 1000));
  const value = type => parts.find(p => p.type === type).value;
  const date = `${value('year')}-${value('month')}-${value('day')}`;
  const time = `${value('hour') === '24' ? '00' : value('hour')}:${value('minute')}`;

  assert.equal(withinTargetWindow(date, time), false);
  assert.equal(withinTargetWindow(date, time, HSH_LOOKAHEAD_HOURS), true);
});

test('backend accepts valid chat filters', () => {
  const result = validateSportyFilters({
    sport: 'basketball',
    markets: ['1x2'],
    minOddsPerLeg: 2,
    numLegs: 3,
    straightWinsOnly: true
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.filters.markets, ['1x2']);
  assert.equal(result.filters.numLegs, 3);
  assert.equal(result.filters.straightWinsOnly, true);
});

test('backend accepts the easy market aliases', () => {
  const result = validateSportyFilters({
    sport: 'football',
    markets: ['btts no', 'under 2 5', 'over 3 5', 'double chance 12']
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.filters.markets, ['bttsno', 'under25', 'over35', 'dc12']);
});

test('backend rejects unsupported sport/market combinations', () => {
  const result = validateSportyFilters({
    sport: 'basketball',
    markets: ['corners'],
    numLegs: 21,
    minOddsPerLeg: 0.5
  });

  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /Football markets need football or all sports/);
  assert.match(result.errors.join(' '), /Number of matches must be a whole number between 2 and 20/);
  assert.match(result.errors.join(' '), /Minimum odds per leg must be between 1.06 and 20/);
});

test('backend rejects impossible leg count at minimum odds', () => {
  const result = validateSportyFilters({ numLegs: 10, minOddsPerLeg: 2 });

  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /exceed the 50x ticket limit/);
});

test('parses perfect, near-perfect and dominant recent-form records', () => {
  const perfect = parseRecentForm('WWWWW');
  assert.equal(perfect.perfect, true);
  assert.equal(perfect.nearPerfect, true);
  assert.equal(perfect.wins, 5);

  const near = parseRecentForm('WWWLW');
  assert.equal(near.perfect, false);
  assert.equal(near.nearPerfect, true);

  const signal = recordSignalFor('home', 'WWWWW', {
    wins: { home: 4, away: 1 },
    meets: 5
  });
  assert.equal(signal.side, 'home');
  assert.equal(signal.dominant, true);
  assert.equal(signal.qualityScore, 99);
  assert.equal(signal.dominance.share, 0.8);
});

test('chooses the stronger perfect or dominant side for the builder', () => {
  const selected = chooseRecordSignal(
    { home: 'WWWWW', away: 'LWWWWW' },
    { wins: { home: 4, away: 1 }, meets: 5 },
    null
  );
  assert.equal(selected.side, 'home');
  assert.equal(selected.qualityScore, 99);

  const dominantAway = chooseRecordSignal(
    { home: 'WWLDL', away: 'WWWWW' },
    { wins: { home: 0, away: 4 }, meets: 5 },
    'away'
  );
  assert.equal(dominantAway.side, 'away');
  assert.equal(dominantAway.dominant, true);
});

test('matchesSportyFilters enforces straight wins and minimum odds', () => {
  const filters = validateSportyFilters({
    markets: ['1x2'],
    minOddsPerLeg: 1.5,
    straightWinsOnly: true
  }).filters;

  const homeWin = { category: '1x2', tip: '1', odds: 1.8, league: 'Premier League' };
  const doubleChance = { category: '1x2', tip: '1X', odds: 1.8, league: 'Premier League' };
  const lowOdds = { category: '1x2', tip: '2', odds: 1.2, league: 'Premier League' };

  assert.equal(matchesSportyFilters(homeWin, filters), true);
  assert.equal(matchesSportyFilters(doubleChance, filters), false);
  assert.equal(matchesSportyFilters(lowOdds, filters), false);
});

test('backend accepts only the supported Pro kickoff windows', () => {
  assert.deepEqual([...SPORTYBUILDER_WINDOW_OPTIONS], [3, 6, 12, 24, 48]);

  for (const hours of SPORTYBUILDER_WINDOW_OPTIONS) {
    const result = validateSportyFilters({ windowHours: hours });
    assert.equal(result.ok, true);
    assert.equal(result.filters.windowHours, hours);
  }

  assert.equal(validateSportyFilters({}).filters.windowHours, null);

  const invalid = validateSportyFilters({ windowHours: 5 });
  assert.equal(invalid.ok, false);
  assert.match(invalid.errors.join(' '), /Time window must be one of/);
});

test('sporty builder pages no longer expose kickoff window controls', () => {
  for (const file of ['public/index.html', 'public/ticket-builder.html']) {
    const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.doesNotMatch(html, /data-hours="/);
    assert.doesNotMatch(html, /windowHours/);
    assert.doesNotMatch(html, /Select Kickoff Window/i);
    assert.doesNotMatch(html, /Kickoff window/i);
  }
});

test('builder pages use current branding', () => {
  for (const file of ['public/index.html', 'public/ticket-builder.html']) {
    const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.doesNotMatch(html, /AI SportyBet Code Builder|Auto SportyBet Code Builder/);
    assert.match(html, /Sporty Code Generator/);
  }
  for (const file of ['public/betpawa-builder.html', 'public/1xbet-builder.html']) {
    const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.match(html, /<meta name="robots" content="noindex,nofollow">/);
    assert.match(html, /<meta http-equiv="refresh" content="0; url=\/">/);
    assert.doesNotMatch(html, /Auto (betPawa|1xBet) Code Builder/i);
  }
});

test('homepage does not render the inline sporty builder widget', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.doesNotMatch(html, /sportyHomeWidget/);
  assert.doesNotMatch(html, /SPORTYBUILDER_ENABLED/);
  assert.doesNotMatch(html, /\/api\/sportybuilder\/generate/);
  assert.doesNotMatch(html, /Generate SportyBet Code/);
  assert.match(html, /<a[^>]+href="\/ticket-builder\.html"/);
});

test('sporty code generator page targets its primary SEO keywords', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'ticket-builder.html'), 'utf8');
  assert.match(html, /<title>Sporty Code Generator [-\u2014] Free SportyBet Booking Code Generator<\/title>/);
  assert.match(html, /<h1>Sporty <span>Code Generator<\/span><\/h1>/);
  assert.match(html, /Generate a free SportyBet code for today/i);
  assert.match(html, /SportyBet code builder/i);
  assert.match(html, /Can I get a Sporty code for today\?/i);
  const blocks = Array.from(html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g));
  assert.ok(blocks.length >= 3);
  blocks.forEach(block => JSON.parse(block[1]));
});

test('live pages keep favicon and core SEO head tags', () => {
  const files = [
    'public/index.html',
    'public/404.html',
    'public/admin.html',
    'public/account.html',
    'public/app.html',
    'public/login.html',
    'public/offline.html',
    'public/reset-password.html',
    'public/signup.html',
    'public/policy.html',
    'public/privacy.html',
    'public/terms.html',
    'public/advertise.html',
    'public/contact.html',
    'public/ticket-builder.html',
    'public/predictions/corners.html',
    'public/predictions/corners-1x2.html'
  ];
  for (const file of files) {
    const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.doesNotMatch(html, /^\uFEFF/);
    const head = (html.match(/<head[\s>][\s\S]*?<\/head>/i) || [''])[0];
    assert.equal((head.match(/<link[^>]+rel=["']?icon/gi) || []).length, 1, file);
    assert.equal((head.match(/<meta[^>]+name=["']description["']/gi) || []).length, 1, file);
    assert.equal((head.match(/<link[^>]+rel=["']canonical["']/gi) || []).length, 1, file);
    assert.equal((head.match(/<meta[^>]+property=["']og:title["']/gi) || []).length, 1, file);
    assert.equal((head.match(/<meta[^>]+property=["']og:description["']/gi) || []).length, 1, file);
    assert.equal((head.match(/<meta[^>]+property=["']og:image["']/gi) || []).length, 1, file);
    assert.equal((head.match(/<meta[^>]+name=["']twitter:card["']/gi) || []).length, 1, file);
  }
});

test('shared head generators emit one favicon and complete open graph tags', () => {
  const { wrapPage } = require('../scripts/lib/layout');
  const { renderHead } = require('../scripts/lib/seo-blocks');
  const opts = { title: 'Test', description: 'Test page', keywords: 'test', canonicalUrl: 'https://winfulltime.com/test/' };
  const heads = [
    wrapPage({ ...opts, breadcrumbs: [{ label: 'Home', href: '/' }, { label: 'Test', href: '/test/' }], body: '' }),
    renderHead(opts)
  ];
  for (const head of heads) {
    assert.equal((head.match(/<link[^>]+rel=["']?icon/gi) || []).length, 1);
    assert.equal((head.match(/<meta[^>]+name=["']apple-mobile-web-app-capable["']/gi) || []).length, 1);
    assert.equal((head.match(/<meta[^>]+property=["']og:site_name["']/gi) || []).length, 1);
    assert.equal((head.match(/<meta[^>]+property=["']og:locale["']/gi) || []).length, 1);
  }
});

test('chat widget is reactivated with an active cache-busting version', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'chat-widget.js'), 'utf8');
  assert.match(js, /var CHATBOT_ENABLED=true;/);
  for (const file of ['public/index.html', 'public/ticket-builder.html', 'public/predictions/1x2.html']) {
    const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.match(html, /\/chat-widget\.js\?v=active-20261214/);
  }
});

test('core free prediction pages add the mobile Sporty Code Generator banner', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'sponsor-banner.js'), 'utf8');
  assert.match(js, /sporty-code-generator-banner-600\.webp/);
  assert.match(js, /max-width:639px/);
  for (const slug of ['1x2', 'over-1-5', 'over-2-5', 'under-2-5', 'btts']) {
    assert.ok(js.includes(slug));
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'predictions', `${slug}.html`), 'utf8');
    assert.match(html, /\/sponsor-banner\.js\?v=9/);
  }
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'public', 'images', 'sporty-code-generator-banner.webp')));

  const cards = Array.from({ length: 6 }, (_, i) => `<div class="match-card fade-in">CARD${i + 1}</div>`).join('');
  const styles = [];
  const context = {
    location: { pathname: '/predictions/1x2' },
    window: { matchMedia: () => ({ matches: true }) },
    document: {
      head: { appendChild: style => styles.push(style.textContent) },
      getElementById: () => null,
      createElement: () => ({})
    }
  };
  vm.runInNewContext(js, context);
  const output = context.window.wftSponsor.insertSponsor(cards);
  assert.ok(output.indexOf('CARD3') < output.indexOf('wft-sporty-banner'));
  assert.ok(output.indexOf('wft-sporty-banner') < output.indexOf('CARD4'));
  assert.match(styles.join(''), /max-width:639px/);

  context.location.pathname = '/predictions/corners';
  assert.ok(!context.window.wftSponsor.insertSponsor(cards).includes('wft-sporty-banner'));

  const home = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(home, /\/sponsor-banner\.js\?v=9/);
  assert.match(home, /wftSponsor\.insertSportyBanner\(html \+ lockedHtml\)/);
  context.location.pathname = '/';
  const homeOutput = context.window.wftSponsor.insertSportyBanner(cards);
  assert.ok(homeOutput.indexOf('CARD3') < homeOutput.indexOf('wft-sporty-banner'));
  assert.ok(homeOutput.indexOf('wft-sporty-banner') < homeOutput.indexOf('CARD4'));
  assert.ok(!homeOutput.includes('wft-ad-slot'));
});

test('sporty builder pages wait for slow generation and retry network failures', () => {
  for (const file of ['public/ticket-builder.html']) {
    const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

    assert.match(html, /SPORTY_REQUEST_TIMEOUT_MS\s*=\s*120000/);
    assert.match(html, /timeoutMs:\s*SPORTY_REQUEST_TIMEOUT_MS/);
    assert.match(html, /attempt < 2/);
    assert.match(html, /failed to fetch/i);
    assert.match(html, /temporarily unavailable/i);
  }
});

test('builders expose a Become VIP CTA for non-Pro users', () => {
  for (const file of ['public/ticket-builder.html']) {
    const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.match(html, /class="builder-vip-cta wft-auth-upgrade"/);
    assert.match(html, /href="\/pricing.html"[^>]*>Become VIP/);
  }
});

test('shared layout exposes Become VIP in the main nav', () => {
  const { applyLayoutToHtml } = require('../src/templates/layout');
  const html = applyLayoutToHtml('<html><head></head><body><header><nav id="nav"></nav></header></body></html>', '/ticket-builder');
  assert.match(html, /<a href="\/pricing.html"[^>]*>Become VIP<\/a>/);
});

test('retired code builders are removed from layout and builder tabs', () => {
  const { applyLayoutToHtml } = require('../src/templates/layout');
  const source = '<html><head></head><body><header><nav id="nav"><a href="/betpawa-builder.html">Auto betPawa Code Builder</a></nav></header><footer><ul><li><a href="/1xbet-builder.html">Auto 1xBet Code Builder</a></li></ul></footer></body></html>';
  const html = applyLayoutToHtml(source, '/');
  assert.doesNotMatch(html, /(?:betpawa|1xbet)-builder/i);
  assert.doesNotMatch(html, /Auto (betPawa|1xBet) Code Builder/i);

  const tabs = fs.readFileSync(path.join(__dirname, '..', 'public', 'builder-tabs.js'), 'utf8');
  assert.doesNotMatch(tabs, /(?:betpawa|1xbet)-builder/i);

  const sitemap = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'update-sitemap.js'), 'utf8');
  assert.doesNotMatch(sitemap, /(?:betpawa|1xbet)-builder\.html/i);

  const redirects = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'generate-redirects.js'), 'utf8');
  assert.doesNotMatch(redirects, /'(?:1xbet|betpawa)-builder': '\/(?:1xbet|betpawa)-builder\.html'/i);
});

test('accuracy scoring prefers shorter prices over perfect long-shot records', () => {
  const safe = selectionAccuracyScore({ odds: 1.25, qualityScore: 82, confidence: 86 });
  const risky = selectionAccuracyScore({ odds: 1.60, qualityScore: 99, confidence: 99 });

  assert.ok(safe > risky);
});

test('accuracy scoring handles missing and invalid candidates', () => {
  assert.equal(selectionAccuracyScore(null), 0);
  assert.equal(selectionAccuracyScore({ odds: 0, qualityScore: 90, confidence: 90 }) > 0, true);
});

test('independent forecast evidence can adjust odds-based ranking without overriding strong market prices', () => {
  const marketOnly = selectionAccuracyScore({ odds: 1.40 });
  const supported = selectionAccuracyScore({ odds: 1.50, sourceSignals: [{ source: 'Forebet', probability: 0.90 }] });
  const unsupportedLongerPrice = selectionAccuracyScore({ odds: 1.60, confidence: 99, qualityScore: 99 });

  assert.ok(supported > marketOnly);
  assert.ok(marketOnly > unsupportedLongerPrice);
});

test('combination selection can relax an unattainable target and exclude bookmaker-rejected fixtures', () => {
  const candidates = [
    { home: 'Alpha', away: 'Beta', match: 'Alpha - Beta', odds: 1.40 },
    { home: 'Gamma', away: 'Delta', match: 'Gamma - Delta', odds: 1.50 },
    { home: 'Epsilon', away: 'Zeta', match: 'Epsilon - Zeta', odds: 1.60 }
  ];

  assert.equal(findOptimalCombination(candidates, 10, { strictTarget: true }), null);
  const fallback = findOptimalCombination(candidates, 10, { strictTarget: false, excludeMatches: ['Alpha - Beta'] });
  assert.ok(fallback.length >= 2);
  assert.ok(fallback.every((pick) => pick.match !== 'Alpha - Beta'));
});

test('safer total lines need stronger probability and shorter prices', () => {
  const lines = {
    'total=8.5': { over: { marketId: 'm1', outcomeId: 'o1', odds: 1.75, specifier: 'total=8.5' } },
    'total=10.5': { over: { marketId: 'm2', outcomeId: 'o2', odds: 1.55, specifier: 'total=10.5' } }
  };
  const safer = pickModelTotalLine(lines, 8.5, 70, 8.7, 2.2, 0.62);
  assert.equal(safer.total, 8.5);
  assert.equal(pickModelTotalLine({ 'total=10.5': lines['total=10.5'] }, 8.5, 70, 8.7, 2.2, 0.62), null);

  const lower = {
    'total=7.5': { over: { marketId: 'm3', outcomeId: 'o3', odds: 1.45, specifier: 'total=7.5' } },
    'total=8.5': lines['total=8.5']
  };
  assert.equal(pickModelTotalLine(lower, 8.5, 70, 8.7, 2.2, 0.62).total, 7.5);
});

test('safer team corner lines reject thin probabilities and long prices', () => {
  const lines = {
    'total=2.5': { over: { marketId: 'm1', outcomeId: 'o1', odds: 3.0, specifier: 'total=2.5' } },
    'total=3.5': { over: { marketId: 'm2', outcomeId: 'o2', odds: 1.7, specifier: 'total=3.5' } },
    'total=4.5': { over: { marketId: 'm3', outcomeId: 'o3', odds: 1.5, specifier: 'total=4.5' } }
  };
  const pick = pickTeamCornerLine(lines, 5.5);
  assert.equal(pick.total, 3.5);
  assert.equal(pick.side, 'over');
  assert.ok(pick.probability >= 0.72);
  assert.ok(pick.odds <= 2.2);
});

test('higher-volatility markets rank below safer markets at the same price', () => {
  const safe = selectionSafetyFactor({ category: 'over15', qualityScore: 92, confidence: 80, odds: 1.8 });
  const corners = selectionSafetyFactor({ category: 'corners', qualityScore: 78, confidence: 62, odds: 1.8 });
  const cards = selectionSafetyFactor({ category: 'cards', qualityScore: 78, confidence: 60, odds: 1.8 });
  const over35 = selectionSafetyFactor({ category: 'over35', qualityScore: 80, confidence: 68, odds: 1.8 });

  assert.ok(safe > corners);
  assert.ok(safe > cards);
  assert.ok(safe > over35);
  assert.equal(selectionSafetyFactor({ category: 'dc12', qualityScore: 92, confidence: 80, odds: 1.8 }) > corners, true);

  const candidates = [
    { match: 'Safe FC - Safe United', home: 'Safe FC', away: 'Safe United', category: 'over15', tip: 'Over 1.5', odds: 1.8, qualityScore: 92, confidence: 80 },
    { match: 'Risky FC - Risky United', home: 'Risky FC', away: 'Risky United', category: 'corners', tip: 'Over 8.5 Corners', odds: 1.8, qualityScore: 78, confidence: 62 }
  ];
  const combo = findOptimalCombination(candidates, 2, { allowSingleLeg: true });
  assert.equal(combo.length, 1);
  assert.equal(combo[0].category, 'over15');
});
