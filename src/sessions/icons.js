'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { writeAtomic } = require('./sessions');

// A chat's icon in the combined list: its state, large, with a small mark on the corner for which assistant it is.
// A tree item has one icon, so both are drawn into one 16 px picture, for each theme.
const NEUTRAL = { light: '#616161', dark: '#C5C5C5' };
const CLAUDE_ORANGE = '#D97757';
const ANTIGRAVITY_BLUE = { light: '#1A73E8', dark: '#669DF6' };
const STATES = ['working', 'waiting', 'done', 'seen', 'idle', 'closed'];
// The mark's centre: far enough in that the widest mark (rays or loops plus their stroke) stays inside the 16 px edge.
const [CX, CY] = [12, 12];

function stateGlyph(state, theme) {
  const c = [6.5, 6.5];
  switch (state) {
    case 'working':
      return `<circle cx="${c[0]}" cy="${c[1]}" r="5" fill="none" stroke="#E8912D" stroke-width="1.8" stroke-linecap="round" stroke-dasharray="22 9.4">`
        + `<animateTransform attributeName="transform" type="rotate" from="0 ${c[0]} ${c[1]}" to="360 ${c[0]} ${c[1]}" dur="1s" repeatCount="indefinite"/></circle>`;
    case 'waiting':
      return '<g fill="none" stroke="#E5C000" stroke-width="1.4" stroke-linejoin="round"><path d="M6.5 1.5c-2.1 0-3.5 1.6-3.5 3.8v2.6L1.6 9.9h9.8L10 7.9V5.3c0-2.2-1.4-3.8-3.5-3.8z"/></g>'
        + '<circle cx="6.5" cy="11.6" r="1.1" fill="#E5C000"/>';
    case 'done':
      return '<path d="M1.6 6.8l3.2 3.2 6.6-7" fill="none" stroke="#3FB950" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>';
    case 'seen':
      return `<circle cx="6.5" cy="6.5" r="5.2" fill="none" stroke="${NEUTRAL[theme]}" stroke-width="1.2"/>`
        + `<path d="M4 6.6l1.8 1.8 3.4-3.6" fill="none" stroke="${NEUTRAL[theme]}" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>`;
    case 'idle': return `<circle cx="6.5" cy="6.5" r="4.6" fill="none" stroke="${NEUTRAL[theme]}" stroke-width="1.3"/>`;
    default: return `<circle cx="6.5" cy="6.5" r="2.2" fill="${NEUTRAL[theme]}" opacity="0.6"/>`;
  }
}

function kindMark(kind, theme) {
  if (kind === 'codex') {
    // A six-petal rosette of three loops, after the knot of OpenAI's mark.
    const loops = [0, 60, 120].map((turn) => `<ellipse cx="${CX}" cy="${CY}" rx="3.4" ry="1.55" transform="rotate(${turn} ${CX} ${CY})"/>`);
    return `<g fill="none" stroke="${NEUTRAL[theme]}" stroke-width="1.05">${loops.join('')}</g>`;
  }
  if (kind === 'antigravity') {
    // Antigravity's arch mark, scaled to sit cleanly in the lower-right corner.
    return `<g transform="translate(${(CX - 3.6).toFixed(2)} ${(CY - 3.6).toFixed(2)}) scale(0.064)" fill="${ANTIGRAVITY_BLUE[theme]}">`
      + '<path d="M89.7 93.7C94.4 97.2 101.4 94.9 94.9 88.4C75.7 69.8 79.8 18.4 55.9 18.4C31.9 18.4 36 69.8 16.8 88.4C9.8 95.4 17.4 97.2 22 93.7C40.1 81.4 38.9 59.9 55.9 59.9C72.8 59.9 71.6 81.4 89.7 93.7Z"/></g>';
  }
  const rays = [];
  for (let i = 0; i < 8; i++) {
    const angle = (i * Math.PI) / 4;
    const [x1, y1, x2, y2] = [0.9, 3.3].flatMap((r) => [CX + r * Math.cos(angle), CY + r * Math.sin(angle)]).map((v) => v.toFixed(2));
    rays.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`);
  }
  return `<g stroke="${CLAUDE_ORANGE}" stroke-width="1.3" stroke-linecap="round">${rays.join('')}</g>`;
}

function chatIcon(kind, state, theme) {
  // The state is cut away round the mark, so the two read apart on any background.
  const gap = `<mask id="gap"><rect width="16" height="16" fill="white"/><circle cx="${CX}" cy="${CY}" r="4.6" fill="black"/></mask>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">${gap}`
    + `<g mask="url(#gap)">${stateGlyph(state, theme)}</g><g opacity="${state === 'closed' ? 0.5 : 1}">${kindMark(kind, theme)}</g></svg>`;
}

// Writes every kind, state and theme once; returns the file for each.
function writeIcons(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const files = {};
  for (const kind of ['claude', 'codex', 'antigravity']) {
    for (const state of STATES) {
      files[`${kind}-${state}`] = Object.fromEntries(Object.keys(NEUTRAL).map((theme) => {
        const file = path.join(dir, `${kind}-${state}-${theme}.svg`);
        const content = chatIcon(kind, state, theme);
        try {
          if (fs.readFileSync(file, 'utf8') === content) return [theme, file];
        } catch { /* missing or unreadable */ }
        writeAtomic(file, content);
        return [theme, file];
      }));
    }
  }
  return files;
}

module.exports = { STATES, chatIcon, writeIcons };
