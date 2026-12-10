"use strict";
// Bowl Season playoff bracket picks (import-sheet-grading.js): any answer of a multi-choice game,
// limited to your own bracket, pruned when an earlier pick changes, and graded once settled.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

global.window = global;
global.state = {};
global.LIVE_SCORES = {};
global.document = { getElementById: () => null, querySelectorAll: () => [] };
global.normalizeTeamKey = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
global.isSafeClientSubstrMatch = () => false;
global.getTeamWinProb = () => 0.5;
global.findGameById = (id) => global.GAMES.find((g) => String(g.id) === String(id));
vm.runInThisContext(fs.readFileSync(path.join(__dirname, "../../public/js/import-sheet-grading.js"), "utf8"));

const slate = JSON.parse(fs.readFileSync(path.join(__dirname, "../form/fixtures/slate-bowls.json"), "utf8")).games;
const bowl = (b) => global.GAMES.find((g) => g.bowl === b);
const frGame = (code) => global.GAMES.find((g) => !g.choices && (g.awayCode === code || g.homeCode === code));
function reset() { global.GAMES = JSON.parse(JSON.stringify(slate)); global.LIVE_SCORES = {}; }

test("a bracket pick resolves by team name or the form's code", () => {
  reset();
  const fiesta = bowl("Fiesta Bowl");
  assert.strictEqual(getResolvedPickForGame({ [fiesta.id]: "TTech" }, fiesta), "Texas Tech");
  assert.strictEqual(getResolvedPickForGame({ [fiesta.id]: "Utah" }, fiesta), "Utah");
  assert.strictEqual(getResolvedPickForGame({ [fiesta.id]: "Georgia" }, fiesta), null);
});

test("options follow your bracket: your first-round winner or the seed, then your quarterfinal winners", () => {
  reset();
  const picks = {};
  assert.deepStrictEqual(bracketOptionsFor(bowl("Fiesta Bowl"), picks), ["Utah"], "seed only until the first-round pick");
  picks[frGame("TTech").id] = "Texas Tech";
  assert.deepStrictEqual(bracketOptionsFor(bowl("Fiesta Bowl"), picks), ["Texas Tech", "Utah"]);
  assert.deepStrictEqual(bracketOptionsFor(bowl("Sugar Bowl"), picks), [], "no quarterfinal picks yet");
  picks[bowl("Fiesta Bowl").id] = "Texas Tech";
  picks[bowl("Cotton Bowl").id] = "Notre Dame";
  assert.deepStrictEqual(bracketOptionsFor(bowl("Sugar Bowl"), picks), ["Notre Dame", "Texas Tech"]);
});

test("changing an earlier pick clears the later ones that depended on it", () => {
  reset();
  const picks = {};
  picks[frGame("TTech").id] = "Texas Tech";
  picks[bowl("Fiesta Bowl").id] = "Texas Tech";
  picks[bowl("Cotton Bowl").id] = "Notre Dame";
  picks[bowl("Sugar Bowl").id] = "Texas Tech";
  picks[bowl("Peach Bowl").id] = "Georgia";
  picks[bowl("Rose Bowl").id] = "Wake Forest";
  picks[bowl("Orange Bowl").id] = "Georgia";
  picks[bowl("National Championship").id] = "Texas Tech";
  assert.strictEqual(pruneBracketPicks(picks), 0, "a consistent bracket stays");
  picks[frGame("TTech").id] = "Miami";
  assert.strictEqual(pruneBracketPicks(picks), 3, "Fiesta, Sugar and title picks of Texas Tech go");
  assert.strictEqual(picks[bowl("Fiesta Bowl").id], undefined);
  assert.strictEqual(picks[bowl("Orange Bowl").id], "Georgia", "the other side of the bracket stays");
  assert.ok(feedsBracketGame(frGame("TTech")));
  assert.ok(!feedsBracketGame(global.GAMES[0]), "a plain bowl feeds nothing");
});

test("once settled, a bracket pick grades on the real game; an eliminated pick is a loss at its points", () => {
  reset();
  const fiesta = bowl("Fiesta Bowl");
  Object.assign(fiesta, { away: "Miami", awayCode: "Miami", home: "Utah", homeCode: "Utah" });
  delete fiesta.bracketOpen;
  global.LIVE_SCORES[fiesta.id] = { completed: true, awayScore: 20, homeScore: 27 };
  const one = (pick) => { global.GAMES = [fiesta]; return gradePickMap({ [fiesta.id]: pick }, false, false); };
  assert.strictEqual(one("Utah").finalWonPts, 2, "2x quarterfinal");
  assert.strictEqual(one("Texas Tech").finalLostPts, 2, "Texas Tech was out after the first round");
  assert.strictEqual(gradeOfPick("Texas Tech", fiesta), "loss");
});

test("auto-fill's placeholder picks become allowed teams; codes show the team you picked", () => {
  reset();
  const fiesta = bowl("Fiesta Bowl"), sugar = bowl("Sugar Bowl");
  const picks = {};
  global.GAMES.forEach((g) => { picks[g.id] = g.away; }); // "pick every away team", placeholders included
  fillBracketPicks(picks);
  const opts = bracketOptionsFor(fiesta, picks);
  assert.ok(opts.includes(picks[fiesta.id]), "Fiesta pick is a team your bracket sends there");
  assert.ok(bracketOptionsFor(sugar, picks).includes(picks[sugar.id]), "and so on up the bracket");
  assert.strictEqual(pruneBracketPicks(picks), 0, "the filled bracket is consistent");
  assert.strictEqual(pickCodeFor("Texas Tech", fiesta), "TTech", "not the seeded home team's code");
  assert.strictEqual(pickCodeFor(global.GAMES[0].home, global.GAMES[0]), global.GAMES[0].homeCode);
});

