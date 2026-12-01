"use strict";
// Week 14 (2026): the slate cleanup renamed the official form codes (JSU -> "JacksSt"), so the
// official-form job couldn't match Jacksonville State. Codes from the form must stay as they are.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

global.window = global;
global.state = {};
global.TEAM_RANKS = {};
global.normalizeTeamKey = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
global.isLikelyKickoffLine = () => true;
global.enrichGameInjuries = () => false;
global.updateWeekBrandingUI = () => {};
global.document = { getElementById: () => null, querySelectorAll: () => [] };
try { vm.runInThisContext(fs.readFileSync(path.join(__dirname, "../../public/js/team-match.js"), "utf8")); } catch (e) { if (!(e instanceof ReferenceError)) throw e; }

test("slate cleanup keeps the official form's team codes and fills only missing ones", () => {
  global.GAMES = [
    { id: 1, away: "Jacksonville State", awayCode: "JSU", home: "Liberty", homeCode: "Liberty" },
    { id: 2, away: "Louisiana Tech", awayCode: "LaTech", home: "Boise State", homeCode: "" },
  ];
  try { sanitizeStateForActiveSlate(); } catch (e) { /* later steps need the full app */ }
  assert.strictEqual(GAMES[0].awayCode, "JSU");
  assert.strictEqual(GAMES[1].awayCode, "LaTech");
  assert.strictEqual(GAMES[1].homeCode, "BoiseSt");
});
