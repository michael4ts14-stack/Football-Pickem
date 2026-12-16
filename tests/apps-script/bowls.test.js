// Bowl Season 2026 (email of 2026-12-09): 47 questions, the College Football Playoff as a bracket
// with 3-, 6- and 12-answer questions, Miami (Ohio), dates with a year, a team-less tiebreaker.
// node --test "tests/apps-script/*.test.js"
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { loadBot, fakeThread, makeResponse } = require("./harness");

const FB = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "form", "fixtures", "form-bowls.json"), "utf8"));
const FORM_HTML = "<script>var FB_PUBLIC_LOAD_DATA_ = " + JSON.stringify(FB) + ";</script>";
const formFetch = (u) => (u.indexOf("docs.google.com/forms") !== -1 ? makeResponse(200, FORM_HTML) : null);

function cloud(over) {
  return Object.assign({ currentWeek: 14, weekLabel: "Week 14", customGames: [], poolMembers: [], weekArchives: {}, liveScores: {} }, over || {});
}
function scrape() {
  return loadBot({ cloud: cloud(), extraFetch: formFetch }).ctx.scrapeGoogleFormGames("https://docs.google.com/forms/d/e/x/viewform");
}
const byBowl = (games, b) => games.find((g) => g.bowl === b);
const J = (x) => JSON.parse(JSON.stringify(x)); // objects from the bot's VM have another realm's prototypes

test("every Bowl Season question becomes a game, including the multi-answer playoff rounds", () => {
  const games = scrape();
  assert.strictEqual(games.length, 47);
  assert.deepStrictEqual(games.map((g) => g.id), games.map((_, i) => i + 1));
  assert.strictEqual(games.filter((g) => g.choices).length, 7, "4 quarterfinals, 2 semifinals, the title game");
});

test("Miami (Ohio) keeps its qualifier so it never collides with Miami", () => {
  const g = scrape().find((x) => x.awayCode === "Dela");
  assert.strictEqual(g.home, "Miami (OH)");
});

test("kickoffs with a year in the date are read (Jan 1-2 games)", () => {
  const g = byBowl(scrape(), "Citrus Bowl");
  assert.strictEqual(g.kick, "Sat 1/2 11:00 AM ABC");
  assert.strictEqual(byBowl(scrape(), "Boca Raton Bowl").kick, "Fri 12/18 10:00 AM ESPN");
});

test("quarterfinals: the first-round winner against the seeded team, double points", () => {
  const games = scrape();
  const fiesta = byBowl(games, "Fiesta Bowl");
  const fr = games.find((g) => g.awayCode === "TTech" && g.homeCode === "Miami");
  assert.deepStrictEqual(J(fiesta.choices.map((c) => c.team)), ["Texas Tech", "Miami", "Utah"]);
  assert.deepStrictEqual(J(fiesta.slots), [{ feed: fr.id }, { team: "Utah", code: "Utah" }]);
  assert.strictEqual(fiesta.away, "Texas Tech/Miami winner");
  assert.strictEqual(fiesta.home, "Utah");
  assert.strictEqual(fiesta.mult, 2);
  assert.strictEqual(fiesta.awayPts, 2);
  assert.strictEqual(fiesta.bracketOpen, true);
  assert.strictEqual(byBowl(games, "Rose Bowl").choices[2].team, "Wake Forest");
});

test("semifinals and the title game are fed by the earlier rounds; 3x and 4x points", () => {
  const games = scrape();
  const orange = byBowl(games, "Orange Bowl");
  assert.deepStrictEqual(J(orange.slots), [{ feed: byBowl(games, "Rose Bowl").id }, { feed: byBowl(games, "Peach Bowl").id }]);
  assert.strictEqual(orange.mult, 3);
  assert.strictEqual(orange.away, "Rose Bowl winner");
  const title = byBowl(games, "National Championship");
  assert.deepStrictEqual(J(title.slots), [{ feed: orange.id }, { feed: byBowl(games, "Sugar Bowl").id }]);
  assert.strictEqual(title.mult, 4);
  assert.strictEqual(title.choices.length, 12);
});

test("the team-less PICK THE SCORE question makes the title game the tiebreaker", () => {
  const tb = scrape().filter((g) => g.isTiebreaker);
  assert.deepStrictEqual(J(tb.map((g) => g.bowl)), ["National Championship"]);
});

