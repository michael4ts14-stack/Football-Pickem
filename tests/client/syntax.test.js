"use strict";
// Every script the page loads must parse: one syntax error kills that whole file (2026-12-16: a
// stray apostrophe in commish-hub.js broke the Commissioner and user views).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.join(__dirname, "../../public/js");
const files = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(path.join(d, e.name)) : e.name.endsWith(".js") ? [path.join(d, e.name)] : []);

test("every public/js script parses", () => {
  for (const f of files(root)) assert.doesNotThrow(() => new vm.Script(fs.readFileSync(f, "utf8"), { filename: f }), path.relative(root, f));
});
