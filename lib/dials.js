// Dials: how much each signal matters when picking tracks. 0 = ignore it, 50 = normal weight,
// 100 = lean on it hard. Each signal is scored 0..1 per track and the dial sets its exponent,
// so dials scale influence without any one signal being able to zero a track by itself (except at 100).
export const DIALS = [
  {
    id: 'tempo', label: 'Tempo', hint: 'BPM close to the deck (half/double time counts)', def: 60,
    info: "How close each track's BPM is to the deck you're matching, using Serato's BPM. Half or double time counts as a match.\nUp: only tracks you can blend with little pitching.\nDown: tempo barely matters, good for cutting between genres.",
  },
  {
    id: 'hits', label: 'Hits', hint: 'Chart history: Billboard peak and weeks, current iTunes rank', def: 50,
    info: "How big a hit the song was: its Billboard Hot 100 peak and weeks on the chart (any year), plus its current iTunes Top Songs rank.\nUp: songs the crowd knows.\nDown: chart history is ignored.",
  },
  {
    id: 'plays', label: 'Your plays', hint: 'Tracks you actually play: sessions, Serato play count, crates', def: 55,
    info: "How much you play it: how many of your Serato history sessions it appears in, Serato's play count, and how many of your crates it's in.\nUp: your proven staples.\nDown: brings up tracks you rarely play.",
  },
  {
    id: 'lane', label: 'Same lane', hint: "Sharing the deck's genre", def: 60,
    info: "How much the track shares the deck's genre, read from genre tags, comment codes like (HH), folder and crate names.\nUp: stay in the same lane.\nDown: open to switching genres.\nTyping a genre (\"switch to house\") overrides this.",
  },
  {
    id: 'era', label: 'Era', hint: "Release year close to the deck's", def: 55,
    info: "How close the release year is to the deck's. The year comes from tags, other versions of the song, the artist, or Billboard's first chart week.\nUp: keep the same era.\nDown: mix decades freely.\nTyping \"90s\" or \"throwbacks\" overrides this.",
  },
  {
    id: 'transitions', label: 'Your transitions', hint: "Tracks you've played right after this one before", def: 50,
    info: "Tracks you've actually played right after this one in past sets: back to back, 1 to 15 minutes apart, from your Serato history.\nUp: lean on transitions you know work.\nDown: ignore your history.",
  },
];

// Shown next to the "Dials" title.
export const DIALS_INFO = "Each dial sets how much one thing counts when ranking the next track.\n0 = ignore it · 50 = normal · 100 = lean on it hard.\nPresets set all six at once; your settings are remembered.";

const DEFAULTS = Object.fromEntries(DIALS.map((d) => [d.id, d.def]));

export const PRESETS = {
  balanced: { label: 'Balanced', dials: DEFAULTS },
  hits: { label: 'Hits', dials: { tempo: 50, hits: 95, plays: 35, lane: 40, era: 30, transitions: 25 } },
  mine: { label: 'My staples', dials: { tempo: 50, hits: 25, plays: 95, lane: 60, era: 40, transitions: 75 } },
  tight: { label: 'Tight mix', dials: { tempo: 95, hits: 40, plays: 40, lane: 85, era: 50, transitions: 70 } },
  open: { label: 'Switch it up', dials: { tempo: 40, hits: 60, plays: 40, lane: 10, era: 10, transitions: 20 } },
};

export function normalizeDials(d = {}) {
  const out = {};
  for (const { id, def } of DIALS) {
    const v = Number(d?.[id]);
    out[id] = Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : def;
  }
  return out;
}

// 50 -> exponent 0.75 (the weight these signals had before dials existed), 100 -> 1.5, 0 -> off.
const exponent = (v) => (v / 100) * 1.5;

export function combine(factors, dials) {
  let s = 1;
  for (const [id, f] of Object.entries(factors)) s *= Math.pow(Math.max(1e-4, f), exponent(dials[id] ?? 50));
  return s;
}
