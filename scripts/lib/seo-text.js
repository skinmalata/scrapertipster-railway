'use strict';

const { escapeHtml } = require('./layout');

function collapse(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function cleanTail(value) {
  let text = String(value || '').replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 3; i++) {
    const before = text;
    text = text.replace(/[\s,;:|–—-]+$/, '')
      .replace(/\s+(?:and|or|the|a|an|of|to|for|in|on|with|is|as|at|by|from|that|its|was|are|be|their|our|your|this|into|about|more|than|but|if|when|while)$/i, '');
    if (text === before) break;
  }
  return text.replace(/[\s,;:|–—-]+$/, '').trim();
}

function truncateEscaped(value, max) {
  const text = collapse(value);
  if (text.length <= max) return cleanTail(text);
  const words = text.split(' ');
  const out = [];
  let len = 0;
  for (const word of words) {
    const next = len + (out.length ? 1 : 0) + word.length;
    if (next > max) break;
    out.push(word);
    len = next;
  }
  if (!out.length) {
    const cut = text.slice(0, max).replace(/&(?:#\d+|#x[0-9a-f]+|[a-z]+)?[^;\s]*$/i, '');
    return cleanTail(cut);
  }
  return cleanTail(out.join(' '));
}

function lastSentenceEnd(text) {
  let best = -1;
  for (const punct of ['.', '!', '?']) {
    let idx = text.lastIndexOf(punct);
    while (idx >= 0 && idx + 1 < text.length && text[idx + 1] !== ' ') {
      idx = text.lastIndexOf(punct, idx - 1);
    }
    best = Math.max(best, idx);
  }
  return best;
}

function truncateSentenceEscaped(value, max, min) {
  const text = collapse(value);
  if (text.length <= max) {
    const cleaned = cleanTail(text);
    return cleaned.length >= min ? cleaned : text;
  }
  const window = text.slice(0, max);
  const best = lastSentenceEnd(window);
  if (best >= min - 1) {
    const candidate = cleanTail(window.slice(0, best + 1));
    if (candidate.length >= min) return candidate;
  }
  return truncateEscaped(text, max);
}

function sentenceFitPlain(value, max, min) {
  const text = collapse(value);
  if (escapeHtml(text).length <= max) {
    const cleaned = cleanTail(text);
    return escapeHtml(cleaned).length >= min ? cleaned : text;
  }
  const window = text.slice(0, max);
  const best = lastSentenceEnd(window);
  if (best >= min - 1) {
    const candidate = cleanTail(window.slice(0, best + 1));
    if (escapeHtml(candidate).length >= min) return candidate;
  }
  return truncatePlain(value, max);
}

function truncatePlain(value, max) {
  const text = collapse(value);
  if (escapeHtml(text).length <= max) return text;
  const words = text.split(' ');
  const out = [];
  for (const word of words) {
    const candidate = out.concat(word).join(' ');
    if (escapeHtml(candidate).length > max) break;
    out.push(word);
  }
  if (!out.length) {
    let cut = text.slice(0, max);
    while (cut && escapeHtml(cut).length > max) cut = cut.slice(0, -1);
    return cut.trim();
  }
  return out.join(' ');
}

function padShortTitle(value, min, max) {
  if (/winfulltime/i.test(value)) {
    return truncateEscaped(value + ' Football Predictions and Match Analysis', max);
  }
  return truncateEscaped(value + ' | WinFulltime', max);
}

function fitTitle(raw, min = 30, max = 70) {
  let out = truncateEscaped(escapeHtml(collapse(raw)), max);
  if (out.length < min) out = padShortTitle(out, min, max);
  return out;
}

function fitDescription(raw, min = 70, max = 170) {
  let out = truncateSentenceEscaped(escapeHtml(collapse(raw)), max, min);
  if (out.length < min) {
    out = truncateSentenceEscaped(out + ' Find form, fixtures and predictions on WinFulltime.', max, min);
  }
  return out;
}

function fitTitlePlain(raw, min = 30, max = 70) {
  let out = truncatePlain(raw, max);
  if (escapeHtml(out).length < min) {
    const suffix = /winfulltime/i.test(out) ? ' Football Predictions and Match Analysis' : ' | WinFulltime';
    out = truncatePlain(out + suffix, max);
  }
  return out;
}

function fitDescriptionPlain(raw, min = 70, max = 170) {
  let out = sentenceFitPlain(raw, max, min);
  if (escapeHtml(out).length < min) {
    out = sentenceFitPlain(out + ' Find form, fixtures and predictions on WinFulltime.', max, min);
  }
  return out;
}

function fitEscapedTitle(value, min = 30, max = 70) {
  let out = truncateEscaped(value, max);
  if (out.length < min) out = padShortTitle(out, min, max);
  return out;
}

function fitEscapedDescription(value, min = 70, max = 170) {
  let out = truncateSentenceEscaped(value, max, min);
  if (out.length < min) {
    out = truncateSentenceEscaped(out + ' Find form, fixtures and predictions on WinFulltime.', max, min);
  }
  return out;
}

function datedAnalysisTitle(home, away, dateStr) {
  const suffix = `Analysis ${escapeHtml(collapse(dateStr))} | WinFulltime`;
  const budget = 70 - suffix.length - 1;
  let h = escapeHtml(collapse(home));
  let a = escapeHtml(collapse(away));
  const shared = Math.max(10, budget - 4);
  while (h.length + a.length > shared) {
    if (h.length >= a.length && h.length > 8) h = truncateEscaped(h, h.length - 1);
    else if (a.length > 8) a = truncateEscaped(a, a.length - 1);
    else break;
  }
  return fitEscapedTitle(`${h} vs ${a} ${suffix}`, 30, 70);
}

function datedAnalysisDescription(home, away, dateStr) {
  const tail = `Match analysis and football betting preview for ${escapeHtml(collapse(dateStr))} on WinFulltime.`;
  const intro = escapeHtml(collapse(`${home} vs ${away}`));
  const budget = 170 - tail.length - 1;
  const prefix = truncateEscaped(intro, Math.max(20, budget));
  return fitEscapedDescription(`${prefix} ${tail}`, 70, 170);
}

module.exports = {
  collapse,
  truncateEscaped,
  fitTitle,
  fitDescription,
  fitTitlePlain,
  fitDescriptionPlain,
  fitEscapedTitle,
  fitEscapedDescription,
  datedAnalysisTitle,
  datedAnalysisDescription
};