test("a first-round game with a playoff line keeps its normal spread value", () => {
  const g = scrape().find((x) => x.awayCode === "Boise");
  assert.strictEqual(g.bowl, "CFP First Round");
  assert.strictEqual(g.awayPts, 3, "Boise +20.5");
  assert.strictEqual(g.mult, undefined);
});

test("the Bowl Season email rolls the pool to a 'Bowl Season' week on ESPN's postseason board", () => {
  const email = { id: "m-bowls", subject: "College Pick'em '26 - Bowl Season Pick Sheet / Standings", body: "Bowl Season Pick Sheet https://separatedatturf.wordpress.com/college-pickem/" };
  const h = loadBot({ cloud: cloud({ customGames: [{ id: 1, away: "Texas", awayCode: "Texas", home: "Georgia", homeCode: "Georgia" }] }), threads: [fakeThread([email])], isoDay: 3,
    extraFetch: (u) => (/separatedatturf\.wordpress/.test(u) ? makeResponse(200, '<iframe src="https://docs.google.com/forms/d/e/abc/viewform?embedded=true">') : formFetch(u)) });
  h.ctx.runMasterPickemEmailBot(false);
  const w = h.patches().filter((c) => /pickem_v14\/shared_state/.test(c.url)).map((c) => h.patchBody(c)).find((x) => x.currentWeek === 15);
  assert.ok(w, "rolled over to the next week");
  assert.strictEqual(w.weekLabel, "Bowl Season");
  assert.strictEqual(w.seasonType, 3);
  assert.strictEqual(w.customGames.length, 47);
  assert.strictEqual(w.tiebreakerGameId, 47);
});

function board(events) {
  return { events: events.map((e, i) => ({
    id: "ev" + i, date: e.date || "2026-12-19T23:30Z",
    competitions: [{ status: { type: { state: e.state || "post", completed: (e.state || "post") === "post" } }, situation: {},
      competitors: [
        { homeAway: "away", score: String(e.as), team: { id: "a" + i, location: e.away, displayName: e.away, abbreviation: e.away } },
        { homeAway: "home", score: String(e.hs), team: { id: "h" + i, location: e.home, displayName: e.home, abbreviation: e.home } },
      ] }],
  })) };
}

test("ESPN sync reads the postseason board and fills in a quarterfinal once its first-round game is final", () => {
  const games = scrape();
  const urls = [];
  const h = loadBot({ cloud: cloud({ currentWeek: 15, seasonType: 3, customGames: games }),
    extraFetch: (u) => { if (/espn\.com/.test(u)) { urls.push(u); return makeResponse(200, board([{ away: "Texas Tech", home: "Miami", as: 31, hs: 24 }, { away: "TBD", home: "Utah", as: 0, hs: 0, state: "pre" }])); } return null; } });
  const r = h.ctx.syncEspnLiveStateToFirestore(true);
  assert.ok(urls.some((u) => /seasontype=3&week=1\b/.test(u)), urls.join(" "));
  const fiestaId = byBowl(games, "Fiesta Bowl").id;
  assert.ok(!r.gamesMap[String(fiestaId)], "the open quarterfinal is not matched to ESPN's TBD event");
  const saved = h.patches().filter((c) => /pickem_v14\/shared_state/.test(c.url)).map((c) => h.patchBody(c)).find((b) => b.customGames);
  const fiesta = saved.customGames.find((g) => g.id === fiestaId);
  assert.strictEqual(fiesta.away, "Texas Tech");
  assert.strictEqual(fiesta.awayCode, "TTech");
  assert.strictEqual(fiesta.home, "Utah");
  assert.strictEqual(fiesta.bracketOpen, undefined, "both teams known");
  const orange = saved.customGames.find((g) => g.bowl === "Orange Bowl");
  assert.strictEqual(orange.bracketOpen, true, "the semifinal still waits on its quarterfinals");
});

