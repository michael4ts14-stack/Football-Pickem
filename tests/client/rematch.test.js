"use strict";
// Week 14 (2026): Louisiana Tech at Georgia Southern again, a week after their Week 13 game.
// The app took last week's 3-41 final as this week's result.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

global.window = global;
global.state = {};
global.LIVE_SCORES = {};
global.SUMMARY_PBP_CACHE = {};
global.TEAM_RANKS = {};
global.document = { getElementById: () => null, querySelectorAll: () => [] };
const load = (f) => { try { vm.runInThisContext(fs.readFileSync(path.join(__dirname, "../../public/js", f), "utf8")); } catch (e) { if (!(e instanceof ReferenceError)) throw e; } };
load("team-match.js");
load("espn.js");

const comp = (side, loc, name, abbr) => ({ homeAway: side, team: { location: loc, displayName: loc + " " + name, shortDisplayName: loc, name, abbreviation: abbr } });
const ev = (id, date, completed) => {
  const c = { competitors: [comp("away", "Louisiana Tech", "Bulldogs", "LT"), comp("home", "Georgia Southern", "Eagles", "GASO")], status: { type: { completed, state: completed ? "post" : "pre" } } };
  return { ev: { id, date, competitions: [c] }, comp: c, away: c.competitors[0], home: c.competitors[1] };
};
const game = { id: 2, away: "Louisiana Tech", home: "Georgia Southern", kickoffIso: "2026-12-05T00:00Z" };

test("last week's meeting is never this week's game", () => {
  assert.strictEqual(scoreGameAgainstEvent(game, ev("401869954", "2026-11-28T20:00Z", true)).score, 0);
  assert.ok(scoreGameAgainstEvent(game, ev("401869546", "2026-12-05T00:00Z", false)).score >= 9);
});

test("a saved score from another ESPN event is dropped", () => {
  assert.strictEqual(isOtherEspnEvent({ espnEventId: "401869546" }, "401869954"), true);
  assert.strictEqual(isOtherEspnEvent({ espnEventId: "401869546" }, "401869546"), false);
  assert.strictEqual(isOtherEspnEvent({}, "401869954"), false, "no known event: keep it");
});
