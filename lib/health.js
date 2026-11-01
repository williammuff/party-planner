// Library health: for every signal Party Planner relies on, how much of the library has it, where
// the values come from, and which tracks to fix. Issues list the most-played tracks first, since
// fixing those helps most. Everything here is computed from the loaded library, except artwork and
// Serato analysis, which need the file scan (lib/scan.js).
import { GENRES } from './genres.js';

const JUNK_GENRE = /^(other|others|unknown|misc|miscellaneous|null|none|genre|default|n\/a|na|-|\?+|\d+)$/i;
const status = (score) => (score == null ? 'unknown' : score >= 0.9 ? 'good' : score >= 0.7 ? 'ok' : 'needs-work');
const share = (n, d) => (d ? n / d : 0);
const byPopularity = (a, b) => (b.pop?.hit ?? b.popularity ?? 0) - (a.pop?.hit ?? a.popularity ?? 0);

// Tracks that should carry full metadata (DJ tools, acapellas and instrumentals are excluded from picks).
const musical = (t) => !t.acapella && !t.instrumental && !t.djTool;

function issue(id, label, explain, tracks, { fixable = true } = {}) {
  return { id, label, explain, tracks: [...tracks].sort(byPopularity), fixable };
}

function genreSource(t) {
  const srcs = Object.values(t.genreSrc || {}).flat();
  if (!Object.keys(t.genres || {}).length) return 'none';
  if (srcs.includes('tag')) return 'tag';
  if (srcs.includes('artist') && !srcs.some((s) => s !== 'artist')) return 'artist';
  return 'inferred';
}

