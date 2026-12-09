// node --test "tests/form/*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseFormData, splitMatchupTitle, matchFormToSlate, buildPrefillUrl, slateWithFormCodes } from "../../tools/form/form-lib.mjs";

const fb = JSON.parse(readFileSync(new URL("./fixtures/form-week9.json", import.meta.url)));
const slate = JSON.parse(readFileSync(new URL("./fixtures/slate-week9.json", import.meta.url)));

test("reads every question with its entry id and exact choices", () => {
  const f = parseFormData(fb);
  assert.match(f.title, /Week 9/);
  assert.equal(f.questions.length, 25);
  assert.deepEqual(f.questions[1].choices, ["Arizona", "TTech"]);
  assert.match(f.questions[1].entry, /^entry\.\d+$/);
});

test("splits matchup titles with ranks, records, spreads and vs.", () => {
  assert.deepEqual(splitMatchupTitle("#22 Arizona 6-1 at #13 Texas Tech 6-1 (-3.5)"), { first: "Arizona", second: "Texas Tech" });
  assert.deepEqual(splitMatchupTitle("#17 Florida 5-2 vs. #3 Georgia 6-1 (-10.5)"), { first: "Florida", second: "Georgia" });
});

test("maps all 23 slate games and both teams to exact choice text", () => {
  const m = matchFormToSlate(parseFormData(fb), slate.games);
  assert.deepEqual(m.unmatchedGames, []);
  assert.deepEqual(m.unmatchedQuestions, []);
  assert.equal(Object.keys(m.games).length, 23);
  assert.deepEqual(m.games["1"].choices, { away: "Arizona", home: "TTech" });
  assert.ok(m.nameQuestion && m.tiebreakerQuestion);
  assert.match(m.tiebreakerQuestion.title, /PICK THE SCORE/);
});

test("flags a game it can't place instead of guessing", () => {
  const games = slate.games.slice(0, 2).concat([{ id: 99, away: "Nowhere State", home: "Atlantis", awayCode: "NoSt", homeCode: "Atl" }]);
  const m = matchFormToSlate(parseFormData(fb), games);
  assert.equal(m.unmatchedGames.length, 1);
  assert.equal(m.unmatchedGames[0].gameId, "99");
});

test("maps namesake matchups without suffix confusion (Michigan State vs Michigan)", () => {
  const mockForm = {
    title: "Week 10 Form",
    settings: null,
    questions: [
      {
        entry: "entry.101",
        title: "Michigan State 2-6 at Michigan 5-3 (-12.5)",
        type: 2,
        choices: ["MichSt", "Mich"]
      }
    ]
  };
  const mockSlate = [
    { id: 24, away: "Michigan State", awayCode: "MichSt", home: "Michigan", homeCode: "Mich" }
  ];
  const m = matchFormToSlate(mockForm, mockSlate);
  assert.equal(m.unmatchedGames.length, 0);
  assert.equal(m.games["24"].choices.away, "MichSt");
  assert.equal(m.games["24"].choices.home, "Mich");
});

test("pre-filled link carries the name, every pick and the tie-breaker", () => {
  const doc = { viewformUrl: "https://docs.google.com/forms/d/e/X/viewform", ...matchFormToSlate(parseFormData(fb), slate.games) };
  const picks = {};
  slate.games.forEach((g, i) => { picks[String(g.id)] = i % 2 ? "home" : "away"; });
  const r = buildPrefillUrl(doc, { name: "Michael Adams", picks, tiebreaker: "31-24" });
  assert.deepEqual(r.missing, []);
  const u = new URL(r.url);
  assert.equal(u.searchParams.get("usp"), "pp_url");
  assert.equal(u.searchParams.get(doc.nameQuestion.entry), "Michael Adams");
  assert.equal(u.searchParams.get(doc.games["1"].entry), "Arizona");
  assert.equal(u.searchParams.get(doc.games["2"].entry), "Syr");
  assert.equal(u.searchParams.get(doc.tiebreakerQuestion.entry), "31-24");
  const partial = buildPrefillUrl(doc, { name: "x", picks: { 1: "away" }, tiebreaker: "" });
  assert.equal(partial.missing.length, 22);
});

