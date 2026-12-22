const fs = require('fs');
const path = require('path');
const { buildLeagueLabelBySlug, readableLeagueLabel, formatDateChips } = require('./league-labels');
const { CHIPS_CSS, chipsSection, faqBlock, renderHead, collectionPageSchema, generateFaqSchema } = require('./lib/seo-blocks');
const { getLocalDateStr } = require('../src/utils/helpers');

const FAQ_SCHEMA = {
  '1x2': [
    { q: 'What does 1X2 mean in football betting?', a: '1X2 is the standard match result market. 1 means the home team wins, X means the match ends in a draw, and 2 means the away team wins. It covers the three possible outcomes after 90 minutes of regulation time including stoppage time.' },
    { q: 'How accurate are WinFulltime 1X2 predictions?', a: 'Our statistical model analyzes team form, head-to-head records, home/away performance, and league context to assign a probability percentage to each outcome. No system guarantees wins, but probability scores help you assess risk. Higher percentages indicate stronger confidence picks.' },
    { q: 'Do 1X2 predictions include extra time?', a: 'No. All 1X2 predictions cover only the 90-minute regulation result plus stoppage time. Extra time and penalty shootouts are excluded from this market.' },
    { q: 'How often are 1X2 predictions updated?', a: 'Predictions are refreshed daily. The primary update runs at 1:00 AM WAT and a secondary update at 6:00 AM WAT captures late-appearing fixtures across 50+ leagues worldwide.' },
    { q: 'Can I use 1X2 picks in accumulators?', a: 'Yes. 1X2 picks are the most common accumulator legs. Use our Sporty Code Generator to automatically combine 1X2 picks with Over 2.5, BTTS, and other markets for optimized tickets.' },
    { q: 'Which leagues do 1X2 predictions cover?', a: 'WinFulltime covers 50+ leagues including the Premier League, La Liga, Serie A, Bundesliga, Ligue 1, Champions League, Europa League, and second divisions across South America, Africa, and Asia.' }
  ],
  'over-1-5': [
    { q: 'What does Over 1.5 goals mean?', a: 'Over 1.5 means you predict the total goals scored by both teams combined will be 2 or more. Scores of 1-1, 2-0, 0-2, 2-1, or higher win the bet. Scores of 0-0, 1-0, or 0-1 lose.' },
    { q: 'How often do matches go over 1.5 goals?', a: 'Globally, roughly 70-75% of professional football matches produce 2 or more goals. The rate varies by league — the Eredivisie and Bundesliga tend higher, while Ligue 1 and Serie A tend lower.' },
    { q: 'Is Over 1.5 a good accumulator leg?', a: 'Yes. Over 1.5 is one of the most popular accumulator legs due to its high strike rate. It adds a safety buffer while contributing to overall odds. Use our Sporty Code Generator to combine Over 1.5 picks with other markets.' },
    { q: 'How do Over 1.5 predictions differ from Over 2.5?', a: 'Over 1.5 requires 2+ goals while Over 2.5 requires 3+. Over 1.5 has a higher hit rate but shorter odds. Many bettors use Over 1.5 as a foundation leg in accumulators because of its reliability.' },
    { q: 'Do Over 1.5 predictions include own goals?', a: 'Yes. Own goals count toward the total in all goal-based markets including Over 1.5. Any goal scored by either team counts.' },
    { q: 'How are Over 1.5 predictions generated?', a: 'Our statistical model evaluates average goals per game, attack vs defense matchups, both teams\' scoring records, historical over 1.5 rates, and home/away scoring patterns. Picks with 80%+ probability are the strongest.' }
  ],
  'over-2-5': [
    { q: 'What does Over 2.5 goals mean?', a: 'Over 2.5 means the total goals scored by both teams must be 3 or more. Scores like 2-1, 3-0, 1-2, 2-2, or higher win. Scores of 0-0, 1-0, 0-1, or 1-1 lose.' },
    { q: 'How often do matches go over 2.5 goals?', a: 'Approximately 50-55% of professional football matches produce 3 or more goals. The rate varies significantly by league — the Eredivisie and Bundesliga consistently produce the highest Over 2.5 rates.' },
    { q: 'Is Over 2.5 the best goal market for accumulators?', a: 'Over 2.5 is the sweet spot for most bettors — it offers a good balance of odds (typically 1.70-2.10) and probability. Combined with 1X2 picks, it creates well-rounded accumulator tickets.' },
    { q: 'How do Over 2.5 predictions work?', a: 'Our model analyzes attacking strength, defensive vulnerability, head-to-head goal history, recent scoring form, and match context. Matches with probabilities above 70% are flagged as strong Over 2.5 candidates.' },
    { q: 'Which leagues produce the most Over 2.5 results?', a: 'The Eredivisie (Netherlands), Bundesliga (Germany), and Swiss Super League consistently produce the highest Over 2.5 rates. The Premier League and La Liga also tend to have above-average goal totals.' },
    { q: 'When are Over 2.5 predictions updated?', a: 'Predictions refresh daily at 1:00 AM WAT with a secondary update at 6:00 AM WAT to catch late-appearing fixtures. Coverage spans 50+ leagues worldwide.' }
  ],
  'under-2-5': [
    { q: 'What does Under 2.5 goals mean?', a: 'Under 2.5 means the total goals scored by both teams must be 2 or fewer. Scores of 0-0, 1-0, 0-1, and 1-1 win. Any match with 3 or more goals loses.' },
    { q: 'How often do matches go under 2.5 goals?', a: 'Approximately 45-50% of professional football matches finish with 2 or fewer total goals. The rate varies significantly by league — Ligue 1 and Serie A consistently produce higher Under 2.5 rates than the Eredivisie or Bundesliga.' },
    { q: 'Is Under 2.5 a good accumulator leg?', a: 'Under 2.5 works well in accumulators when you target defensive matchups and low-scoring leagues. Pair it with 1X2 picks on strong defenses for balanced tickets.' },
    { q: 'How do Under 2.5 predictions work?', a: 'Our model analyzes defensive solidity, attacking weakness, head-to-head goal history, recent scoring form, and match context. Matches with high Under 2.5 probability are flagged as strong candidates.' },
    { q: 'Which leagues produce the most Under 2.5 results?', a: 'Ligue 1 (France), Serie A (Italy), and several South American leagues consistently produce the highest Under 2.5 rates. Defensive tactical setups drive these totals down.' },
    { q: 'When are Under 2.5 predictions updated?', a: 'Predictions refresh daily at 1:00 AM WAT with a secondary update at 6:00 AM WAT to catch late-appearing fixtures. Coverage spans 50+ leagues worldwide.' }
  ],
  'ht-ft': [
    { q: 'What does HT/FT mean in football betting?', a: 'HT/FT (Half Time/Full Time) is a two-part market. The first part predicts the scoreline state at half time (1 = home leading, X = level, 2 = away leading), and the second part predicts the match result at full time. A tip like "1/1" means the home team is ahead at half time and still wins at full time.' },
    { q: 'Which HT/FT combos are most likely?', a: 'Diagonal combos where the half-time and full-time results match (1/1, X/X, 2/2) are the most probable because half-time leaders usually go on to win. We always boost these over swing combos where a half-time lead shifts before the final whistle.' },
    { q: 'How likely is a home team that leads at half time to win?', a: 'Historically, roughly 70-80% of teams that hold a lead at half time go on to win the match. This makes diagonal home-win combos like 1/1 among the more reliable HT/FT selections.' },
    { q: 'Are HT/FT odds higher than normal match result odds?', a: 'Yes. Because you must predict two outcomes instead of one, HT/FT odds are substantially higher than a simple 1X2 bet. Diagonal combos pay moderate multiples while swing combos like 2/1 carry much larger odds.' },
    { q: 'Which leagues are best for HT/FT betting?', a: 'Matches in leagues with clear favourite/underdog mismatches (e.g. Eredivisie, Bundesliga, and South American top splits) tend to produce the cleanest diagonal HT/FT patterns. We scan all 50+ covered leagues daily.' },
    { q: 'How are HT/FT predictions generated?', a: 'We combine Statarea\'s half-time probability matrix with the full-time 1X2 probabilities, then rank combos by their combined likelihood, always favouring diagonal outcomes and confidence thresholds before publishing.' }
  ],
  'gg2': [
    { q: 'What does GG2+ mean in football betting?', a: 'GG2+ (Gol Gol 2+) means you expect both teams to score 2 or more goals each in the match. Winning scorelines include 2-2, 3-2, 2-3, 3-3 and anything else where each side nets at least twice.' },
    { q: 'How is GG2+ different from BTTS?', a: 'BTTS Yes only needs both teams to score at least once (a 1-1 wins). GG2+ needs each team to score at least twice (a 1-1 loses, a 2-2 wins), making it a far bigger price and a rarer outcome.' },
    { q: 'Does GG2+ require over 4.5 total goals?', a: 'Yes. Since each team must score 2+, the match always produces 4 or more goals in total. That makes Over 3.5 goals a strict prerequisite and Over 4.5 an implied requirement of every GG2+ ticket.' },
    { q: 'Are GG2+ tips good for accumulators?', a: 'GG2+ pays very high odds, so a single selection is often strong enough for a multi. We recommend pairing GG2+ picks with Over 3.5 goals or lower-stakes legs rather than stacking several GG2+ selections together.' },
    { q: 'Which matches suit GG2+?', a: 'High-scoring fixtures between two attacking teams with vulnerable defences — typically the Eredivisie, Bundesliga, or open South American matchups — suit GG2+ best. Our model looks for strong Over 3.5 and BTTS signals.' },
    { q: 'How are GG2+ probabilities calculated?', a: 'Using Statarea over-lines (Over 1.5/2.5/3.5) we fit a Poisson goal model, split expected goals between home and away from the 1X2 spread, then multiply P(home scores 2+) by P(away scores 2+). Only picks above a confidence threshold are published.' }
  ],
  'btts': [
    { q: 'What does BTTS mean in football betting?', a: 'BTTS stands for Both Teams To Score. A BTTS Yes bet wins if both teams score at least one goal during the 90 minutes of regulation time. It does not matter which team wins or loses.' },
    { q: 'How often does BTTS land?', a: 'BTTS Yes occurs in roughly 50-55% of professional football matches globally. The rate is higher in attacking leagues like the Eredivisie and Bundesliga where teams play more open football.' },
    { q: 'Do own goals count for BTTS?', a: 'Yes. Any goal scored by either team, including own goals, counts toward the BTTS outcome. If both teams have at least one goal on the scoreboard, BTTS Yes wins.' },
    { q: 'What makes a good BTTS match?', a: 'Strong BTTS candidates feature two teams with good attacking records and questionable defenses. Matches between mid-table teams with leaky backlines are ideal. One-sided mismatches are less likely to produce BTTS.' },
    { q: 'Is BTTS good for accumulators?', a: 'Yes. BTTS picks typically offer odds between 1.70 and 2.00, making them solid accumulator legs. Combining BTTS with Over 2.5 and 1X2 creates balanced tickets with good returns.' },
    { q: 'What is the difference between BTTS Yes and BTTS No?', a: 'BTTS Yes wins when both teams score. BTTS No wins when at least one team fails to score. They are complementary markets — we publish both so you can match the right pick to each fixture.' }
  ],
  'btts-no': [
    { q: 'What does BTTS No mean?', a: 'BTTS No means you are betting that at least one team will not score in the match. Winning scorelines include 1-0, 0-1, 2-0, 0-2, 3-0, and 0-0. Any result where both teams score loses.' },
    { q: 'When is BTTS No most likely?', a: 'BTTS No is most likely when a strong defensive team hosts a weak attacking team, or in matches with low historical goal totals. Our predictions highlight the highest-confidence BTTS No fixtures daily.' },
    { q: 'Does a 0-0 draw win BTTS No?', a: 'Yes. A 0-0 result means neither team scored, which satisfies the BTTS No condition. Any clean sheet — whether 0-0, 1-0, or 2-0 — wins a BTTS No bet.' },
    { q: 'How does BTTS No differ from Under 2.5?', a: 'BTTS No only requires one team to fail to score (a 2-0 wins). Under 2.5 requires fewer than 3 total goals (a 1-1 wins). They overlap but are not the same market.' },
    { q: 'What teams are good BTTS No candidates?', a: 'Teams with 10+ clean sheets in a season, strong goalkeepers, and defensive tactical setups are prime BTTS No picks. Teams that struggle to score away from home also increase BTTS No probability.' },
    { q: 'Can I combine BTTS No with other markets?', a: 'Yes. BTTS No pairs well with Under 2.5 goals and 1X2 bets where a clean sheet is expected. Use our Sporty Code Generator to combine BTTS No with other markets for balanced accumulators.' }
  ],
  'unbeaten': [
    { q: 'What counts as an unbeaten streak?', a: 'An unbeaten streak is a sequence of consecutive matches in which a team has not lost. This includes wins and draws. A streak ends when the team suffers a defeat. We track streaks of 5 or more games across all competitions.' },
    { q: 'How is an unbeaten streak different from a win streak?', a: 'A win streak only counts consecutive victories, while an unbeaten streak includes draws. A team can be unbeaten in 10 games but have drawn 4 of them. Unbeaten streaks are a broader measure of consistency.' },
    { q: 'Why do unbeaten streaks matter for betting?', a: 'Teams on long unbeaten runs signal tactical consistency and psychological confidence. Mid-table teams with quiet 8-12 game unbeaten runs often offer value odds. Unbeaten streaks help identify form that bookmakers may undervalue.' },
    { q: 'Can I combine unbeaten streaks with other markets?', a: 'Yes. Unbeaten streak data works well alongside 1X2 tips and Over 1.5 goals in accumulators. Teams on long unbeaten runs are statistically more likely to avoid defeat, making them strong double-chance or draw-no-bet picks.' },
    { q: 'How do I read the unbeaten streak badges?', a: 'Each match card shows the fixture, kick-off time, league, and streak badges. A badge reading "8 unbeaten" means the team has not lost in their last 8 matches. Some entries show "home" or "away" to indicate the streak applies to specific venues only.' },
    { q: 'When is unbeaten streak data updated?', a: 'Data updates daily. The primary update runs at 1:00 AM WAT and a secondary update at 6:00 AM WAT ensures late results and newly scheduled fixtures are captured across dozens of leagues worldwide.' }
  ],
  'perfect-record': [
    { q: 'What is a perfect record prediction?', a: 'A perfect record pick highlights a fixture where at least one team won all of its last five matches. The form string must be W-W-W-W-W; draws or losses do not qualify.' },
    { q: 'How is perfect record different from unbeaten or winning streak?', a: 'Unbeaten includes draws and winning streak can count any run of consecutive wins. Perfect record is stricter: the last five results must all be wins.' },
    { q: 'Do both teams need five wins?', a: 'No. A match qualifies when either side has five wins in its last five matches. When both teams qualify, the card shows each qualifying team.' },
    { q: 'Can perfect record picks lose?', a: 'Yes. Recent form is a snapshot, not a guarantee. Injuries, rotation, motivation and opponent strength can all end a winning run, so use these picks as form signals rather than certainties.' },
    { q: 'Can free users see all perfect record picks?', a: 'Yes. Perfect record picks are currently free to view, so every qualifying match for the selected date is shown.' }
  ],
  'corners': [
    { q: 'What do corner predictions cover?', a: 'Our corner predictions identify matches likely to have a high number of corners. We track the Over 8.5 corners market, combining team corner trends with current match data to find the strongest daily candidates.' },
    { q: 'How are corner predictions calculated?', a: 'Each prediction uses historical corner statistics, expected corner totals and current source probabilities. We prioritise matches projected for 8.5 corners or more and show the supporting expected total, confidence and league for each pick.' },
    { q: 'What does "hit rate" mean for corners?', a: 'Hit rate is the percentage of recent matches in which the selected corners line landed. For Over 8.5, a high hit rate means recent comparable fixtures have regularly finished with 9 corners or more. We show the source confidence and expected total with every pick.' },
    { q: 'Which leagues have the most corners?', a: 'Leagues like the Eredivisie, Allsvenskan, Eliteserien, and Serie B tend to produce higher corner counts due to their attacking styles. Our predictions span 50+ leagues and highlight the highest corner-producing fixtures daily.' },
    { q: 'Can I use corner picks in accumulators?', a: 'Yes. Corner picks with high hit rates make solid accumulator legs. Combine corners with 1X2, Over 2.5, or BTTS picks using our Sporty Code Generator for diversified accumulator tickets.' },
    { q: 'When are corner predictions updated?', a: 'Corner predictions update daily alongside all other markets. The primary refresh runs at 1:00 AM WAT with a secondary update at 6:00 AM WAT to capture fixtures that appear closer to matchday.' }
  ],
  'corners-1x2': [
    { q: 'What does Corners 1X2 mean?', a: 'Corners 1X2 predicts which team will win the corner-kick count. 1 means the home team finishes with more corners, X means both teams finish level on corners, and 2 means the away team wins the corner count.' },
    { q: 'How is a Corners 1X2 prediction calculated?', a: 'We build home and away corner profiles from football-data.co.uk results, project each team\'s corner total for the fixture, and convert those projections into home, draw, and away probabilities. Historical venue-specific corner results are blended with the statistical model.' },
    { q: 'Does Corners 1X2 use total corners or match result?', a: 'It uses only the corner count. A team can lose the match but win the corner count, and the Corners 1X2 pick would still win. Goals do not affect the settlement of this market.' },
    { q: 'Can a Corners 1X2 pick be a draw?', a: 'Yes. If both teams finish with the same number of corners, the X selection wins. Corner draws are less common than home or away corner wins, but the model prices them in every fixture.' },
    { q: 'Which leagues are covered by Corners 1X2?', a: 'The pipeline covers the domestic leagues supplied by football-data.co.uk, including the Premier League, Championship, Bundesliga, Serie A, La Liga, Ligue 1, Eredivisie, Primeira Liga, Super Lig, and Scottish Premiership, plus European cup fixtures involving those clubs.' },
    { q: 'When are Corners 1X2 predictions updated?', a: 'The market refreshes daily alongside the other football-data pipelines. Fixtures come from ESPN, and the model uses the latest available season results to project each team\'s corner count.' }
  ],
  'cards': [
    { q: 'What do cards predictions cover?', a: 'Our cards predictions identify matches likely to produce a high number of yellow cards. We analyze team discipline records, historical booking trends, and referee tendencies to highlight fixtures with the strongest card-count patterns.' },
{ q: 'How are cards predictions calculated?', a: 'Each prediction is based on recent booking data. We track how often a team or match has gone over 4.5 cards and only show fixtures where the historical pattern is consistent.' },
{ q: 'What does "Over 4.5 cards" mean?', a: 'Over 4.5 cards means the total yellow and red cards shown in a match should be 5 or more. If the match finishes with 5, 6, or more cards, the Over 4.5 prediction wins.' },
    { q: 'Which factors influence card predictions?', a: 'Key factors include a team average cards per game, derby or rivalry intensity, referee strictness, league discipline norms, and tactical style. Teams that press aggressively or play physically tend to accumulate more bookings.' },
    { q: 'Can I combine cards picks with other markets?', a: 'Yes. Cards picks pair well with 1X2 and Under 2.5 goals in accumulators. Physical, low-scoring matches often produce both fewer goals and more cards, making them natural combination candidates.' },
    { q: 'When are cards predictions updated?', a: 'Cards predictions update daily alongside all other markets. The primary refresh runs at 1:00 AM WAT with a secondary update at 6:00 AM WAT to capture late-appearing fixtures with strong booking trends.' }
  ],
  'winning-streak': [
    { q: 'What is a winning streak in football betting?', a: 'A winning streak is a sequence of consecutive matches in which a team has won every game without a draw or defeat. WinFulltime tracks streaks of 5 or more consecutive victories and pairs them with each team\'s next fixture.' },
    { q: 'How do winning streak predictions help me bet?', a: 'Teams on long winning runs combine confidence, momentum, and proven form, which bookmakers often underprice. Our streak pages surface those teams and their next match so you can judge whether the streak is likely to continue.' },
    { q: 'What does "Back To Back Wins" mean?', a: 'It is the number of consecutive matches a team has won in a row. A badge reading "Back To Back Wins: 11" means the team has won 11 straight matches entering the highlighted fixture.' },
    { q: 'When is winning streak data updated?', a: 'Streak data updates daily. The primary refresh runs at 1:00 AM WAT and a secondary update at 6:00 AM WAT captures the latest results and newly scheduled fixtures across dozens of leagues.' }
  ],
  'losing-streak': [
    { q: 'What is a losing streak?', a: 'A losing streak is a sequence of consecutive matches in which a team has lost every game. We highlight teams on long losing runs along with their next fixture, which is useful for identifying vulnerable sides.' },
    { q: 'Why track losing streaks for betting?', a: 'Teams in poor form often present both a liability and an opportunity. Backing against a team on a long losing run — or fading their win price — is a common strategy, and our data makes those fixtures easy to find.' },
    { q: 'What does "Back To Back Losses" mean?', a: 'It is the number of consecutive defeats a team has suffered. A badge reading "Back To Back Losses: 22" means the team has lost 22 straight matches entering the highlighted fixture.' },
    { q: 'When is losing streak data updated?', a: 'Streak data updates daily. The primary refresh runs at 1:00 AM WAT and a secondary update at 6:00 AM WAT ensures the latest results are reflected across all covered leagues.' }
  ],
  'draws-streak': [
    { q: 'What is a draws streak?', a: 'A draws streak is a sequence of consecutive matches in which a team has drawn every game. WinFulltime tracks teams stuck in long draw runs and pairs them with their next fixture.' },
    { q: 'Why do draw streaks matter for betting?', a: 'Teams repeatedly sharing points are prime candidates for the draw market and double-chance X picks. Identifying a side that keeps drawing helps you target the X outcome in fixtures bookmakers may price too optimistically.' },
    { q: 'What does "Back To Back Draws" mean?', a: 'It is the number of consecutive drawn matches a team has recorded. A badge reading "Back To Back Draws: 5" means the team has drawn 5 straight matches entering the highlighted fixture.' },
    { q: 'When is draws streak data updated?', a: 'Streak data updates daily. The primary refresh runs at 1:00 AM WAT and a secondary update at 6:00 AM WAT keeps the draw-streak pages current with the latest results.' }
  ]
};

