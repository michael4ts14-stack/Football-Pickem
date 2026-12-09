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