test("Send picks puts a bracket pick's answer in the official form link", async () => {
  reset();
  global.renderAll = () => {}; global.renderCommissionerModalBody = () => {};
  global.fixDisplaySpelling = (s) => s; global.activeProfile = "me";
  vm.runInThisContext(fs.readFileSync(path.join(__dirname, "../../public/js/official-form.js"), "utf8"));
  const lib = await import("../../tools/form/form-lib.mjs");
  const form = JSON.parse(fs.readFileSync(path.join(__dirname, "../form/fixtures/form-bowls.json"), "utf8"));
  const m = lib.matchFormToSlate(lib.parseFormData(form), global.GAMES);
  global.OFFICIAL_FORM = { viewformUrl: "https://docs.google.com/forms/d/e/x/viewform", games: m.games };
  const title = bowl("National Championship");
  global.getMyPicksMap = () => ({ [title.id]: "Notre Dame" });
  global.state = { me: { tiebreaker: "" } };
  const r = buildOfficialFormSubmission("");
  assert.strictEqual(r.filled, 1);
  assert.ok(r.url.includes(encodeURIComponent(m.games[String(title.id)].entry) + "=ND"), r.url);
});

test("pick sheet order: playoff by round (feeders ahead of what they feed), then the other bowls", () => {
  reset();
  const order = pickSheetOrder();
  const rounds = order.map(bracketRound);
  const firstBowl = rounds.indexOf(-1);
  assert.ok(firstBowl > 0 && rounds.slice(firstBowl).every((r) => r === -1), "bowls after every playoff game");
  assert.deepStrictEqual(rounds.slice(0, firstBowl), [...rounds.slice(0, firstBowl)].sort((a, b) => a - b), "rounds ascend");
  assert.strictEqual(order[firstBowl - 1].bowl, "National Championship");
  assert.strictEqual(order.length, global.GAMES.length, "no game lost or doubled");
  for (const g of order) for (const sl of g.slots || []) if (sl.feed) {
    assert.ok(order.findIndex((x) => String(x.id) === String(sl.feed)) < order.indexOf(g), "feeder " + sl.feed + " before " + g.id);
  }
  global.GAMES = global.GAMES.filter((g) => !g.choices).map((g) => ({ ...g, bowl: "" }));
  assert.deepStrictEqual(pickSheetOrder().map((g) => g.id), global.GAMES.map((g) => g.id), "no playoff: slate order unchanged");
});

test("reach chances: real first-round odds, an even 50% in later rounds; seeds always get there", () => {
  reset();
  const tt = frGame("TTech");
  const saved = global.getTeamWinProb;
  global.getTeamWinProb = (g, side) => (g.id === tt.id ? (side === "away" ? 0.34 : 0.66) : 0.5);
  try {
    const fiesta = bowl("Fiesta Bowl");
    assert.strictEqual(bracketReachProb("Utah", fiesta), 1);
    assert.strictEqual(bracketReachProb("Miami", fiesta), 0.66);
    assert.strictEqual(bracketReachProb("Georgia", fiesta), 0, "not in this half");
    assert.strictEqual(bracketReachProb("Miami", bowl("Sugar Bowl")), 0.33);
    assert.deepStrictEqual(bracketWinners(tt).map((x) => x.team), ["Miami", "Texas Tech"]);
    assert.ok(Math.abs(bracketWinners(fiesta).reduce((s, x) => s + x.p, 0) - 1) < 1e-9, "winner chances sum to 1");
    assert.deepStrictEqual(bracketTeamSource("Utah"), { g: fiesta, isAway: false }, "seed's own bracket game");
    assert.strictEqual(bracketTeamSource("Miami").g.id, tt.id);
  } finally { global.getTeamWinProb = saved; }
});

test("bracket tree: each person's path, first round to champion, hidden picks masked", () => {
  reset();
  const src = fs.readFileSync(path.join(__dirname, "../../public/js/picks-ui.js"), "utf8");
  global.escapeShellHtml = (s) => String(s);
  global.teamLogoHtml = () => "";
  global.getGameSituation = () => ({ myPickStatus: null });
  global.PICK_STATUS_WORDS = {};
  vm.runInThisContext(src.slice(src.indexOf("// ---------- Playoff bracket tree")));
  const picks = { [frGame("TTech").id]: "Texas Tech", [bowl("Fiesta Bowl").id]: "Texas Tech",
    [bowl("Sugar Bowl").id]: "Texas Tech", [bowl("National Championship").id]: "Texas Tech" };
  const html = bracketTreeHtml(picks, null, false);
  assert.strictEqual((html.match(/class="bt-match/g) || []).length, 11, "4 first round + 4 + 2 + 1");
  assert.match(html, /bt-champ[^]*is-picked[^]*TTech/, "champion shows the title pick");
  const hidden = bracketTreeHtml(picks, () => true, false);
  assert.doesNotMatch(hidden, /is-picked/, "hidden picks show no team");
  assert.strictEqual(bracketTreeHtml({}, null, false).includes("No pick"), true);
  const own = bracketTreeHtml({}, null, true);
  assert.ok(own.includes('onclick="pickSide(' + frGame("TTech").id + ',1)"'), "first-round teams pick straight from the bracket");
  assert.ok(own.includes('onclick="pickBracketTeam(' + bowl("Fiesta Bowl").id + ','), "a seeded quarterfinal team is pickable");
  assert.doesNotMatch(bracketTreeHtml({}, null, false), /onclick=/, "someone else's bracket is read-only");
});