function generateFaqHtml(slug) {
  const cat = CATEGORIES[slug];
  const faqs = (cat && FAQ_SCHEMA[slug]) ? FAQ_SCHEMA[slug] : null;
  if (!faqs || faqs.length === 0) return '';
  const intro = null;
  return `<section class="seo-content">
${faqBlock({ heading: 'About These Predictions', intro, faqs })}
</section>`;
}

function todayStr() {
  return getLocalDateStr();
}

function generateNoscriptFallback(slug, catConfig) {
  const dataFile = path.join(__dirname, '..', 'public', 'data', 'predictions.json');
  let rows = '';
  if (fs.existsSync(dataFile)) {
    try {
      const data = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      const key = catConfig.dataKey;
      const matches = (key && data[key]) ? data[key] : [];
      const today = todayStr();
      const todaysMatches = matches.filter(m => m.date === today);
      const todays = todaysMatches.slice(0, 25);
      if (todays.length > 0) {
        rows = todays.map((m) => {
          let label = catConfig.dataKey === 'perfectRecordMatches'
            ? perfectRecordLabel(m)
            : (m.tip || (m.streaks && m.streaks.length ? m.streaks[0].count + ' unbeaten' : ''));
          if (catConfig.dataKey === 'corners1x2Matches' && m.pickTeam) label = `${m.tip} - ${m.pickTeam}`;
          return `<tr><td>${escapeHtml(m.league || '')}</td><td>${escapeHtml(m.match || '')}</td><td>${escapeHtml(m.time || '')}</td><td>${escapeHtml(String(label || ''))}</td>${catConfig.dataKey === 'bttsNoMatches' || !m.probability ? '' : `<td>${escapeHtml(String(m.probability || ''))}%</td>`}</tr>`;
        }).join('');
      }
    } catch (e) {
      console.error('[category-pages] Failed to bake noscript fallback for ' + slug + ':', e.message);
    }
  }

  if (!rows) {
    return `<noscript>
  <div class="noscript-content" style="background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08);border-radius:12px;padding:24px;margin:20px 0;line-height:1.7;color:rgba(232,237,245,.9);">
    <h2 style="margin-top:0;font-size:20px;color:#fff;">${escapeHtml(catConfig.label)} Predictions</h2>
    <p>WinFulltime publishes ${escapeHtml(catConfig.label)} predictions every day. Browse today's picks for this market, explore other <a href="/predictions/1x2">betting markets</a> such as <a href="/predictions/over-1-5">Over 1.5</a>, <a href="/predictions/over-2-5">Over 2.5</a> and <a href="/predictions/btts">BTTS</a>, or jump to a specific <a href="/predictions/league/premier-league/">league</a>.</p>
    <p>Predictions are derived from statistical analysis of form, head-to-head records and league trends. Football predictions can lose &mdash; bet responsibly.</p>
  </div>
</noscript>`;
  }

  return `<noscript>
  <div class="noscript-content" style="background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08);border-radius:12px;padding:24px;margin:20px 0;line-height:1.7;color:rgba(232,237,245,.9);">
    <h2 style="margin-top:0;font-size:20px;color:#fff;">${escapeHtml(catConfig.heading)} Predictions Today</h2>
    <p>Free ${escapeHtml(catConfig.heading)} picks for today's football matches.</p>
    <table style="width:100%;border-collapse:collapse;font-size:14px;">
      <thead><tr style="text-align:left;color:rgba(232,237,245,.55);">
        <th style="padding:8px 12px;border-bottom:1px solid rgba(255,255,255,.1);">League</th>
        <th style="padding:8px 12px;border-bottom:1px solid rgba(255,255,255,.1);">Match</th>
        <th style="padding:8px 12px;border-bottom:1px solid rgba(255,255,255,.1);">Kick-off</th>
        <th style="padding:8px 12px;border-bottom:1px solid rgba(255,255,255,.1);">Tip</th>
        ${catConfig.dataKey === 'bttsNoMatches' ? '' : '<th style="padding:8px 12px;border-bottom:1px solid rgba(255,255,255,.1);">Confidence</th>'}
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p style="margin-top:16px;font-size:13px;">Views are updated when JavaScript is enabled. Football predictions can lose &mdash; bet responsibly.</p>
  </div>
</noscript>`;
}