// Week 13's form put one team per line with records first, plus rivalry names
// ("Egg Bowl\n(5-6) Mississippi State\n(7-4) #23 Ole Miss (-18.5)"): it matched 0 of 26 games.
test("week 13 one-team-per-line titles: all 26 games and both teams map", () => {
  const fb13 = JSON.parse(readFileSync(new URL("./fixtures/form-week13.json", import.meta.url)));
  const slate13 = JSON.parse(readFileSync(new URL("./fixtures/slate-week13.json", import.meta.url)));
  assert.deepEqual(splitMatchupTitle("Egg Bowl\n(5-6) Mississippi State\n(7-4) #23 Ole Miss (-18.5)"), { first: "Mississippi State", second: "Ole Miss" });
  const m = matchFormToSlate(parseFormData(fb13), slate13.games);
  assert.deepEqual(m.unmatchedGames, []);
  assert.deepEqual(m.games["3"].choices, { away: "Florida", home: "FSU" });
  assert.deepEqual(m.games["4"].choices, { away: "Texas", home: "TA&M" });
});

// Week 14 (2026): the app had renamed JSU -> "JacksSt" and LaTech -> "LouiTech", and the job left
// Jacksonville State and San Diego State unmatched. The tiebreaker game was never recorded.
test("Championship Week: every game maps, even when the slate's team codes differ from the form", () => {
  const fb14 = JSON.parse(readFileSync(new URL("./fixtures/form-week14.json", import.meta.url)));
  const slate14 = JSON.parse(readFileSync(new URL("./fixtures/slate-week14.json", import.meta.url)));
  const m = matchFormToSlate(parseFormData(fb14), slate14.games);
  assert.deepEqual(m.unmatchedGames, []);
  assert.equal(Object.keys(m.games).length, 10);
  assert.deepEqual(m.games["1"].choices, { away: "JSU", home: "Liberty" });
  assert.deepEqual(m.games["4"].choices, { away: "SDSt", home: "Boise" });
  assert.equal(m.tiebreakerGameId, "8", "SEC Championship, Texas at Georgia");
  assert.equal(m.tiebreakerOu, 44.5);
});

test("the Week 9 tiebreaker question points at Florida vs. Georgia", () => {
  const m = matchFormToSlate(parseFormData(fb), slate.games);
  const g = slate.games.find((x) => String(x.id) === m.tiebreakerGameId);
  assert.ok(g && /Florida/.test(g.away + g.home) && /Georgia/.test(g.away + g.home));
  assert.equal(m.tiebreakerOu, 56.5);
});

test("the slate gets the form's exact answer text as team codes (receipts and pick sheets use it)", () => {
  const fb14 = JSON.parse(readFileSync(new URL("./fixtures/form-week14.json", import.meta.url)));
  const slate14 = JSON.parse(readFileSync(new URL("./fixtures/slate-week14.json", import.meta.url)));
  const m = matchFormToSlate(parseFormData(fb14), slate14.games);
  const fixed = slateWithFormCodes(slate14.games, m.games);
  assert.equal(fixed[0].awayCode, "JSU");
  assert.equal(fixed[1].awayCode, "LaTech");
  assert.equal(fixed[3].homeCode, "Boise");
  assert.equal(fixed[0].away, "Jacksonville State", "names are untouched");
  assert.equal(slateWithFormCodes(fixed, m.games), null, "nothing to change the second time");
});

// Bowl Season 2026: playoff bracket questions with 3, 6 and 12 answers, and a tiebreaker that
// names only "CFP National Championship".
const bowlForm = JSON.parse(readFileSync(new URL("./fixtures/form-bowls.json", import.meta.url)));
const bowlSlate = JSON.parse(readFileSync(new URL("./fixtures/slate-bowls.json", import.meta.url)));

test("Bowl Season: all 47 games map, bracket questions by their answer codes", () => {
  const m = matchFormToSlate(parseFormData(bowlForm), bowlSlate.games);
  assert.deepEqual(m.unmatchedGames, []);
  assert.deepEqual(m.unmatchedQuestions, []);
  assert.equal(Object.keys(m.games).length, 47);
  const fiesta = bowlSlate.games.find((g) => g.bowl === "Fiesta Bowl");
  assert.deepEqual(m.games[String(fiesta.id)].options, { "Texas Tech": "TTech", Miami: "Miami", Utah: "Utah" });
  assert.equal(m.tiebreakerGameId, String(bowlSlate.games.find((g) => g.bowl === "National Championship").id));
});

test("Bowl Season: the pre-filled link carries a bracket pick's answer text; codes are left alone", () => {
  const m = matchFormToSlate(parseFormData(bowlForm), bowlSlate.games);
  const title = bowlSlate.games.find((g) => g.bowl === "National Championship");
  const doc = { viewformUrl: "https://docs.google.com/forms/d/e/x/viewform", games: m.games };
  const r = buildPrefillUrl(doc, { picks: { [title.id]: "Notre Dame" } });
  assert.match(r.url, new RegExp(m.games[String(title.id)].entry.replace(".", "\\.") + "=ND"));
  assert.equal(slateWithFormCodes(bowlSlate.games, m.games), null, "nothing to recode");
});
