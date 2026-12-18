"use strict";
// Bowl opt-outs (portal, draft, by choice) count as outs, not "questionable".
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const src = fs.readFileSync(path.join(__dirname, "../../public/js/render/field-tracker.js"), "utf8");
const ctx = {};
vm.createContext(ctx);
vm.runInContext(src.slice(src.indexOf("// Bowl season: players sit out"), src.indexOf("function computeKeyInjHeaderFromLists")), ctx);

test("opt-outs read as OPTED OUT from the status or the note", () => {
  assert.strictEqual(ctx.normalizeInjuryStatusCode("Questionable", "entered the transfer portal"), "OPTED OUT");
  assert.strictEqual(ctx.normalizeInjuryStatusCode("Out", "Opting out to prepare for the NFL Draft"), "OPTED OUT");
  assert.strictEqual(ctx.normalizeInjuryStatusCode("OPTED OUT"), "OPTED OUT");
  assert.strictEqual(ctx.normalizeInjuryStatusCode("Out", "knee"), "OUT");
  assert.strictEqual(ctx.normalizeInjuryStatusCode("Questionable", "ankle"), "QUESTIONABLE");
});