const CATEGORIES = {
  '1x2': {
    dataKey: 'matches',
    title: '1X2 Football Predictions Today',
    description: 'Free statistical 1X2 football predictions for today. Expert home, draw, and away win tips across 50+ leagues worldwide.',
    keywords: '1X2 predictions, football predictions today, home win tips, draw predictions, away win tips, soccer betting tips',
    heading: '1X2 Predictions',
    label: '1X2',
    linkAnalysis: true
  },
  'over-1-5': {
    dataKey: 'over15Matches',
    title: 'Over 1.5 Goals Predictions Today',
    description: 'Free Over 1.5 goals football predictions for today. Data-driven tips for matches likely to produce 2 or more goals.',
    keywords: 'over 1.5 predictions, over 1.5 goals tips, football goals betting, soccer over under tips',
    heading: 'Over 1.5 Goals',
    label: 'Over 1.5',
    linkAnalysis: true
  },
  'over-2-5': {
    dataKey: 'over25Matches',
    title: 'Over 2.5 Goals Predictions Today',
    description: 'Free Over 2.5 goals football predictions for today. Expert tips for high-scoring matches across major leagues.',
    keywords: 'over 2.5 predictions, over 2.5 goals tips, high scoring football tips, soccer goals betting',
    heading: 'Over 2.5 Goals',
    label: 'Over 2.5',
    linkAnalysis: true
  },
  'under-2-5': {
    dataKey: 'under25Matches',
    title: 'Under 2.5 Goals Predictions Today',
    description: 'Free Under 2.5 goals football predictions for today. Expert tips for defensive, low-scoring matches across major leagues.',
    keywords: 'under 2.5 predictions, under 2.5 goals tips, low scoring football tips, defensive betting tips',
    heading: 'Under 2.5 Goals',
    label: 'Under 2.5',
    linkAnalysis: true
  },
  'ht-ft': {
    dataKey: 'htftMatches',
    gated: false,
    title: 'Half Time Full Time Predictions Today',
    description: 'Half Time Full Time (HT/FT) predictions for today. Combined half-time and full-time result tips across 50+ leagues worldwide. Free members see the full daily list.',
    keywords: 'HT FT predictions, half time full time tips, HT/FT betting tips, half time full time predictions, football HT FT',
    heading: 'Half Time / Full Time',
    label: 'HT/FT',
    linkAnalysis: true
  },
  'gg2': {
    dataKey: 'gg2PlusMatches',
    gated: false,
    title: 'GG2+ Predictions Today (Both Teams 2+ Goals)',
    description: 'GG2+ football predictions for today. Tips for matches where both teams are expected to score 2 or more goals each. Free members see the full daily list.',
    keywords: 'GG2+ predictions, both teams score 2+ goals, GG2+ tips, both teams to score 2, high scoring football tips',
    heading: 'GG2+ (Both Teams 2+ Goals)',
    label: 'GG2+',
    linkAnalysis: true
  },
  'btts': {
    dataKey: 'bttsMatches',
    title: 'BTTS Yes Predictions Today',
    description: 'Free Both Teams to Score (BTTS) predictions for today. Tips for matches where both teams are expected to score.',
    keywords: 'BTTS predictions, both teams to score tips, BTTS yes predictions, soccer both teams to score',
    heading: 'BTTS Yes',
    label: 'BTTS Yes',
    linkAnalysis: true
  },
  'btts-no': {
    dataKey: 'bttsNoMatches',
    title: 'BTTS No Predictions Today',
    description: 'Free Both Teams to Score No predictions for today. Tips for matches where at least one team will fail to score.',
    keywords: 'BTTS no predictions, both teams to score no, clean sheet tips, soccer shutout predictions',
    heading: 'BTTS No',
    label: 'BTTS No',
    linkAnalysis: true
  },
  'unbeaten': {
    dataKey: null,
    gated: false,
    title: 'Unbeaten Streak Predictions Today',
    description: 'Unbeaten streak football predictions for today. Teams on long unbeaten runs and their upcoming fixtures. Free members see the full daily list.',
    keywords: 'unbeaten streak predictions, football unbeaten runs, teams on winning streak, unbeaten football tips',
    heading: 'Unbeaten Streaks',
    label: 'Unbeaten'
  },
  'perfect-record': {
    dataKey: 'perfectRecordMatches',
    gated: false,
    title: 'Perfect Record Predictions Today',
    description: 'Football predictions for teams with five wins in their last five matches, compiled from recent form data across multiple football sources. Browse every qualifying fixture for today and upcoming dates.',
    keywords: 'perfect record predictions, 5 wins in last 5, WWWWW form, perfect recent form football tips, winning form predictions',
    heading: 'Perfect Record',
    label: 'Perfect Record',
    linkAnalysis: true
  },
  'corners': {
    dataKey: 'cornersMatches',
    gated: false,
    title: 'Corner Kick Predictions Today',
    description: 'Corner kick predictions for today. Over 8.5 corners tips with expected totals and source confidence.',
    keywords: 'corner predictions, corner kick betting, over 8.5 corners tips, high corners predictions, football corner tips',
    heading: 'Corner Predictions',
    label: 'Corners',
    linkAnalysis: true
  },
  'corners-1x2': {
    dataKey: 'corners1x2Matches',
    gated: false,
    title: 'Corners 1X2 Predictions Today',
    description: 'Corners 1X2 predictions for today. Projected home, draw, and away corner-count winners based on football-data.co.uk corner history.',
    keywords: 'corners 1x2 predictions, corner match result, home corner wins, away corner wins, corner betting tips',
    heading: 'Corners 1X2',
    label: 'Corners 1X2',
    linkAnalysis: true
  },
  'cards': {
    dataKey: 'cardsMatches',
    gated: false,
    title: 'Cards & Bookings Predictions Today',
    description: 'Yellow cards and bookings predictions for today. Tips for matches likely to produce high card counts based on team discipline trends.',
    keywords: 'cards predictions, yellow cards tips, bookings predictions, football card betting, over cards tips',
    heading: 'Cards Predictions',
    label: 'Cards',
    linkAnalysis: true
  },
  'winning-streak': {
    dataKey: 'winstreakMatches',
    gated: false,
    title: 'Winning Streak Predictions Today',
    description: 'Teams on long winning runs and their next fixture. Winning streak football predictions updated daily across 50+ leagues.',
    keywords: 'winning streak predictions, teams on winning streak, football winning runs, back to back wins tips',
    heading: 'Winning Streaks',
    label: 'Win Streak',
    linkAnalysis: true
  },
  'losing-streak': {
    dataKey: 'losestreakMatches',
    gated: false,
    title: 'Losing Streak Predictions Today',
    description: 'Teams on long losing runs and their next fixture. Losing streak football predictions to identify vulnerable sides, updated daily.',
    keywords: 'losing streak predictions, teams on losing streak, football losing runs, back to back losses tips',
    heading: 'Losing Streaks',
    label: 'Loss Streak',
    linkAnalysis: true
  },
  'draws-streak': {
    dataKey: 'drawstreakMatches',
    gated: false,
    title: 'Draws Streak Predictions Today',
    description: 'Teams stuck in long draw runs and their next fixture. Draws streak football predictions for the draw market, updated daily.',
    keywords: 'draws streak predictions, football draw runs, back to back draws tips, draw market predictions',
    heading: 'Draw Streaks',
    label: 'Draw Streak',
    linkAnalysis: true
  }
};

