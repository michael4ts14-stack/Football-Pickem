// Pure helpers for the official Separated at Turf Google Form: read its structure from
// FB_PUBLIC_LOAD_DATA_, match each slate game to its question and each team to its exact
// answer text, and build pre-filled links. No network calls here (tests/form).

export const NAME_QUESTION_RE = /\bname\b/i;
export const TIEBREAKER_RE = /pick the score|tie-?breaker/i;

export function norm(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function fbDataFromHtml(html) {
  const m = String(html || "").match(/var\s+FB_PUBLIC_LOAD_DATA_\s*=\s*(\[[\s\S]*?\]);\s*<\/script>/);
  return m ? JSON.parse(m[1]) : null;
}

// FB_PUBLIC_LOAD_DATA_ -> { title, settings, questions: [{ entry, title, description, type, required, choices }] }
// type: 0 short answer, 1 paragraph, 2 multiple choice, 3 dropdown, 4 checkboxes.
export function parseFormData(fb) {
  const info = (fb && fb[1]) || [];
  const questions = [];
  for (const it of info[1] || []) {
    const entries = it[4] || [];
    for (const e of entries) {
      questions.push({
        entry: "entry." + e[0],
        title: String(it[1] || ""),
        description: String(it[2] || ""),
        type: it[3],
        required: !!e[2],
        choices: (e[1] || []).map((o) => String(o[0])),
      });
    }
  }
  return { title: String(info[8] || fb[3] || ""), settings: info[10] || null, questions };
}

// "#22 Arizona 6-1 at #13 Texas Tech 6-1 (-3.5)" -> { first: "Arizona", second: "Texas Tech" }
// Week 13 on: one team per line, records first, sometimes a rivalry name line on top
// ("Egg Bowl\n(5-6) Mississippi State\n(7-4) #23 Ole Miss (-18.5)") -> the last two lines.
export function splitMatchupTitle(title) {
  // Parentheses with a record or spread go; a letters-only qualifier stays ("Miami (Ohio)" is
  // "Miami (OH)", not Miami).
  const cleanLine = (s) => String(s || "")
    .replace(/\([^)]*[\d+\-?][^)]*\)/g, " ")
    .replace(/\(\s*ohio\s*\)/gi, "(OH)")
    .replace(/#\d+/g, " ")
    .replace(/\b\d+-\d+\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const clean = cleanLine(title);
  const m = clean.match(/^(.*?)\s+(?:at|vs\.?|@)\s+(.*)$/i);
  if (m) return { first: m[1].trim(), second: m[2].trim() };
  const lines = String(title || "").split(/\n/).map(cleanLine).filter(Boolean);
  return lines.length >= 2 ? { first: lines[lines.length - 2], second: lines[lines.length - 1] } : null;
}

const BLOCKED_SUFFIXES = /(state|st|tech|am|at|oh|ohio|fl|christian|southern|northern|eastern|western|central|international|atlantic|college|elpaso|sanantonio)$/;

function teamExact(text, name, code) {
  const t = norm(text), n = norm(name), c = norm(code);
  if (!t) return false;
  return t === n || (c && t === c);
}

function teamMatches(text, name, code) {
  const t = norm(text), n = norm(name), c = norm(code);
  if (!t) return false;
  if (t === n || (c && t === c)) return true;
  if (n.startsWith(t)) {
    if (BLOCKED_SUFFIXES.test(n) && !BLOCKED_SUFFIXES.test(t)) return false;
    return true;
  }
  if (t.startsWith(n)) {
    if (BLOCKED_SUFFIXES.test(t) && !BLOCKED_SUFFIXES.test(n)) return false;
    return true;
  }
  return false;
}

// "SoCar" -> "South Carolina": same first letter, every letter in order.
function isAbbreviationOf(text, name) {
  const t = norm(text), n = norm(name);
  if (!t || !n || t[0] !== n[0]) return false;
  if (BLOCKED_SUFFIXES.test(n) && !BLOCKED_SUFFIXES.test(t)) return false;
  let i = 0;
  for (const ch of n) if (ch === t[i]) i++;
  return i === t.length;
}

// Which side of our game a form answer means: "away" | "home" | null (ambiguous).
// Exact names/codes first; an in-order abbreviation only when it fits exactly one team.
function sideForChoice(choice, g) {
  const pick = (a, h) => (a && !h ? "away" : (h && !a ? "home" : null));
  const exact = pick(teamExact(choice, g.away, g.awayCode), teamExact(choice, g.home, g.homeCode));
  if (exact) return exact;
  const strict = pick(teamMatches(choice, g.away, g.awayCode), teamMatches(choice, g.home, g.homeCode));
  if (strict) return strict;
  return pick(isAbbreviationOf(choice, g.away), isAbbreviationOf(choice, g.home));
}

// Map slate games to form questions. Never guesses: anything not matched exactly is reported.
export function matchFormToSlate(form, slateGames) {
  const gameQs = form.questions.filter((q) => (q.type === 2 || q.type === 3) && q.choices.length >= 2);
  const used = new Set();
  const games = {};
  const unmatchedGames = [];
  for (const g of slateGames) {
    // A playoff bracket question (3+ answers): the slate game carries the same answer codes.
    if (Array.isArray(g.choices) && g.choices.length > 2) {
      const want = g.choices.map((c) => c.code).sort().join("|");
      const hits = gameQs.filter((q) => !used.has(q.entry) && q.choices.length > 2 && [...q.choices].sort().join("|") === want);
      if (hits.length !== 1) {
        unmatchedGames.push({ gameId: String(g.id), matchup: `${g.away} vs ${g.home}`, reason: hits.length ? "more than one question fits" : "no question has these answers" });
        continue;
      }
      used.add(hits[0].entry);
      games[String(g.id)] = { entry: hits[0].entry, title: hits[0].title, options: Object.fromEntries(g.choices.map((c) => [c.team, c.code])) };
      continue;
    }
    const hits = gameQs.filter((q) => {
      if (used.has(q.entry) || q.choices.length !== 2) return false;
      const t = splitMatchupTitle(q.title);
      if (!t) return false;
      return (teamMatches(t.first, g.away, g.awayCode) && teamMatches(t.second, g.home, g.homeCode)) ||
        (teamMatches(t.first, g.home, g.homeCode) && teamMatches(t.second, g.away, g.awayCode));
    });
    if (hits.length !== 1) {
      unmatchedGames.push({ gameId: String(g.id), matchup: `${g.away} at ${g.home}`, reason: hits.length ? "more than one question fits" : "no question fits" });
      continue;
    }
    const q = hits[0];
    let s0 = sideForChoice(q.choices[0], g), s1 = sideForChoice(q.choices[1], g);
    // The title already names both teams, so one sure choice settles the other ("JSU" / "Liberty").
    const other = (s) => (s === "away" ? "home" : "away");
    if (s0 && !s1) s1 = other(s0);
    else if (s1 && !s0) s0 = other(s1);
    if (!s0 || !s1 || s0 === s1) {
      unmatchedGames.push({ gameId: String(g.id), matchup: `${g.away} at ${g.home}`, reason: `answer choices "${q.choices.join('" / "')}" don't map to the two teams` });
      continue;
    }
    used.add(q.entry);
    games[String(g.id)] = {
      entry: q.entry,
      title: q.title,
      choices: { [s0]: q.choices[0], [s1]: q.choices[1] },
    };
  }
  const unmatchedQuestions = gameQs.filter((q) => !used.has(q.entry)).map((q) => q.title);
  const name = form.questions.find((q) => q.type === 0 && NAME_QUESTION_RE.test(q.title));
  const tb = form.questions.find((q) => (q.type === 0 || q.type === 1) && (TIEBREAKER_RE.test(q.title) || TIEBREAKER_RE.test(q.description)));
  const tbGame = tb ? tiebreakerGameFor(tb.title, slateGames) : null;
  return {
    games,
    tiebreakerGameId: tbGame ? String(tbGame.id) : null,
    tiebreakerOu: tb ? (parseFloat((tb.title.match(/over\s*\/\s*under:?\s*(\d+(?:\.\d+)?)/i) || [])[1]) || null) : null,
    unmatchedGames,
    unmatchedQuestions,
    nameQuestion: name ? { entry: name.entry, title: name.title, hint: name.description } : null,
    tiebreakerQuestion: tb ? { entry: tb.entry, title: tb.title, hint: tb.description } : null,
  };
}

// "PICK THE SCORE: / SEC Championship / #3 Texas / #1 Georgia (-9.5) / Over/Under: 44.5" -> that slate game.
// "PICK THE SCORE: / CFP National Championship" names no teams: the game whose bowl it names.
function tiebreakerGameFor(title, slateGames) {
  const rest = String(title || "").split(/\n/).filter((l) => !/pick the score|over\s*\/\s*under/i.test(l)).join("\n");
  const t = splitMatchupTitle(rest);
  if (!t) {
    const named = norm(rest);
    const byBowl = named ? slateGames.filter((g) => g.bowl && named.includes(norm(g.bowl))) : [];
    return byBowl.length === 1 ? byBowl[0] : null;
  }
  const hits = slateGames.filter((g) =>
    (teamMatches(t.first, g.away, g.awayCode) && teamMatches(t.second, g.home, g.homeCode)) ||
    (teamMatches(t.first, g.home, g.homeCode) && teamMatches(t.second, g.away, g.awayCode)));
  return hits.length === 1 ? hits[0] : null;
}

// The slate with each team code set to the form's exact answer text, or null when nothing changes.
// Receipts and the picks spreadsheet carry that text ("JSU"), not the team name.
export function slateWithFormCodes(slateGames, formGames) {
  let changed = false;
  const out = slateGames.map((g) => {
    const c = formGames[String(g.id)] && formGames[String(g.id)].choices;
    if (!c || (c.away === g.awayCode && c.home === g.homeCode)) return g;
    changed = true;
    return { ...g, awayCode: c.away, homeCode: c.home };
  });
  return changed ? out : null;
}

// Pre-filled viewform link. picks: { gameId: "away" | "home" }, or the team name for a playoff
// bracket question. Returns { url, missing, unmapped }.
export function buildPrefillUrl(formDoc, { name, picks, tiebreaker }) {
  const params = new URLSearchParams();
  params.set("usp", "pp_url");
  if (formDoc.nameQuestion && name) params.append(formDoc.nameQuestion.entry, name);
  const missing = [], unmapped = [];
  for (const [gid, q] of Object.entries(formDoc.games || {})) {
    const side = picks[gid];
    if (!side) { missing.push(gid); continue; }
    const choice = q.options ? q.options[side] : q.choices[side];
    if (!choice) { unmapped.push(gid); continue; }
    params.append(q.entry, choice);
  }
  if (formDoc.tiebreakerQuestion && tiebreaker) params.append(formDoc.tiebreakerQuestion.entry, tiebreaker);
  return { url: formDoc.viewformUrl.replace(/\?.*$/, "") + "?" + params.toString(), missing, unmapped };
}