test("settling: a semifinal shows a known side while the other is still open; a tie settles nothing", () => {
  const h = loadBot({ cloud: cloud() });
  const games = [
    { id: 1, away: "A", awayCode: "A", home: "B", homeCode: "B" },
    { id: 2, away: "C", awayCode: "C", home: "D", homeCode: "D" },
    { id: 3, away: "Game 1 winner", home: "Game 2 winner", awayCode: "", homeCode: "", slots: [{ feed: 1 }, { feed: 2 }], bracketOpen: true, choices: [] },
  ];
  const s = h.ctx.settleBracketGames_(games, { 1: { completed: true, awayScore: 10, homeScore: 17 }, 2: { completed: true, awayScore: 7, homeScore: 7 } });
  assert.strictEqual(s[2].away, "B");
  assert.strictEqual(s[2].home, "Game 2 winner");
  assert.strictEqual(s[2].bracketOpen, true);
  assert.strictEqual(h.ctx.settleBracketGames_(s, { 1: { completed: true, awayScore: 10, homeScore: 17 } }), null, "nothing new");
  assert.strictEqual(games[2].away, "Game 1 winner", "input not changed");
});

test("receipts and sheet cells: a playoff pick is any team in that question's answers", () => {
  const games = scrape();
  const h = loadBot({ cloud: cloud({ customGames: games }) });
  const fiesta = byBowl(games, "Fiesta Bowl");
  assert.strictEqual(h.ctx.resolveBotSheetTeam("Miami", fiesta), "Miami");
  assert.strictEqual(h.ctx.resolveBotSheetTeam("Utah", fiesta), "Utah");
  assert.strictEqual(h.ctx.resolveBotSheetTeam("Georgia", fiesta), null);
  const lines = games.map((g) => (g.choices ? g.choices[1].code : g.homeCode)).join("\n") + "\n35-31";
  const r = h.ctx.parsePicksFromEmailText(lines, games);
  assert.strictEqual(r.matchedCount, 47);
  assert.strictEqual(r.picks[fiesta.id], "Miami");
  assert.strictEqual(r.picks[byBowl(games, "National Championship").id], "Utah");
});

// The Bowl Season .xlsx Picks tab has no team-name header: Dates / Channel / Time rows, then
// players. Column N is game N. Bracket columns must not be lost to (or overwrite) first-round games.
test("Bowl Season sheet: every player gets all 47 picks, bracket columns included", () => {
  const h = loadBot({ cloud: cloud(), extraFetch: formFetch });
  const games = J(h.ctx.scrapeGoogleFormGames("https://docs.google.com/forms/d/e/x/viewform"));
  const code = (b, t) => byBowl(games, b).choices.find((c) => c.team === t).code;
  const bracket = { "Fiesta Bowl": "Utah", "Cotton Bowl": "Tennessee", "Peach Bowl": "Georgia", "Rose Bowl": "Texas",
    "Orange Bowl": "Georgia", "Sugar Bowl": "Tennessee", "National Championship": "Georgia" };
  const row = (name, first) => [name].concat(games.map((g) => g.choices ? code(g.bowl, bracket[g.bowl]) : (first[g.id] || g.awayCode)), ["220", "31-20"]);
  const iowaTenn = games.find((g) => !g.choices && (g.awayCode === "Iowa" || g.homeCode === "Iowa"));
  const tennCode = iowaTenn.awayCode === "Iowa" ? iowaTenn.homeCode : iowaTenn.awayCode;
  const grid = [["College Football Pick'em 2026 - Bowl Season"], [], ["Dates"].concat(games.map(() => "Dec. 15")),
    ["Channel"].concat(games.map(() => "ESPN")), ["Time (CT)"].concat(games.map(() => "06:30:00")),
    row("Adam L", { [iowaTenn.id]: tennCode }), row("Bob S", { [iowaTenn.id]: "Iowa" })];
  const res = J(h.ctx.parsePoolSpreadsheetGrid(grid, games, {}));
  const pm = res.poolMembers || res;
  for (const p of pm) assert.strictEqual(Object.keys(p.picks).length, 47, p.name);
  const bob = pm.find((p) => p.name.startsWith("Bob"));
  assert.strictEqual(bob.picks[byBowl(games, "Cotton Bowl").id], "Tennessee");
  assert.strictEqual(bob.picks[byBowl(games, "National Championship").id], "Georgia");
  assert.strictEqual(bob.picks[iowaTenn.id], iowaTenn.away === "Iowa" || iowaTenn.awayCode === "Iowa" ? iowaTenn.away : iowaTenn.home, "first-round pick not overwritten by a later Tennessee column");
});