function escapeHtml(str) {
  if (!str) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function perfectRecordLabel(row) {
  const teams = Array.isArray(row && row.perfectTeams)
    ? row.perfectTeams.map(function (team) { return team && team.team ? team.team : ''; }).filter(Boolean)
    : [];
  if (teams.length) return teams.join(' & ');
  if (row && row.perfectTeam) return String(row.perfectTeam);
  return String((row && row.tip) || '').replace(/^Perfect Record:\s*/i, '');
}

const EXTRA_TABS = [];

// In-Play is a standalone page (public/predictions/in-play.html), not a
// generated category, so it cannot live in CATEGORIES. It joins the market tabs
// right after Cards, matching the hand-written menus on index/best-picks/
// author-picks/vip. Never marked active: no generated category IS in-play.
const INPLAY_TAB = { id: 'in-play', href: '/predictions/in-play', label: 'In-Play' };
const HIGHEST_SCORING_HALF_TAB = {
  id: 'highest-scoring-half',
  href: '/predictions/highest-scoring-half',
  label: 'Highest Scoring Half'
};

function sanitizePredictionPages(rootDir) {
  const ctaPattern = /^[ \t]*<div class="wft-bet-on"[^>]*>[\s\S]*?<\/div>[ \t]*\r?\n/gm;
  const widgetPattern = /<script src="\/1xbet-odds-widget\.js" defer><\/script>\s*/g;
  const notePattern = /<p class="picks-note">\s*<strong>Daily picks aren(?:'|’|&#39;|&rsquo;)t final results\.<\/strong>\s*Football is unpredictable (?:—|&mdash;) no tip wins every time\. (?:Pick|Select) only a few (?:picks )?you(?:'|’|&#39;|&rsquo;)re genuinely confident in, and never stake more than you can afford to lose\.\s*<\/p>\s*/g;
  let sanitized = 0;

  function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.html')) continue;
      const before = fs.readFileSync(fullPath, 'utf8');
      const after = before
        .replace(ctaPattern, '')
        .replace(widgetPattern, '')
        .replace(notePattern, '');
      if (after !== before) {
        fs.writeFileSync(fullPath, after);
        sanitized++;
      }
    }
  }

  if (fs.existsSync(rootDir)) visit(rootDir);
  return sanitized;
}