function primaryGenre(t) {
  return Object.entries(t.genres || {}).filter(([g]) => GENRES[g]?.bpm).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

export function computeHealth(lib, { charts = null, scan = null } = {}) {
  const all = lib.tracks;
  const tracks = all.filter(musical);
  const n = tracks.length;
  const sections = [];

  // BPM
  {
    const missing = tracks.filter((t) => !t.bpm);
    const odd = tracks.filter((t) => t.bpm && (t.bpm < 55 || t.bpm > 200));
    const halfDouble = tracks.filter((t) => {
      const g = primaryGenre(t);
      if (!t.bpm || !g) return false;
      const fits = (b) => GENRES[g].bpm.some(([lo, hi]) => b >= lo && b <= hi);
      return !fits(t.bpm) && (fits(t.bpm * 2) || fits(t.bpm / 2));
    });
    const score = share(n - missing.length - odd.length, n);
    sections.push({
      id: 'bpm', label: 'BPM', score, status: status(score),
      summary: `${Math.round(100 * share(n - missing.length, n))}% of tracks have a BPM`,
      uses: 'The Tempo dial and BPM column in What to play next, the genre-tempo check in the set builder, and ordering within genre runs.',
      breakdown: [{ label: 'Has BPM', count: n - missing.length }, { label: 'Missing', count: missing.length }],
      issues: [
        issue('bpm-missing', 'No BPM', 'Serato has no BPM for these, so they can only match on other signals. Analyze them in Serato.', missing),
        issue('bpm-odd', 'BPM outside 55–200', 'Probably a mis-detected tempo, or a non-music file.', odd),
        issue('bpm-halfdouble', 'BPM looks half or double', "The BPM doesn't fit the genre but double or half of it does (e.g. a house track at 63). Matching already handles half/double time, but fixing it in Serato helps sorting.", halfDouble, { fixable: true }),
      ],
    });
  }

  // Genre
  {
    const counts = { tag: [], inferred: [], artist: [], none: [] };
    for (const t of tracks) counts[genreSource(t)].push(t);
    const junk = tracks.filter((t) => t.genreTag && JUNK_GENRE.test(t.genreTag.trim()));
    const score = share(counts.tag.length + 0.8 * counts.inferred.length + 0.5 * counts.artist.length, n);
    sections.push({
      id: 'genre', label: 'Genre', score, status: status(score),
      summary: `${Math.round(100 * share(counts.tag.length, n))}% have a usable genre tag; ${Math.round(100 * share(counts.none.length, n))}% have no genre at all`,
      uses: 'Pillars in the set builder, and the Same lane dial in What to play next. Without a tag, genre is guessed from comment codes like (HH), folder names, crate names, or the artist\'s other tracks.',
      breakdown: [
        { label: 'Genre tag', count: counts.tag.length },
        { label: 'Guessed from codes/folders/crates', count: counts.inferred.length },
        { label: "Guessed from the artist", count: counts.artist.length },
        { label: 'Unknown', count: counts.none.length },
      ],
      issues: [
        issue('genre-none', 'No genre at all', "Nothing in the tags, folders or crates says what these are, so they're left out of genre pillars.", counts.none),
        issue('genre-junk', 'Junk genre tag', 'Tags like "Other", "Unknown" or a number carry no information.', junk),
        issue('genre-artist', 'Genre guessed only from the artist', "Usually right, but wrong for artists who cross genres (remixes, features).", counts.artist),
        issue('genre-inferred', 'No genre tag (guessed from codes/folders/crates)', 'Party Planner can work with these, but a real genre tag is more reliable.', counts.inferred),
      ],
    });
  }

  // Year
  {
    const src = {};
    for (const t of tracks) (src[t.yearSrc || 'unknown'] ||= []).push(t);
    const weight = { tag: 1, 'other version': 1, Billboard: 1, artist: 0.75, 'genre/crate text': 0.6, 'folder date': 0.5, unknown: 0 };
    const score = share(tracks.reduce((a, t) => a + (weight[t.yearSrc || 'unknown'] ?? 0.5), 0), n);
    const retag = tracks.filter((t) => t.yearSrc === 'Billboard' && t._origYear?.[1] === 'tag' && t._origYear[0] > t.billboard?.year);
    const label = { tag: 'Year tag', 'other version': 'Another version\'s tag', Billboard: 'Billboard debut', artist: "Artist's typical year", 'genre/crate text': 'Decade words in genre/crate', 'folder date': 'Download folder date', unknown: 'Unknown' };
    sections.push({
      id: 'year', label: 'Release year', score, status: status(score),
      summary: `${Math.round(100 * share((src.tag?.length || 0) + (src['other version']?.length || 0) + (src.Billboard?.length || 0), n))}% have a reliable year`,
      uses: 'Era ranges on pillars ("90s hip hop"), the Era dial, and era-aware chart boosts.',
      breakdown: Object.entries(label).map(([k, l]) => ({ label: l, count: src[k]?.length || 0 })).filter((b) => b.count),
      issues: [
        issue('year-none', 'No year anywhere', 'These drop out of any pillar with an era range.', src.unknown || []),
        issue('year-retag', 'Year tag later than the song\'s chart debut', 'Typical of record-pool downloads re-tagged with the download year. Party Planner already uses the Billboard year; fixing the tag helps everywhere else.', retag),
        issue('year-weak', 'Year guessed from a folder date or decade words', 'Low-confidence guesses; a year tag would make era matching reliable.', [...(src['folder date'] || []), ...(src['genre/crate text'] || [])]),
        issue('year-artist', "Year guessed from the artist's other tracks", 'Fine for artists with a short career, off for long ones.', src.artist || []),
      ],
    });
  }

  // Play history
  {
    const h = lib.history || { paths: 0, exact: 0, relinked: 0, lost: 0 };
    const played = tracks.filter((t) => t.plays || t.playCount);
    const junk = all.filter((t) => t.rawPlayCount >= 1000);
    const score = share(h.exact + h.relinked, h.paths);
    sections.push({
      id: 'history', label: 'Play history', score, status: status(score),
      summary: `${Math.round(100 * share(h.exact + h.relinked, h.paths))}% of your history matches files in the library; ${played.length.toLocaleString()} tracks have plays`,
      uses: 'The "Your plays" dial and popularity scores (sessions you played a track in, Serato play count, crates), and "Your transitions" (tracks you played back to back).',
      breakdown: [
        { label: 'History entries matched exactly', count: h.exact },
        { label: 'Matched by filename (files moved)', count: h.relinked },
        { label: "Can't be matched (deleted or renamed)", count: h.lost },
      ],
      issues: [
        issue('history-junk-playcount', 'Junk Serato play count', 'Play counts over 999 (some taggers write a year there). Party Planner ignores them.', junk, { fixable: false }),
        issue('history-never', 'Never played', "No history and no play count. Not a problem, but these rely on charts for popularity.", tracks.filter((t) => !t.plays && !t.playCount), { fixable: false }),
      ],
      notes: h.lost ? [`${h.lost.toLocaleString()} history entries point at files that no longer exist (deleted, or renamed so the filename no longer matches). Their plays can't count toward any track.`] : [],
    });
  }

  // Charts
  {
    const matched = all.filter((t) => t.billboard || t.itunes);
    const ageDays = charts?.billboardLatest ? (Date.now() - Date.parse(charts.billboardLatest)) / 864e5 : null;
    const score = ageDays == null ? 0 : ageDays <= 14 ? 1 : ageDays <= 45 ? 0.75 : 0.5;
    sections.push({
      id: 'charts', label: 'Charts', score, status: status(score),
      summary: `${matched.length.toLocaleString()} of your tracks charted${charts?.billboardLatest ? ` · Billboard data through ${charts.billboardLatest}` : ' · Billboard data not downloaded'}`,
      uses: 'The Hits dial, chart badges, each pillar\'s Charts setting, and correcting years from Billboard debuts.',
      breakdown: [
        { label: 'On Billboard Hot 100', count: all.filter((t) => t.billboard).length },
        { label: 'On recent iTunes Top Songs', count: all.filter((t) => t.itunes).length },
        { label: 'Not on either', count: all.length - matched.length },
      ],
      issues: [],
      notes: [ageDays != null && ageDays > 14 ? 'Billboard data is more than two weeks old: use Update charts in the ⓘ window.' : 'Chart data is up to date. Matching uses artist + title, so clean tags also improve chart matches.'],
    });
  }

  // Energy & key
  {
    const noEnergy = tracks.filter((t) => t.energy == null);
    const noKey = tracks.filter((t) => !t.key);
    const score = 0.6 * share(n - noEnergy.length, n) + 0.4 * share(n - noKey.length, n);
    sections.push({
      id: 'energy', label: 'Energy & key', score, status: status(score),
      summary: `${Math.round(100 * share(n - noEnergy.length, n))}% have Mixed In Key energy · ${Math.round(100 * share(n - noKey.length, n))}% have a key`,
      uses: 'Energy steers "go harder" / "slow it down" and the set builder\'s energy curve. Key is a small tiebreaker.',
      breakdown: [
        { label: 'Has energy (Mixed In Key)', count: n - noEnergy.length },
        { label: 'No energy', count: noEnergy.length },
        { label: 'Has key', count: n - noKey.length },
      ],
      issues: [
        issue('energy-missing', 'No energy rating', 'Run Mixed In Key over these to write "Energy N" into the comments (or wait for the energy feature we\'re planning).', noEnergy),
        issue('key-missing', 'No key', 'Analyze in Serato or Mixed In Key.', noKey),
      ],
    });
  }

  // Artwork & Serato analysis (file scan)
  {
    const res = scan?.results;
    const scanned = res ? tracks.filter((t) => res.has(t.id)) : [];
    const noArt = scanned.filter((t) => !res.get(t.id).art);
    const notAnalyzed = scanned.filter((t) => !res.get(t.id).overview);
    const score = scanned.length ? 0.4 * share(scanned.length - noArt.length, scanned.length) + 0.6 * share(scanned.length - notAnalyzed.length, scanned.length) : null;
    sections.push({
      id: 'files-scan', label: 'Artwork & analysis', score, status: status(score), needsScan: true,
      summary: scanned.length
        ? `${Math.round(100 * share(scanned.length - noArt.length, scanned.length))}% have cover art · ${Math.round(100 * share(scanned.length - notAnalyzed.length, scanned.length))}% analyzed by Serato${scanned.length < n ? ` (${scanned.length.toLocaleString()} of ${n.toLocaleString()} scanned)` : ''}`
        : 'Needs a file scan (reads each file\'s tags; takes a few minutes).',
      uses: 'Cover art in rows and the player. Serato analysis provides the waveform and hot cues in the preview player.',
      breakdown: scanned.length ? [
        { label: 'Cover art in the file', count: scanned.length - noArt.length },
        { label: 'No cover art', count: noArt.length },
        { label: 'Analyzed by Serato (waveform)', count: scanned.length - notAnalyzed.length },
        { label: 'Not analyzed', count: notAnalyzed.length },
      ] : [],
      issues: scanned.length ? [
        issue('scan-not-analyzed', 'Not analyzed by Serato', 'No waveform overview stored in the file. Drag them onto Serato\'s Analyze Files to fix.', notAnalyzed),
        issue('scan-no-art', 'No cover art', 'Party Planner borrows art from another version of the song when it can; otherwise a ♪ shows.', noArt),
      ] : [],
    });
  }

  // Hot cues (file scan)
  {
    const res = scan?.results;
    const scanned = res ? tracks.filter((t) => res.get(t.id)?.cues) : [];
    const cue = (t) => res.get(t.id).cues;
    const none = scanned.filter((t) => !cue(t).count);
    const mikFull = scanned.filter((t) => cue(t).allMik && cue(t).count >= 8);
    const mikPartial = scanned.filter((t) => cue(t).mik && !(cue(t).allMik && cue(t).count >= 8));
    const own = scanned.filter((t) => cue(t).custom && !cue(t).mik);
    const score = scanned.length ? share(scanned.length - none.length - mikFull.length, scanned.length) : null;
    sections.push({
      id: 'cues', label: 'Hot cues', score, status: status(score), needsScan: true,
      summary: scanned.length
        ? `${mikFull.length.toLocaleString()} tracks still have Mixed In Key's 8 automatic cues · ${own.length.toLocaleString()} have only your own cues · ${none.length.toLocaleString()} have none`
        : "Needs a file scan to read each track's hot cues.",
      uses: "The hot cue buttons and markers in the preview player, and Skim (which starts at cue 2). Mixed In Key's cues are named \"Cue 1\"–\"Cue 8\" in a fixed color order, so they can be told apart from cues you set yourself.",
      breakdown: scanned.length ? [
        { label: 'Your own cues only', count: own.length },
        { label: "Mixed In Key's automatic 8", count: mikFull.length },
        { label: 'Mixed In Key + your own', count: mikPartial.length },
        { label: 'No hot cues', count: none.length },
      ] : [],
      issues: scanned.length ? [
        issue('cues-mik', "Still on Mixed In Key's automatic cues", 'All 8 cues are Mixed In Key\'s defaults. Save them as a crate to work through re-cueing in Serato, most-played first.', mikFull),
        issue('cues-mik-partial', 'Mix of Mixed In Key and your own cues', 'Some cues are yours, some are still Mixed In Key\'s.', mikPartial),
        issue('cues-none', 'No hot cues', 'Nothing set yet.', none),
      ] : [],
    });
  }

  // Files
  {
    const corrupt = all.filter((t) => t.corrupt);
    const excluded = all.filter((t) => !musical(t));
    const versions = new Map();
    for (const t of tracks) versions.set(t.songKey, (versions.get(t.songKey) || 0) + 1);
    const manyVersions = tracks.filter((t) => versions.get(t.songKey) >= 4);
    const total = all.length + lib.missing.length;
    const score = share(total - lib.missing.length - corrupt.length, total);
    sections.push({
      id: 'files', label: 'Files', score, status: status(score),
      summary: `${lib.missing.length} missing · ${corrupt.length} flagged corrupt · ${excluded.length.toLocaleString()} DJ tools/acapellas/instrumentals set aside`,
      uses: 'Missing files are skipped entirely. Acapellas, instrumentals and DJ tools are left out of picks unless you ask for them.',
      breakdown: [
        { label: 'Usable tracks', count: tracks.length },
        { label: 'Acapellas', count: all.filter((t) => t.acapella).length },
        { label: 'Instrumentals', count: all.filter((t) => t.instrumental).length },
        { label: 'DJ tools', count: all.filter((t) => t.djTool).length },
        { label: 'Missing (Serato can\'t find the file)', count: lib.missing.length },
        { label: 'Flagged corrupt by Serato', count: corrupt.length },
      ],
      issues: [
        issue('files-corrupt', 'Flagged corrupt by Serato', 'Serato found bad audio data in these. Re-download or replace them.', corrupt),
        issue('files-many-versions', 'Songs with 4+ versions', 'Not a problem (the app picks one version per song), but a place to trim duplicates.', manyVersions, { fixable: false }),
      ],
      missing: lib.missing.slice(0, 200),
    });
  }

  // Overall: weighted toward what drives picks most.
  const weights = { bpm: 0.25, genre: 0.25, year: 0.2, history: 0.1, 'files-scan': 0.1, energy: 0.05, files: 0.05, cues: 0.05 };
  let sum = 0;
  let wsum = 0;
  for (const s of sections) if (weights[s.id] && s.score != null) { sum += weights[s.id] * s.score; wsum += weights[s.id]; }
  const overall = wsum ? sum / wsum : null;
  return { overall, status: status(overall), tracks: n, sections };
}

export function issueTracks(health, issueId) {
  for (const s of health.sections) for (const i of s.issues) if (i.id === issueId) return { section: s, issue: i };
  return null;
}
