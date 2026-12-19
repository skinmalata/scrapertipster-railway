const FREE_VISIBLE = 3;

const FREE_MARKETS = [
  'matches',
  'over15Matches',
  'over25Matches',
  'under25Matches',
  'bttsMatches',
  'bttsNoMatches',
  'perfectRecordMatches',
  'cornersMatches',
  'corners1x2Matches',
  'cardsMatches'
];

const GATED_KEYS = [
  'teamToScoreMatches',
  'teamToScore2PlusMatches',
  'hshMatches',
  'htftMatches',
  'gg2PlusMatches'
];

const STREAK_GATED_KEYS = ['winstreakMatches', 'losestreakMatches', 'drawstreakMatches'];

function applyLimits(data, isVip) {
  return {
    ...data,
    isVip: !!isVip,
    isFreeLimited: false,
    freeVisible: null,
    limit: null,
    remaining: null,
    marketCounts: null
  };
}

module.exports = { FREE_MARKETS, FREE_VISIBLE, GATED_KEYS, applyLimits };