function generateCategoryPage(slug, catConfig, ctx) {
  const allSlugs = Object.keys(CATEGORIES).filter(s => s !== 'under-2-5');
  const baseTabs = allSlugs.map(s => {
    const c = CATEGORIES[s];
    const active = s === slug ? ' active' : '';
    return `<a href="/predictions/${s}" id="tab-${s}" class="tab-btn${active}">${escapeHtml(c.label)}</a>`;
  });
  baseTabs.splice(allSlugs.indexOf('cards') + 1, 0,
    `<a href="${INPLAY_TAB.href}" id="tab-${INPLAY_TAB.id}" class="tab-btn">${escapeHtml(INPLAY_TAB.label)}</a>`);
  baseTabs.splice(allSlugs.indexOf('cards') + 1, 0,
    `<a href="${HIGHEST_SCORING_HALF_TAB.href}" id="tab-${HIGHEST_SCORING_HALF_TAB.id}" class="tab-btn">${escapeHtml(HIGHEST_SCORING_HALF_TAB.label)}</a>`);
  const extraTabsHtml = EXTRA_TABS.map(t =>
    `<a href="${t.href}" id="tab-${t.id}" class="tab-btn">${escapeHtml(t.label)}</a>`
  );
  const insertIdx = allSlugs.indexOf('over-2-5') + 1;
  baseTabs.splice(insertIdx, 0, ...extraTabsHtml);
  const categoryTabs = baseTabs.join('\n            ');

  const isStreak = slug === 'winning-streak' || slug === 'losing-streak' || slug === 'draws-streak';
  const isUnbeaten = slug === 'unbeaten';

  const leagueLabelBySlug = ctx && ctx.leagueLabelBySlug;
  const leagueLinks = (ctx && ctx.leagueSlugs && ctx.leagueSlugs.length)
    ? ctx.leagueSlugs.map(ls => `<a href="/predictions/league/${ls}/" class="chip-link">${escapeHtml(readableLeagueLabel(ls, leagueLabelBySlug))}</a>`).join('\n          ')
    : '';
  const leagueLinksHtml = chipsSection({
    heading: 'Browse Leagues',
    intro: 'Jump straight to today\'s predictions for any league, or scroll through every market on this page.',
    chips: leagueLinks
  });

  const dateLinks = (ctx && ctx.dateSlugs && ctx.dateSlugs.length)
    ? formatDateChips(ctx.dateSlugs, 14).join('\n          ')
    : '';
  const dateLinksHtml = chipsSection({
    heading: 'Track Record Archive',
    intro: 'Browse verified prediction outcomes and hit rates from previous matchdays.',
    chips: dateLinks
  });

  return `<!DOCTYPE html>
<html lang="en">
<head>
${renderHead({ title: `${escapeHtml(catConfig.title)} | WinFulltime`, description: catConfig.description, keywords: catConfig.keywords, canonicalUrl: `https://winfulltime.com/predictions/${slug}` })}
<script type="application/ld+json">
${collectionPageSchema({ name: catConfig.title, description: catConfig.description, url: `https://winfulltime.com/predictions/${slug}` })}
</script>
<script type="application/ld+json">
${generateFaqSchema(FAQ_SCHEMA[slug])}
</script>
<script async src="https://news.google.com/swg/js/v1/publisher.js"></script>
<style>
.date-tabs{display:flex;justify-content:center;gap:0;margin-bottom:24px;background:var(--bg-card);border-radius:12px;padding:4px;width:fit-content;max-width:100%;margin-left:auto;margin-right:auto;border:1px solid var(--border);overflow-x:auto;-webkit-overflow-scrolling:touch}
.date-tab{flex:1;padding:10px 20px;border:none;border-radius:8px;background:transparent;color:var(--text-secondary);font-size:14px;font-weight:600;cursor:pointer;transition:all 0.2s;white-space:nowrap;min-width:90px;min-height:44px;text-align:center}
.date-tab:hover{color:var(--text-primary);background:var(--bg-card-hover)}
.date-tab.active{background:var(--accent);color:#fff;box-shadow:0 2px 8px rgba(0,0,0,0.2)}
.seo-content{margin-top:48px;border-top:1px solid var(--border);padding-top:32px}
.seo-content h2{font-size:22px;font-weight:700;margin-bottom:16px;color:var(--text-primary)}
.faq-list{display:flex;flex-direction:column;gap:8px}
.faq-item{background:var(--bg-card);border:1px solid var(--border);border-radius:var(--radius);overflow:hidden;transition:border-color 0.2s}
.faq-item:hover{border-color:var(--border-hover)}
.faq-item[open]{border-color:rgba(255,36,72,0.3)}
.faq-item summary{padding:16px 20px;font-weight:600;font-size:15px;cursor:pointer;list-style:none;display:flex;align-items:center;justify-content:space-between;gap:12px;user-select:none}
.faq-item summary::-webkit-details-marker{display:none}
.faq-item summary::after{content:'+';font-size:20px;font-weight:700;color:var(--accent);transition:transform 0.2s;flex-shrink:0}
.faq-item[open] summary::after{content:'\\2212'}
.faq-item p{padding:0 20px 16px;font-size:14px;line-height:1.7;color:var(--text-secondary);margin:0}
@media(max-width:640px){.seo-content h2{font-size:18px}.faq-item summary{padding:14px 16px;font-size:14px}.faq-item p{padding:0 16px 14px;font-size:13px}.date-tab{padding:8px 14px;font-size:13px;min-width:80px}.match-reason{font-size:12px;max-width:100%;word-break:break-word;margin-top:6px}}
.match-reason{font-size:13px;color:#fff;margin-top:8px;line-height:1.5;text-align:center;max-width:100%;opacity:0.85}
.telegram-cta{max-width:830px;margin:28px auto 0;padding:20px;border:1px solid rgba(30,150,200,0.25);border-radius:16px;background:linear-gradient(155deg,rgba(30,150,200,0.10),rgba(30,150,200,0.02));text-align:center}
.telegram-cta .label{display:inline-block;font-size:11px;font-weight:800;letter-spacing:.08em;color:#56e69c;text-transform:uppercase;margin-bottom:6px}
.telegram-cta h3{margin:0 0 8px;font-size:20px;color:var(--text-primary)}
.telegram-cta p{margin:0 0 16px;font-size:14px;line-height:1.6;color:var(--text-secondary)}
.telegram-link{display:inline-flex;align-items:center;gap:8px;background:linear-gradient(135deg,#1e96c8,#1a7da8);color:#fff;padding:11px 22px;border-radius:10px;text-decoration:none;font-weight:600;font-size:15px;transition:transform 0.2s,box-shadow 0.3s}
.telegram-link:hover{transform:translateY(-1px);box-shadow:0 4px 16px rgba(30,150,200,0.3)}
.prediction-tools{position:relative;display:flex;flex-wrap:wrap;justify-content:center;clear:both;width:100%;max-width:900px;box-sizing:border-box;margin:24px auto 8px;padding:20px 12px;gap:12px;z-index:0}
.prediction-tools .streak-btn{box-sizing:border-box;min-width:min(180px,100%);}
.prediction-tools .tool-converter{background:linear-gradient(135deg,#059669,#10b981);color:#fff}
.prediction-tools .tool-merger{background:linear-gradient(135deg,#2563eb,#3b82f6);color:#fff}
.prediction-tools .tool-splitter{background:linear-gradient(135deg,#7c3aed,#a855f7);color:#fff}
.prediction-tools .tool-inplay{background:linear-gradient(135deg,#dc2626,#ef4444);color:#fff}
.prediction-tools .tool-ticket{background:linear-gradient(135deg,#0891b2,#22d3ee);color:#fff}
.prediction-tools .tool-betpawa{background:linear-gradient(135deg,#b45309,#fbbf24);color:#111827}
.prediction-tools .tool-analyzer{background:linear-gradient(135deg,#d97706,#f59e0b);color:#fff}
.match-card.vip-locked{position:relative;overflow:hidden}
.match-card.vip-locked>*:not(.vip-card-lock){filter:blur(5px);opacity:.58;pointer-events:none;user-select:none}
.vip-card-lock{position:absolute;inset:0;z-index:4;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;border:1px solid rgba(255,36,72,.42);border-radius:inherit;background:rgba(9,14,25,.72);color:#fff;text-align:center;text-decoration:none;font-size:13px;font-weight:700}
.vip-card-lock strong{color:#ff647d;font-size:12px;letter-spacing:.08em}
.vip-card-lock span{font-size:12px;font-weight:600}
.locked-note{max-width:830px;margin:0 auto 24px;padding:14px 18px;border:1px solid rgba(255,36,72,.3);border-radius:12px;background:rgba(255,36,72,.06);color:var(--text-secondary);font-size:14px;line-height:1.6;text-align:center}
.locked-note a{color:#ff647d;font-weight:700;text-decoration:none}
.locked-note a:hover{text-decoration:underline}
.match-card.locked-card{border:1px dashed rgba(255,255,255,.14);background:rgba(255,255,255,.02)}
.locked-card .locked-bar{display:block;height:12px;border-radius:6px;background:rgba(255,255,255,.09)}
.locked-card .match-header,.locked-card .match-teams{pointer-events:none}
.locked-cta{display:flex;flex-direction:column;align-items:center;gap:7px;padding:12px 0 4px;color:#fff}
.lock-emoji{font-size:19px;line-height:1}
.locked-title{font-size:11px;font-weight:800;letter-spacing:.09em;color:#ff647d;text-transform:uppercase}
.locked-sub{font-size:12px;color:var(--text-secondary)}
.locked-btn{background:linear-gradient(135deg,#ff2448,#ff647d);color:#fff;padding:9px 26px;border-radius:9px;text-decoration:none;font-weight:700;font-size:13px;margin-top:3px;display:inline-block}
.locked-btn:hover{opacity:.92}
.picks-note{max-width:830px;margin:0 auto 24px;padding:12px 16px;border:1px solid rgba(250,204,21,.4);border-radius:12px;background:rgba(250,204,21,.08);color:var(--text-muted,#94a3b8);font-size:14px;font-weight:600;line-height:1.6;text-align:center}
.picks-note strong{color:var(--text-muted,#94a3b8);font-weight:700}
@media(max-width:640px){.telegram-cta h3{font-size:17px}.telegram-cta p{font-size:13px}.telegram-link{width:100%;justify-content:center}}
${CHIPS_CSS}
</style>
</head>
<body>
<div>
<header>
<div class="header-content">
<div class="logo"><a href="/" class="logo"><img src="/winfulltimelogo.png" alt="WinFulltime" class="logo-icon" width="28" height="28">Win<span>Fulltime</span></a></div>
<button class="hamburger" id="hamburger" aria-label="Menu"><span></span><span></span><span></span></button>
<nav id="nav">
<a href="/">Home</a>
<a href="/ticket-builder.html">Sporty Code Generator</a>
<a href="/blog/">Blog</a>
<a href="/contact.html">Contact</a>
</nav>
</div>
</header>
<main class="container">
<div class="hero">
<h1 id="pageHeading">${escapeHtml(catConfig.heading)}<br>${isStreak ? 'Teams &amp; Their Next Fixtures' : 'Predictions For Today'}</h1>
<p class="hero-date" id="currentDate">${isStreak ? 'Updated Daily' : ''}</p>
</div>

${isStreak ? '' : `<div class="date-tabs" id="dateTabs">
  <button class="date-tab" data-date="yesterday" onclick="switchDate('yesterday')">Yesterday</button>
  <button class="date-tab active" data-date="today" onclick="switchDate('today')">Today</button>
  <button class="date-tab" data-date="tomorrow" onclick="switchDate('tomorrow')">Tomorrow</button>
</div>`}

<div class="tabs-container" id="categoryLinks">
  ${categoryTabs}
</div>

<div class="stats-bar">
<div class="stat-item">
<div class="stat-value" id="totalMatches">0</div>
<div class="stat-label">Matches</div>
</div>
</div>

<div id="content">
<div class="loading">
<div class="progress-bar-container">
<div class="progress-bar"></div>
</div>
<span class="loading-text">Loading predictions...</span>
</div>
${generateNoscriptFallback(slug, catConfig)}
</div>

<nav class="streak-buttons prediction-tools" aria-label="More football tools">
  <a class="streak-btn tool-converter" href="/converter.html"><span class="streak-icon" aria-hidden="true"></span><span class="streak-text">AI Code Converter</span></a>
  <a class="streak-btn tool-merger" href="/code-merger.html"><span class="streak-icon" aria-hidden="true"></span><span class="streak-text">AI Code Merger</span></a>
  <a class="streak-btn tool-splitter" href="/code-splitter.html"><span class="streak-icon" aria-hidden="true"></span><span class="streak-text">AI Code Splitter</span></a>
  <a class="streak-btn tool-inplay" href="/predictions/in-play"><span class="streak-icon" aria-hidden="true"></span><span class="streak-text">In-Play</span></a>
  <a class="streak-btn tool-ticket" href="/ticket-builder.html"><span class="streak-icon" aria-hidden="true"></span><span class="streak-text">Sporty Code Generator</span></a>
  <a class="streak-btn tool-analyzer" href="/code-analyzer.html"><span class="streak-icon" aria-hidden="true"></span><span class="streak-text">AI Code Analyzer</span></a>
</nav>

<div class="featured-cta">
<div class="label">Featured Tool</div>
<h3>Build Winning Accumulator Tickets</h3>
<p>Generate optimized accumulator combinations from today's data-driven predictions. Set your target odds and get instant ticket suggestions.</p>
<a href="/ticket-builder.html">Free Sporty Code Generator &rarr;</a>
</div>

<div class="telegram-cta">
<div class="telegram-cta-inner">
<div class="telegram-cta-text">
<div class="label">Join Our Community</div>
<h3>Get Daily Tips on Telegram</h3>
<p>Free daily tips, in-play alerts and updates delivered straight to the WinFulltime Telegram community.</p>
</div>
<a class="telegram-link" href="https://t.me/winfulltime" target="_blank" rel="noopener">&#9992; Telegram Channel</a>
</div>
</div>

${leagueLinksHtml}

${dateLinksHtml}

${generateFaqHtml(slug)}

</main>
</div>
<footer>
<div class="footer-content">
<div class="footer-links">
<a href="/">Home</a>
<a href="/ticket-builder.html">Sporty Code Generator</a>
<a href="/blog/">Blog</a>
<a href="/advertise.html">Advertise</a>
<a href="/contact.html">Contact</a>
<a href="/terms.html">Terms</a>
<a href="/privacy.html">Privacy</a>
<a href="/sitemap.xml">Sitemap</a>
</div>
<p class="footer-copyright">&copy; 2026 WinFulltime. All rights reserved.</p>
</div>
<div style="text-align:center;padding:12px 0;"><button id="themeToggle" class="theme-toggle" aria-label="Toggle theme" title="Toggle theme">Light</button></div>
<div style="text-align:center;padding:0 0 8px;"><div google-add-preferred-source-btn data-theme="dark"></div></div>
</footer>
<script src="/chat-widget.js?v=active-20261214"></script>
<script src="/sponsor-banner.js?v=8"></script>
${slug === 'under-2-5' ? '<script src="/config.js"></script>' : ''}
<script>
(function(){const s=localStorage.getItem("wf-theme");const t=s||"dark";document.documentElement.setAttribute("data-theme",t==="dark"?"":"light");const b=document.getElementById("themeToggle");if(b)b.textContent=t==="dark"?"Light":"Dark";})();
document.addEventListener("DOMContentLoaded",function(){const b=document.getElementById("themeToggle");if(!b)return;b.addEventListener("click",function(){const h=document.documentElement;const l=h.getAttribute("data-theme")==="light";if(l){h.removeAttribute("data-theme");b.textContent="Light";localStorage.setItem("wf-theme","dark")}else{h.setAttribute("data-theme","light");b.textContent="Dark";localStorage.setItem("wf-theme","light")}});});
</script>
<script>
document.getElementById('hamburger')?.addEventListener('click', function() { this.classList.toggle('active'); document.getElementById('nav')?.classList.toggle('open'); });
</script>
<script src="/responsible-gambling.js"></script>
<script src="/analysis-maps.js"></script>
<script>
(function() {
  var CATEGORY_SLUG = '${slug}';
  var CATEGORY_LABEL = '${escapeHtml(catConfig.heading)}';
  var DATA_KEY = ${catConfig.dataKey ? "'" + catConfig.dataKey + "'" : 'null'};
  var IS_STREAK = ${isStreak ? 'true' : 'false'};
  var IS_UNBEATEN = ${isUnbeaten ? 'true' : 'false'};
  var IS_GATED = false;
  var LINK_ANALYSIS = ${catConfig.linkAnalysis ? 'true' : 'false'};
  var CATEGORY_HEADING = '${escapeHtml(catConfig.heading)}';
  var allData = null;
  var h2hData = null;
  var analysisLinks = {};
  var currentDate = 'today';

  function getServerDate() {
    var now = new Date();
    var parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Lagos',
      year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(now);
    return new Date(
      parseInt(parts.find(function(p){return p.type==='year'}).value),
      parseInt(parts.find(function(p){return p.type==='month'}).value) - 1,
      parseInt(parts.find(function(p){return p.type==='day'}).value)
    );
  }

  function dateToString(d) {
    return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
  }

  function formatDateLong(dateStr) {
    return new Date(dateStr + 'T12:00:00').toLocaleDateString('en-US', {
      weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
    });
  }

  function formatDateShort(dateStr) {
    return new Date(dateStr + 'T12:00:00').toLocaleDateString('en-US', {
      weekday: 'short', month: 'short', day: 'numeric'
    });
  }

  function escAttr(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function getSelectedDateStr() {
    var today = getServerDate();
    if (currentDate === 'yesterday') {
      var d = new Date(today); d.setDate(d.getDate() - 1);
      return dateToString(d);
    } else if (currentDate === 'tomorrow') {
      var d = new Date(today); d.setDate(d.getDate() + 1);
      return dateToString(d);
    }
    return dateToString(today);
  }

  function updateDateDisplay() {
    var dateStr = getSelectedDateStr();
    var dateDisplay = document.getElementById('currentDate');
    if (dateDisplay) dateDisplay.textContent = formatDateLong(dateStr);

    var dayLabel = currentDate === 'today' ? 'Today' : currentDate === 'yesterday' ? 'Yesterday' : 'Tomorrow';
    var subtitle = IS_STREAK ? 'Teams &amp; Their Next Fixtures' : ('Predictions For ' + dayLabel);
    document.getElementById('pageHeading').innerHTML = CATEGORY_HEADING + '<br>' + subtitle;

    var tabs = document.querySelectorAll('.date-tab');
    tabs.forEach(function(tab) {
      tab.classList.toggle('active', tab.getAttribute('data-date') === currentDate);
    });

    var newUrl = '/predictions/' + CATEGORY_SLUG;
    if (currentDate !== 'today') newUrl += '?date=' + currentDate;
    history.replaceState(null, '', newUrl);

    var canonical = document.querySelector('link[rel="canonical"]');
    if (canonical) canonical.href = 'https://winfulltime.com' + newUrl;
    var ogUrl = document.querySelector('meta[property="og:url"]');
    if (ogUrl) ogUrl.content = 'https://winfulltime.com' + newUrl;
  }

  // Returns null when every pick should render (Pro member or a free market),
  // otherwise the number of teaser picks a free user may see.
  function freeVisibleCount() {
    if (!IS_GATED) return null;
    var user = (window.WFT && typeof window.WFT.getUser === "function") ? window.WFT.getUser() : null;
    if (user && user.isPro) return null;
    return (allData && allData.freeVisible) ? Number(allData.freeVisible) : 3;
  }

  function perfectRecordLabel(match) {
    var names = (match && Array.isArray(match.perfectTeams) ? match.perfectTeams : []).map(function (team) {
      return team && team.team ? team.team : '';
    }).filter(Boolean);
    if (!names.length && match && match.perfectTeam) names.push(match.perfectTeam);
    if (names.length) return names.join(' & ');
    return String((match && match.tip) || '').replace('Perfect Record: ', '').trim();
  }

  function perfectRecordForm(match) {
    var forms = (match && Array.isArray(match.perfectTeams) ? match.perfectTeams : []).map(function (team) {
      return team && team.form ? team.form : '';
    }).filter(Boolean);
    if (!forms.length && match && match.perfectForm) forms.push(match.perfectForm);
    return forms.join(' / ') || 'WWWWW';
  }

  function lockedCardHtml(i) {
    return '<div class="match-card locked-card fade-in" style="animation-delay:' + (i * 50) + 'ms" aria-label="Locked prediction, upgrade to view">' +
      '<div class="match-header"><span class="locked-bar" style="width:38%"></span><span class="locked-bar" style="width:16%"></span></div>' +
      '<div class="match-teams" style="justify-content:center;"><span class="locked-bar" style="width:32%"></span><span class="vs-score">vs</span><span class="locked-bar" style="width:32%"></span></div>' +
      '<div class="match-footer locked-cta">' +
      '<span class="lock-emoji">&#128274;</span>' +
      '<span class="locked-title">VIP ONLY</span>' +
      '<span class="locked-sub">Upgrade to view this pick</span>' +
      '<a class="locked-btn" href="/pricing.html">Upgrade</a>' +
      '</div></div>';
  }

  function peerDateCount() {
    if (!DATA_KEY || !allData || !allData.marketCounts) return null;
    var counts = allData.marketCounts[DATA_KEY];
    if (!counts) return null;
    return counts[getSelectedDateStr()] || 0;
  }

  function renderUnbeaten(matches) {
    var content = document.getElementById('content');
    if (matches.length === 0) {
      content.innerHTML = '<div class="no-matches"><p>No unbeaten streak data for this date.</p></div>';
      document.getElementById('totalMatches').textContent = '0';
      return;
    }
    var visibleCount = freeVisibleCount();
    var limitFree = visibleCount != null;
    var shown = limitFree ? Math.min(visibleCount, matches.length) : matches.length;
    document.getElementById('totalMatches').textContent = matches.length;
    var html = matches.map(function(match, i) {
      if (limitFree && i >= shown) return lockedCardHtml(matches.length + i);
      var streaksHtml = (match.streaks || []).map(function(s) {
        var loc = s.location ? ' ' + s.location : '';
        return '<div class="streak-row"><span class="streak-team">' + s.team + '</span><span class="streak-badge">' + s.count + ' unbeaten' + loc + '</span></div>';
      }).join('');
      return '<div class="match-card fade-in" style="animation-delay:' + (i * 50) + 'ms">' +
        '<div class="vip-locked-content"><div class="match-header"><span>' + (match.league || '') + '</span><span>' + (match.time || '') + '</span></div>' +
        '<div class="match-teams" style="justify-content:center;"><span class="team team-home" style="text-align:center;width:100%;">' + (match.match || '') + '</span></div>' +
        '<div class="match-footer" style="flex-direction:column;gap:6px;">' + streaksHtml + '</div></div></div>';
    }).join('');
    var note = (limitFree && matches.length > shown)
      ? '<div class="locked-note">See all ' + matches.length + ' unbeaten runs for this date with <a href="/pricing.html">Pro</a> &mdash; here\u2019s a preview of the top ' + shown + '.</div>'
      : '';
    content.innerHTML = note + '<div class="matches-grid">' + wftSponsor.insertSponsor(html) + '</div>';
  }

  function renderMatches(matches) {
    var content = document.getElementById('content');
    var selectedDateStr = getSelectedDateStr();
    var filtered;

    if (IS_STREAK) {
      filtered = matches.slice();
    } else {
      filtered = matches.filter(function(m) { return m.date === selectedDateStr; });
    }

    if (filtered.length === 0) {
      var dayLabel = currentDate === 'today' ? 'today' : currentDate;
      content.innerHTML = '<div class="no-matches"><p>No predictions for ' + dayLabel + ' in this market.</p><p style="margin-top:12px;font-size:14px;color:var(--text-muted);">Predictions update daily. Check back soon or explore other markets below.</p></div>';
      document.getElementById('totalMatches').textContent = '0';
      return;
    }

    var visibleCount = freeVisibleCount();
    var limitFree = visibleCount != null;
    var shownCount = limitFree ? Math.min(visibleCount, filtered.length) : filtered.length;

    // Reveal the true per-date totals from the public counts map so locked
    // placeholder cards (and the stat bar) never leak the underlying picks.
    var fullCount = filtered.length;
    if (IS_GATED) {
      var dateCount = peerDateCount();
      if (dateCount > 0) fullCount = dateCount;
    }
    document.getElementById('totalMatches').textContent = fullCount;
    var lockedCount = limitFree ? Math.max(0, fullCount - shownCount) : 0;

    var html = filtered.slice(0, shownCount).map(function(match, i) {
      var matchStr = (IS_STREAK ? (match.nextMatch || match.match) : (match.match || match.nextMatch)) || '';
      var teams = matchStr.indexOf(' - ') !== -1 ? matchStr.split(' - ') : matchStr.split(' vs ');
      var home = (teams[0] || '').trim();
      var away = (teams[1] || '').trim();
      var hasScore = (match.score && match.score.home != null && match.score.away != null) ||
                     (match.result && match.result.home != null && match.result.away != null);
      var displayScore = match.result || match.score;

      var streakLabel = match.tip;
      if (IS_STREAK) {
        if (CATEGORY_SLUG === 'draws-streak') streakLabel = 'Draws Streak: ' + (match.streak || '');
      }

      var cardContent;
      if (IS_STREAK) {
        var streakTeam = (match.match || '').trim();
        var homeLower = home.toLowerCase();
        var awayLower = away.toLowerCase();
        var teamLower = streakTeam.toLowerCase();
        var isStreakHome;
        if (homeLower === teamLower || awayLower === teamLower) {
          isStreakHome = homeLower === teamLower;
        } else {
          var firstWord = teamLower.split(' ')[0];
          isStreakHome = homeLower.indexOf(firstWord) !== -1 && awayLower.indexOf(firstWord) === -1;
        }
        var streakCount = match.streak || '';
        var streakWord = CATEGORY_SLUG === 'winning-streak' ? 'Wins' : CATEGORY_SLUG === 'losing-streak' ? 'Losses' : 'Draws';
        var streakTag = '<span style="display:block;font-size:10px;color:#facc15;letter-spacing:0.4px;text-transform:uppercase;margin-top:4px;">' + streakCount + ' ' + streakWord + '</span>';
        cardContent = '<div class="match-teams">' +
          '<span class="team team-home">' + home + (isStreakHome ? streakTag : '') + '</span>' +
          '<span class="vs-score">vs</span>' +
          '<span class="team team-away">' + away + (!isStreakHome ? streakTag : '') + '</span>' +
          '</div>' +
          '<div class="match-footer"><div style="text-align:center;display:flex;flex-direction:column;align-items:center;">' +
          '<span class="tip-badge">' + streakLabel + '</span>' +
          '<div class="probability">' + match.probability + '%</div></div></div>';
      } else {
        var tipLabel = CATEGORY_SLUG === 'perfect-record' ? perfectRecordLabel(match) : match.tip;
        if (CATEGORY_SLUG === 'corners-1x2' && match.pickTeam) tipLabel = match.tip + ' - ' + match.pickTeam;
        var probabilityHtml = CATEGORY_SLUG === 'perfect-record'
          ? '<div class="probability">' + perfectRecordForm(match) + '</div>'
          : '<div class="probability">' + match.probability + '%</div>';
        var reasonHtml = match.description ? '<div class="match-reason">' + match.description + '</div>' : '';
        cardContent = '<div class="match-teams"><span class="team team-home">' + home + '</span>' +
          (hasScore ? '<span class="vs-score score-display">' + displayScore.home + ' - ' + displayScore.away + '</span>' : '<span class="vs-score">vs</span>') +
          '<span class="team team-away">' + away + '</span></div>' +
          '<div class="match-footer"><div style="text-align:center;display:flex;flex-direction:column;align-items:center;">' +
          '<span class="tip-badge">' + tipLabel + '</span>' +
          ((CATEGORY_SLUG === 'btts-no' || CATEGORY_SLUG === 'corners') ? '' : probabilityHtml) +
          reasonHtml + '</div></div>';
      }

      var analysisHref = (LINK_ANALYSIS && home && away)
        ? ((typeof window.findAnalysisLink === 'function')
            ? window.findAnalysisLink(home, away)
            : (analysisLinks[(home + '|' + away).toLowerCase()] || ''))
        : '';

      var matchHead = '<div class="match-header"><span>' + (match.league || '') + '</span><span>' + (match.time || '') + '</span></div>';

      var cardHtml = '<div class="match-card fade-in" style="animation-delay:' + (i * 50) + 'ms"' +
        (home ? ' data-home="' + escAttr(home) + '"' : '') +
        (away ? ' data-away="' + escAttr(away) + '"' : '') +
        (!IS_STREAK && match.tip ? ' data-tip="' + escAttr(match.tip) + '"' : '') +
        '>' +
        (analysisHref
          ? '<a href="' + analysisHref + '" class="match-card-link" style="display:block;text-decoration:none;color:inherit;">' + matchHead + cardContent + '</a>'
          : matchHead + cardContent) +
        (analysisHref && CATEGORY_SLUG !== 'perfect-record' ? '<div style="text-align:center;margin-top:8px;padding:0 4px;"><a href="' + analysisHref + '" class="analysis-btn" style="display:inline-flex;align-items:center;justify-content:center;min-height:44px;max-width:100%;box-sizing:border-box;padding:12px 20px;border-radius:8px;background:var(--accent);color:#fff;font-size:14px;font-weight:700;line-height:1.2;text-align:center;text-decoration:none;">View Analysis &rarr;</a></div>' : '') +
        '</div>';

      return cardHtml;
    }).join('');

    var i = shownCount;
    while (lockedCount > 0) {
      html += lockedCardHtml(i);
      i++;
      lockedCount--;
    }

    var note = (limitFree && filtered.length > shownCount)
      ? '<div class="locked-note">See all ' + fullCount + ' ' + CATEGORY_LABEL.toLowerCase() + ' picks for this date with <a href="/pricing.html">Pro</a> &mdash; here\u2019s a preview of the top ' + shownCount + '.</div>'
      : '';
    content.innerHTML = note + '<div class="matches-grid">' + wftSponsor.insertSponsor(html) + '</div>';
  }

  function renderCurrentView() {
    updateDateDisplay();
    if (IS_UNBEATEN) {
      var dates = h2hData ? (h2hData.dates || {}) : {};
      var dateStr = getSelectedDateStr();
      renderUnbeaten(dates[dateStr] || []);
    } else if (DATA_KEY && allData && allData[DATA_KEY]) {
      renderMatches(allData[DATA_KEY]);
    } else {
      document.getElementById('content').innerHTML = '<div class="no-matches"><p>No data available for this market.</p></div>';
    }
  }

  window.switchDate = function(date) {
    currentDate = date;
    renderCurrentView();
  };

  function initFromUrl() {
    var params = new URLSearchParams(window.location.search);
    var dateParam = params.get('date');
    if (dateParam === 'yesterday' || dateParam === 'tomorrow') {
      currentDate = dateParam;
    }
  }

  var SNAPSHOT_DATE_KEYS = ['matches', 'over15Matches', 'over25Matches', 'under25Matches', 'htftMatches', 'gg2PlusMatches', 'bttsMatches', 'bttsNoMatches', 'cornersMatches', 'corners1x2Matches', 'cardsMatches', 'perfectRecordMatches', 'winstreakMatches', 'losestreakMatches', 'drawstreakMatches'];

  function snapshotFreshness(data, dateStr) {
    if (!data || typeof data !== 'object') return { maxDate: '', todayCount: 0 };
    var dates = Array.isArray(data.dates) ? data.dates.slice() : [];
    if (data.date) dates.push(data.date);
    var todayCount = 0;
    SNAPSHOT_DATE_KEYS.forEach(function (key) {
      var rows = Array.isArray(data[key]) ? data[key] : [];
      for (var i = 0; i < rows.length; i++) {
        var m = rows[i];
        if (!m) continue;
        var d = m.date ? String(m.date).slice(0, 10) : '';
        if (d) dates.push(d);
        if (d === dateStr) todayCount++;
      }
    });
    var maxDate = '';
    dates.forEach(function (d) {
      var s = String(d || '').slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(s) && s > maxDate) maxDate = s;
    });
    return { maxDate: maxDate, todayCount: todayCount };
  }

  function isSnapshotUpgrade(candidate, existing) {
    if (!candidate || !candidate.success || !Array.isArray(candidate.matches) || !candidate.matches.length) return false;
    if (!existing || !existing.success) return true;
    var targetDate = dateToString(getServerDate());
    var next = snapshotFreshness(candidate, targetDate);
    var cur = snapshotFreshness(existing, targetDate);
    if (next.maxDate < cur.maxDate) return false;
    if (next.maxDate === cur.maxDate && next.todayCount < cur.todayCount) return false;
    return true;
  }

  var loadPromise = null;
  async function loadData(options) {
    var opts = options || {};
    var force = !!opts.force;
    if (loadPromise && !force) return loadPromise;

    loadPromise = (async function () {
      var contentEl = document.getElementById('content');
      var hasRenderedData = !!((allData && DATA_KEY && Array.isArray(allData[DATA_KEY]) && allData[DATA_KEY].length) || (IS_UNBEATEN && h2hData));
      try {
      // Kick off every independent load up front. These used to be awaited
      // one after another, so first paint waited on ~1MB of link maps.
      var mapsReady = null;
      if (LINK_ANALYSIS) {
        mapsReady = (typeof window.ensureAnalysisMaps === 'function')
          ? window.ensureAnalysisMaps().catch(function () {})
          : fetch('/data/analysis-links.json')
              .then(function (r) { return r.ok ? r.json() : {}; })
              .catch(function () { return {}; });
      }

      var h2hReady = null;
      if (IS_UNBEATEN) {
        h2hReady = fetch('/data/h2h-unbeaten.json')
          .then(function (r) { return r.ok ? r.json() : null; })
          .catch(function () { return null; });
      }

      // Static data is already capped to the free tier at build time (see
      // scripts/gh-pages-scraper.js), so free and anonymous visitors get the
      // limited markets straight from /data/predictions.json. Render that
      // immediately, then upgrade Pro/VIP users to the full API snapshot in
      // the background. The API can take ~1 min to wake on the free tier, so
      // first paint and the Pro unlock must never block on it.
      var user = (window.WFT && typeof window.WFT.getUser === 'function') ? window.WFT.getUser() : null;
      var fetchStatic = async function () {
        var sres = await fetch('/data/predictions.json?v=' + Date.now(), { cache: 'no-store' });
        if (!sres.ok) throw new Error('HTTP ' + sres.status);
        var nextData = await sres.json();
        if (!nextData || typeof nextData !== 'object') throw new Error('Invalid predictions payload');
        if (isSnapshotUpgrade(nextData, allData)) allData = nextData;
      };
      await fetchStatic();
      if (user && user.isPro && window.WFT && typeof window.WFT.apiFetch === 'function') {
        window.WFT.apiFetch('/api/predictions').then(function (apiOut) {
          if (isSnapshotUpgrade(apiOut, allData)) {
            allData = apiOut;
            renderCurrentView();
          }
        }).catch(function () {});
      }

      if (h2hReady) h2hData = await h2hReady;

      initFromUrl();
      renderCurrentView();
${slug === 'under-2-5' ? '      refreshUnder25FromApi();' : ''}

      // Analysis links are enhancement only. Attach them in place once the
      // maps land instead of re-rendering, so scroll position is untouched.
      if (mapsReady) {
        mapsReady.then(function () {
          analysisLinks = (typeof window.getAnalysisRaw === 'function') ? window.getAnalysisRaw() : {};
          if (CATEGORY_SLUG === 'perfect-record') {
            renderCurrentView();
          } else if (typeof window.wrapMatchCards === 'function') {
            window.wrapMatchCards(document.getElementById('content'));
          } else {
            renderCurrentView();
          }
        }).catch(function () {});
      }
      } catch (e) {
        console.error('Load error:', e);
        if (!hasRenderedData) {
          contentEl.innerHTML = '<div class="no-matches"><p>Predictions currently unavailable. Check back soon.</p></div>';
        }
      } finally {
        loadPromise = null;
      }
    })();

    return loadPromise;
  }

${slug === 'under-2-5' ? `  // Static Pages can briefly serve an older snapshot while the daily scrape
  // and deployment finish. Under 2.5 is public, so refresh it for every visitor.
  function refreshUnder25FromApi() {
    if (DATA_KEY !== 'under25Matches' || !window.WFT_API || !allData) return;
    var selectedDate = getSelectedDateStr();
    var rows = Array.isArray(allData[DATA_KEY]) ? allData[DATA_KEY] : [];
    var hasSelectedDate = rows.some(function (match) { return match && match.date === selectedDate; });
    if (hasSelectedDate && (!allData.date || allData.date >= selectedDate)) return;

    fetch(window.WFT_API + '/api/predictions', { cache: 'no-store' })
      .then(function (response) {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.json();
      }).then(function (apiOut) {
        var apiRows = apiOut && Array.isArray(apiOut[DATA_KEY]) ? apiOut[DATA_KEY] : [];
        if (apiRows.some(function (match) { return match && match.date === selectedDate; })) {
          allData = apiOut;
          renderCurrentView();
        }
      }).catch(function (e) {
        console.warn('[under-2-5] Live predictions refresh failed:', e.message);
      });
  }` : ''}

  loadData();
  var lastProUpgradeRefreshAt = 0;
  document.addEventListener('wft-pro-status', function () {
    var user = (window.WFT && typeof window.WFT.getUser === 'function') ? window.WFT.getUser() : null;
    // Unlock (or relock) immediately with the data we already have. The
    // unbeaten view renders from the full static h2h snapshot, so Pro access
    // must not wait on the API, which can take ~1 min to wake on the free tier.
    if ((allData && DATA_KEY && allData[DATA_KEY]) || (IS_UNBEATEN && h2hData)) {
      renderCurrentView();
    }
    if (user && user.isPro && window.WFT && typeof window.WFT.apiFetch === 'function') {
      var now = Date.now();
      if (now - lastProUpgradeRefreshAt < 3000) return;
      lastProUpgradeRefreshAt = now;
      window.WFT.apiFetch('/api/predictions').then(function (apiOut) {
        if (isSnapshotUpgrade(apiOut, allData)) {
          allData = apiOut;
          renderCurrentView();
        }
      }).catch(function () {});
    }
${slug === 'under-2-5' ? '    refreshUnder25FromApi();' : ''}
  });
})();
</script>
<script src="/pwa.js?v=2"></script>
<script src="/marquee-tabs.js?v=1" defer></script>
</body>
</html>`;
}

function listDirSlugs(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(entry => {
    try {
      return fs.statSync(path.join(dir, entry)).isDirectory();
    } catch (e) {
      return false;
    }
  }).sort();
}

function generateAllPages(outputDir) {
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  const sanitized = sanitizePredictionPages(outputDir);
  if (sanitized) console.log(`[category-pages] Sanitized ${sanitized} archived prediction pages`);

  const leagueSlugs = listDirSlugs(path.join(outputDir, 'league'));
  const dateSlugs = listDirSlugs(path.join(outputDir, 'date'));
  const ctx = { leagueSlugs, dateSlugs, leagueLabelBySlug: buildLeagueLabelBySlug() };

  for (const [slug, config] of Object.entries(CATEGORIES)) {
    const html = generateCategoryPage(slug, config, ctx);
    fs.writeFileSync(path.join(outputDir, slug + '.html'), html);
    console.log('Generated: predictions/' + slug + '.html');
  }

  console.log('All category pages generated in ' + outputDir);

  try { require('./update-sitemap').main(); } catch (e) { console.error('[category-pages] Sitemap refresh failed:', e.message); }
}

module.exports = { CATEGORIES, generateCategoryPage, generateAllPages, sanitizePredictionPages };

if (require.main === module) {
  const outDir = path.join(__dirname, '..', 'public', 'predictions');
  generateAllPages(outDir);
}
