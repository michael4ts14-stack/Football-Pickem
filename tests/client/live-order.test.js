"use strict";
// Live tab order (live-ui.js): two Tuesdays stay apart, and playoff games with no ESPN time
// yet still sort by their kickoff text (Jan games after Dec ones).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const src = fs.readFileSync(path.join(__dirname, "../../public/js/live-ui.js"), "utf8");
const ctx = { Date, parseKickParts: () => ({ day: "" }) };
vm.createContext(ctx);
vm.runInContext(src.slice(src.indexOf("function liveKickMs"), src.indexOf("// Pool split once")), ctx);

test("live order: dates, not weekdays; text kickoffs fill in for playoff games", () => {
  const g = (id, kick, iso) => ({ id, kick, kickoffIso: iso });
  const games = [
    g(1, "Tue 12/15 4:30 PM ESPN", "2026-12-15T22:30:00Z"),
    g(13, "Tue 12/22 4:00 PM ESPN", "2026-12-22T22:00:00Z"),
    g(47, "Mon 1/25 6:30 PM ABC"),
    g(33, "Wed 12/30 6:30 PM TNT"),
  ].sort((a, b) => ctx.liveKickMs(a) - ctx.liveKickMs(b));
  assert.deepStrictEqual(games.map((x) => x.id), [1, 13, 33, 47]);
  assert.strictEqual(ctx.liveKickDay(games[0]), "Tue 12/15");
  assert.strictEqual(ctx.liveKickDay(games[1]), "Tue 12/22");
  assert.notStrictEqual(ctx.liveKickMs(g(9, "TBD")), 0);
});
