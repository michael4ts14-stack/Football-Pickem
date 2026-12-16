// ============================================================================
// V16 MASTER GMAIL -> FIREBASE AUTOMATION BOT (Code.gs)
// Automatically runs under whatever Google account deploys this Web App:
//   1. Weekly `.xlsx` / `.csv` Pool Pick Spreadsheets ("College Pick'em '26 - Week X Spreadsheet")
//      -> Uses native Utilities.unzip() + XmlService (ZERO Advanced Drive API setup required!)
//   2. New Weekly 26-Game Slates (WordPress / Google Form)
//   3. Confirmation Emails (Michael, Kinyon & Watchlist Opponents)
//   4. Weekly Pool Standings / Leaderboard Emails (including tied ranks!)
// Pushes directly to Cloud Firestore (`football-pickem-46206`)!
// ============================================================================

var FIRESTORE_BASE_URL = "https://firestore.googleapis.com/v1/projects/football-pickem-46206/databases/(default)/documents";
var FIRESTORE_DOC_URL = FIRESTORE_BASE_URL + "/pickem_v14/shared_state";
var FIRESTORE_USERS_URL = FIRESTORE_BASE_URL + "/pickem_v14_users";
var FIRESTORE_LIVE_STATE_URL = FIRESTORE_BASE_URL + "/live_games/week_state";
// site.api.espn.com answers 403 to any request tagged Google-Apps-Script (since 2026-11-22);
// site.web.api.espn.com serves the same API and still answers Apps Script.
var ESPN_SB_BASE_URL = "https://site.web.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard";
var ESPN_SUMMARY_BASE_URL = "https://site.web.api.espn.com/apis/site/v2/sports/football/college-football/summary?event=";

// ============================================================================
// KILL SWITCH FOR POOL BROADCAST EMAILS (nudge, Saturday master sheet, email-to-all).
// Stored in Script Properties (BROADCASTS_ENABLED = "true" / "false"), not in code, so a
// commissioner can flip it from the app's Console without a redeploy. Off unless set.
// Single-user pick receipts are never blocked by it.
// ============================================================================
function broadcastsEnabled_() {
  return PropertiesService.getScriptProperties().getProperty("BROADCASTS_ENABLED") === "true";
}

// Web App GET endpoint: does nothing but say it's alive. Running the Gmail bot and the
// emergency stop used to be open GET links that anyone with the URL could hit; they are
// now signed-in commissioner actions on doPost (runGmailBot, emergencyStop in Email.js).
function doGet(e) {
  return ContentService
    .createTextOutput(JSON.stringify({ ok: true, message: "Pick'em bot. Actions need a signed-in commissioner (POST).", apiVersion: EMAIL_API_VERSION }))
    .setMimeType(ContentService.MimeType.JSON);
}

// Web App POST endpoint: pick receipts and pool broadcasts, all signed in (see Email.js).
function doPost(e) {
  return handleEmailPost_(e);
}

// Run this function in the Apps Script editor to grant MailApp sending permissions and verify your inbox:
function authorizeAndTestEmailService() {
  var remaining = MailApp.getRemainingDailyQuota();
  botLog_("MailApp is active! Daily emails remaining: " + remaining);
  var myEmail = Session.getActiveUser().getEmail();
  MailApp.sendEmail(myEmail, "✅ Pick'em Email Bot Verified!", "Your Google Apps Script Pick'em Bot is now fully authorized to send emails!\n\nDaily email quota remaining: " + remaining);
  botLog_("✓ Sent test verification email to: " + myEmail);
}

// Run this in the Apps Script editor if the bot or the send log reports "insufficient
// authentication scopes": it asks again for the Firestore permission (tick every box on
// Google's consent screen), then reads the pool document to prove it works.
function authorizeFirestoreAccess() {
  if (ScriptApp.requireScopes) ScriptApp.requireScopes(ScriptApp.AuthMode.FULL, ["https://www.googleapis.com/auth/datastore"]);
  var res = UrlFetchApp.fetch(FIRESTORE_DOC_URL, { muteHttpExceptions: true, headers: firestoreAuthHeaders_() });
  botLog_("Firestore as the script owner: HTTP " + res.getResponseCode() + (res.getResponseCode() === 200 ? " (OK)" : " " + String(res.getContentText()).slice(0, 300)));
}

// Run this function ONCE in the Apps Script editor to install automated triggers:
// 1. Every 1 Minute: `pollEspnLiveGamesSubMinute` (tracks ESPN live scores & play-by-play every 20s during live games!)
// 2. Every 5 Minutes: `autoScrapeWeeklyPickemToFirebase` (scrapes Gmail .xlsx/.csv sheets, standings & new slates)
// ============================================================================
// 1-CLICK EMERGENCY STOP & RESET BAD SATURDAY SCRAPE (MANDATORY FIX 4)
// Run this function in the Apps Script Editor, or Console › Import / Bot (commissioners)
// ============================================================================
function emergencyStopEmailLoopAndCleanState() {
  botLog_("🚨 INITIATING EMERGENCY STOP FOR OUTBOUND EMAIL LOOP & CLEANING STATE...");

  // 1. Delete rogue time-based triggers calling outbound emails
  var triggers = ScriptApp.getProjectTriggers();
  var deletedTriggers = [];
  for (var i = 0; i < triggers.length; i++) {
    var fn = triggers[i].getHandlerFunction();
    if (fn === "checkAndDispatchScheduledOutboundEmails" ||
        fn === "sendSaturdayMasterSheet" ||
        fn === "sendWedThuNudge" ||
        fn === "checkAndRunScheduledEmails") {
      deletedTriggers.push(fn);
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  botLog_("✓ Deleted rogue outbound email triggers: " + (deletedTriggers.length ? deletedTriggers.join(", ") : "none found"));

  // 2. Set permanent ScriptProperties locks for current week and Week 8
  var props = PropertiesService.getScriptProperties();
  var curWeek = 8;
  try {
    var currentCloud = fetchFirebaseNode("") || {};
    if (currentCloud && currentCloud.currentWeek) curWeek = parseInt(currentCloud.currentWeek, 10);
  } catch (eW) {}

  props.setProperty("SAT_MASTER_CSV_SENT_WEEK_" + curWeek, new Date().toISOString());
  // Legacy week 8 lock removed
  // Legacy week 7 lock removed
  botLog_("✓ ScriptProperties lock set for SAT_MASTER_CSV_SENT_WEEK_" + curWeek);

  // 3. Inspect Firestore shared_state: if lastScrapedFile was self-generated, clean it!
  try {
    var cloud = fetchFirebaseNode("");
    // Saving a config built from a failed read would replace all the commissioner's settings.
    if (!cloud) throw new Error("couldn't read the pool, so the settings were left unchanged");
    var lastFile = String(cloud.lastScrapedFile || "").toLowerCase();
    var cfg = cloud.commissionerConfig || {};
    cfg.lastSatSheetSentWeek = curWeek;
    cfg.lastSatSheetSentAt = new Date().toLocaleString("en-US", { timeZone: "America/Chicago" }) + " (EMERGENCY LOCKED)";
    cfg.autoSatMorningSheetEmail = false;

    var cleanPatch = { commissionerConfig: cfg };
    if (lastFile.indexOf("college_pickem_26_") !== -1 || lastFile.indexOf("_master.csv") !== -1 || lastFile.indexOf("master_grid") !== -1) {
      botLog_("⚠️ Detected that lastScrapedFile (" + cloud.lastScrapedFile + ") was a self-generated CSV. Resetting officialSheetSyncedForWeek to null!");
      cleanPatch.officialSheetSyncedForWeek = null;
      cleanPatch.lastScrapedFile = "waiting_for_official_separatedatturf_sheet";
    }
    patchFirebaseNode("", cleanPatch);
    botLog_("✓ Firestore updated: autoSatMorningSheetEmail disabled, lastSatSheetSentWeek locked to " + curWeek);
  } catch (eF) {
    botLog_("Error updating Firestore: " + eF.message);
  }

  botLog_("✅ EMERGENCY STOP COMPLETE: Outbound emails are completely halted and locked.");
  return { ok: true, deletedTriggers: deletedTriggers, weekLocked: curWeek };
}

function setupLiveEspnAndEmailTriggers() {
  var quota = MailApp.getRemainingDailyQuota();
  botLog_("MailApp sending quota available: " + quota);
  var existing = ScriptApp.getProjectTriggers();
  for (var i = 0; i < existing.length; i++) {
    var fn = existing[i].getHandlerFunction();
    if (fn === "pollEspnLiveGamesSubMinute" || fn === "syncEspnLiveStateToFirestore" ||
        fn === "autoScrapeWeeklyPickemToFirebase" || fn === "checkAndDispatchScheduledOutboundEmails" ||
        fn === "sendSaturdayMasterSheet" || fn === "sendWedThuNudge" || fn === "checkAndRunScheduledEmails") {
      ScriptApp.deleteTrigger(existing[i]);
    }
  }
  ScriptApp.newTrigger("pollEspnLiveGamesSubMinute").timeBased().everyMinutes(1).create();
  ScriptApp.newTrigger("autoScrapeWeeklyPickemToFirebase").timeBased().everyMinutes(5).create();
  botLog_("✓ Installed 1-minute ESPN Live Score trigger + 5-minute Gmail Bot trigger (Outbound mass email trigger deleted/disabled).");
}

function autoScrapeWeeklyPickemToFirebase() {
  // The scrape itself never sends email. The only outbound mail from this trigger is the
  // Wed/Thu reminder, behind the pool-emails kill switch (autoNudgeIfDue_ in Email.js).
  var out = runMasterPickemEmailBot(false);
  try { autoNudgeIfDue_(); } catch (eNudge) { botLog_("Auto nudge failed: " + eNudge.message); }
  try { syncInjuryReportsIfDue_(); } catch (eInj) { botLog_("Injury sync failed: " + eInj.message); }
  return out;
}

// ============================================================================
// INJURY REPORTS (live_games/injuries)
// ESPN has no college injury data. RotoWire's injury feed lists reports for the next games on the
// schedule, so teams appear through the week as their games approach. Each team's latest report is
// kept until a day after its game; the app shows it in the game's Injuries section.
// ============================================================================
var INJURY_FEED_URL = "https://www.rotowire.com/cfootball/tables/injury-report.php?team=ALL&pos=ALL";
var FIRESTORE_INJURIES_URL = FIRESTORE_BASE_URL + "/live_games/injuries";

function syncInjuryReportsIfDue_() {
  var props = PropertiesService.getScriptProperties();
  var last = parseInt(props.getProperty("INJURIES_LAST_SYNC") || "0", 10);
  if (Date.now() - last < 30 * 60 * 1000) return null;
  props.setProperty("INJURIES_LAST_SYNC", String(Date.now()));
  return syncInjuryReports_();
}

// RotoWire rows -> { "Iowa": { list: [{ p, pos, st, note }], gameAt } }
function injuryTeamsFromFeed_(rows) {
  var teams = {};
  (rows || []).forEach(function(r) {
    var team = String((r && (r.RotoSchoolName || r.team)) || "").trim();
    var player = String((r && (r.player || ((r.firstname || "") + " " + (r.lastname || "")))) || "").trim();
    if (!team || !player) return;
    var ir = String(r.IR || "").trim();
    var st = /season/i.test(ir) ? "OUT" : (ir.toUpperCase() || "QUESTIONABLE");
    var note = [r.injury_type, /season/i.test(ir) ? "out for season" : "", r.ReturnDate ? "return " + r.ReturnDate : ""].filter(Boolean).join(" · ");
    if (!teams[team]) teams[team] = { list: [], gameAt: r.game_datetime ? String(r.game_datetime) : "" };
    teams[team].list.push({ p: player, pos: String(r.position || ""), st: st, note: note });
  });
  return teams;
}

function syncInjuryReports_() {
  var res = UrlFetchApp.fetch(INJURY_FEED_URL, { muteHttpExceptions: true, headers: { "Referer": "https://www.rotowire.com/cfootball/injury-report.php" } });
  if (res.getResponseCode() !== 200) { botLog_("Injury feed HTTP " + res.getResponseCode()); return null; }
  var rows;
  try { rows = JSON.parse(res.getContentText()); } catch (e) { botLog_("Injury feed was not JSON"); return null; }
  if (!Array.isArray(rows)) return null;
  var fresh = injuryTeamsFromFeed_(rows);
  var saved = {};
  var cur = UrlFetchApp.fetch(FIRESTORE_INJURIES_URL, { muteHttpExceptions: true, headers: firestoreAuthHeaders_() });
  if (cur.getResponseCode() === 200) {
    var doc = JSON.parse(cur.getContentText());
    saved = (doc.fields ? (fromFirestoreValue({ mapValue: { fields: doc.fields } }) || {}).teams : null) || {};
  } else if (cur.getResponseCode() !== 404) {
    botLog_("Injury doc read HTTP " + cur.getResponseCode() + "; not saving");
    return null;
  }
  var nowIso = new Date().toISOString();
  var dayAgo = Date.now() - 24 * 3600 * 1000;
  var merged = {};
  Object.keys(saved).forEach(function(t) {
    var g = Date.parse(String(saved[t].gameAt || "").replace(" ", "T") + "Z");
    if (isNaN(g) || g > dayAgo) merged[t] = saved[t];
  });
  Object.keys(fresh).forEach(function(t) { fresh[t].updatedAt = nowIso; merged[t] = fresh[t]; });
  if (JSON.stringify(Object.keys(merged).sort()) === JSON.stringify(Object.keys(saved).sort()) && !Object.keys(fresh).length) return { teams: Object.keys(merged).length, changed: false };
  patchFirestoreDocUrl(FIRESTORE_INJURIES_URL, { teams: merged, source: "RotoWire", fetchedAt: nowIso });
  botLog_("✓ Injury reports: " + Object.keys(fresh).length + " teams updated, " + Object.keys(merged).length + " kept");
  return { teams: Object.keys(merged).length, changed: true };
}

function generateMasterCsvFromCloud(poolMembers, activeGames) {
  if (!poolMembers || !Array.isArray(poolMembers) || !activeGames || !Array.isArray(activeGames)) return "";
  var headers = ["Contestant"];
  for (var g = 0; g < activeGames.length; g++) {
    var gm = activeGames[g];
    headers.push(gm.away + " @ " + gm.home);
  }
  headers.push("Prior Pts", "Tiebreaker");

  var rows = [headers.map(escapeCsvValue).join(",")];
  for (var m = 0; m < poolMembers.length; m++) {
    var pm = poolMembers[m];
    var row = [pm.name || "Player"];
    var picks = pm.picks || {};
    for (var g2 = 0; g2 < activeGames.length; g2++) {
      var gm2 = activeGames[g2];
      var pickVal = picks[gm2.id] || picks["game_" + gm2.id] || picks[String(gm2.id)] || "";
      row.push(pickVal);
    }
    row.push(pm.priorPts !== undefined ? pm.priorPts : 0);
    row.push(pm.tiebreaker || "—");
    rows.push(row.map(escapeCsvValue).join(","));
  }
  return rows.join("\r\n");
}

function escapeCsvValue(val) {
  var s = String(val === undefined || val === null ? "" : val);
  if (s.indexOf(",") !== -1 || s.indexOf('"') !== -1 || s.indexOf("\n") !== -1 || s.indexOf("\r") !== -1) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

function forceRescanLatestSpreadsheetEmail() {
  return runMasterPickemEmailBot(true);
}

function runMasterPickemEmailBot(forceRescan) {
  if (!acquireRunLease_("gmail", 360)) {
    botLog_("⏭️ Gmail bot already running; skipping this run.");
    return { ok: false, skipped: true, reason: "Gmail bot already running" };
  }
  try {
    var stats = runMasterPickemEmailBotLocked_(forceRescan);
    stats.errors = BOT_RUN_ERRORS.slice(0, 10); // shown by the commissioner's manual run button
    writeBotStatus_("gmail", stats);
    return stats;
  } catch (e) {
    recordBotError_("Gmail bot crashed: " + e.message);
    writeBotStatus_("gmail", {});
    throw e;
  } finally {
    releaseRunLease_("gmail");
  }
}

var BOT_OFFICIAL_SENDER = "separatedatturf@gmail.com";

// "Any Text <addr>" or a bare addr -> addr, lower-cased.
function senderAddress_(from) {
  var s = String(from || "").trim();
  var m = s.match(/<([^<>]*)>\s*$/);
  return (m ? m[1] : s).trim().toLowerCase();
}

function runMasterPickemEmailBotLocked_(forceRescan) {
  // A failed read must stop the run: working from an empty pool would replace the real one.
  var currentCloud = fetchFirebaseNode("");
  if (!currentCloud) {
    recordBotError_("Couldn't read the pool; nothing imported this run");
    return { ok: false, skipped: true, reason: "Couldn't read the pool", updatedAt: new Date().toISOString() };
  }
  var props = PropertiesService.getUserProperties();
  var processedIds = forceRescan ? {} : JSON.parse(props.getProperty("PROCESSED_MSG_IDS") || "{}");
  // Quota protection: prune old keys so UserProperties value never exceeds the 9KB limit
  var pKeys = Object.keys(processedIds);
  if (pKeys.length > 50) {
    var pruned = {};
    pKeys.slice(pKeys.length - 40).forEach(function(k) { pruned[k] = processedIds[k]; });
    processedIds = pruned;
  }

  // STRICT QUERY FILTERING: Grab real "College Pick'em '26 - Week X Spreadsheet", exclude self-generated emails
  var query = '(from:separatedatturf@gmail.com OR subject:"College Pick\'em" OR "Separated at Turf") -from:me -in:sent -in:drafts -subject:"Official Master" -subject:"Master Pick\'em Spreadsheet" -subject:"Confirmation Receipt" -subject:"Picks Nudge" newer_than:10d';
  var threads = GmailApp.search(query, 0, 20);

  var activeGames = (currentCloud && currentCloud.customGames && currentCloud.customGames.length)
    ? currentCloud.customGames
    : getDefaultWeek7GamesFallback();

  var stats = { ok: true, scannedMessages: 0, importedPoolMembers: 0, importedStandings: 0, importedGames: 0, updatedAt: new Date().toISOString() };

  // Process oldest to newest so latest emails win
  for (var t = threads.length - 1; t >= 0; t--) {
    var msgs = threads[t].getMessages();
    for (var m = 0; m < msgs.length; m++) {
      var msg = msgs[m];
      var msgId = msg.getId();
      var subject = msg.getSubject() || "";
      var plainBody = msg.getPlainBody() || "";
      var htmlBody = msg.getBody() || "";
      var attachments = msg.getAttachments() || [];
      var subjectLow = subject.toLowerCase();

      var curWkTarget = (currentCloud && currentCloud.currentWeek) ? parseInt(currentCloud.currentWeek, 10) : 8;
      var cloudPoolHasPicks = currentCloud.poolMembers && Array.isArray(currentCloud.poolMembers) && currentCloud.poolMembers.some(function(pm) {
        return pm && pm.picks && Object.keys(pm.picks).length > 0 && !pm.awaitingSheet;
      });
      var needsOfficialSheet = (!currentCloud.officialSheetSyncedForWeek || String(currentCloud.officialSheetSyncedForWeek) !== String(curWkTarget) || !cloudPoolHasPicks);
      var isCandidateSheetEmail = (subjectLow.indexOf("spreadsheet") !== -1 || attachments.length > 0);

      // If we are still waiting for the official sheet, NEVER skip candidate spreadsheet emails due to processed cache!
      if (!forceRescan && processedIds[msgId] && !(needsOfficialSheet && isCandidateSheetEmail)) {
        continue;
      }
      stats.scannedMessages++;
      var keepUnprocessed = false;

      // SENDER & SELF-SCRAPE GUARD (MANDATORY FIX 3)
      var mySelfEmail = String(Session.getActiveUser().getEmail() || "").toLowerCase().trim();
      var senderRaw = String(msg.getFrom() || "").toLowerCase();

      // BLOCK SELF-GENERATED EMAILS: Never scrape our own sent emails or app broadcasts!
      if ((mySelfEmail && senderRaw.indexOf(mySelfEmail) !== -1) ||
          senderRaw.indexOf("commissioner@separatedatturf.com") !== -1 ||
          subjectLow.indexOf("official master") !== -1 ||
          subjectLow.indexOf("master pick'em spreadsheet") !== -1) {
        botLog_("⏭️ Skipping app-generated / self-sent email: " + subject + " from " + senderRaw);
        continue;
      }

      // TARGET OFFICIAL LEAGUE SPREADSHEET: "College Pick'em '26 - Week 8 Spreadsheet"
      var isOfficialSpreadsheetSubject = (subjectLow.indexOf("college pick'em") !== -1 && subjectLow.indexOf("spreadsheet") !== -1) ||
                                         (subjectLow.indexOf("separated at turf") !== -1 && subjectLow.indexOf("spreadsheet") !== -1);
      // The address only: a subject line or display name can say anything, and this bot writes
      // past the security rules.
      var senderAddr = senderAddress_(msg.getFrom());
      var isFromOfficialOrg = senderAddr === BOT_OFFICIAL_SENDER;

      if (isOfficialSpreadsheetSubject) {
        botLog_("🎯 FOUND TARGET SPREADSHEET EMAIL: " + subject + " from " + senderRaw + " (" + attachments.length + " attachments)");
      } else {
        botLog_("Inspecting email: " + subject + " from " + senderRaw + " (" + attachments.length + " attachments)");
      }

      var wkMatchMsg = (subject + " " + plainBody.slice(0, 400)).match(/week\s*(\d{1,2})/i);
      var msgWeekNum = wkMatchMsg ? parseInt(wkMatchMsg[1], 10) : null;

      // ----------------------------------------------------------------------
      // PIPELINE 1: Check for Weekly Standings / Leaderboard Table in Email FIRST
      // (So any new priorPts are applied to poolMembers & watchlist immediately!)
      // ----------------------------------------------------------------------
      var standingsRows = isFromOfficialOrg ? parseStandingsFromText(plainBody, htmlBody) : [];
      if (standingsRows.length >= 5) {
        var ptsByName = {};
        var rkByName = {};
        for (var sr = 0; sr < standingsRows.length; sr++) {
          var sKey = standardizeBotParticipantName(standingsRows[sr].name).toLowerCase();
          ptsByName[sKey] = standingsRows[sr].priorPts;
          rkByName[sKey] = standingsRows[sr].rank;
        }
        var existingMembers = (currentCloud && currentCloud.poolMembers && Array.isArray(currentCloud.poolMembers)) ? currentCloud.poolMembers : [];
        var seenM = {};
        for (var em = 0; em < existingMembers.length; em++) {
          var mName = standardizeBotParticipantName(existingMembers[em].name);
          existingMembers[em].name = mName;
          var mKey = mName.toLowerCase();
          seenM[mKey] = true;
          if (ptsByName[mKey] !== undefined) existingMembers[em].priorPts = ptsByName[mKey];
          if (rkByName[mKey] !== undefined) existingMembers[em].priorRank = rkByName[mKey];
        }
        for (var sr2 = 0; sr2 < standingsRows.length; sr2++) {
          var stName = standardizeBotParticipantName(standingsRows[sr2].name);
          var stKey = stName.toLowerCase();
          if (!seenM[stKey]) {
            existingMembers.push({
              name: stName,
              priorPts: standingsRows[sr2].priorPts,
              priorRank: standingsRows[sr2].rank,
              tiebreaker: "—",
              picks: {},
              livePts: 0,
              inProgressPts: 0,
              finalPts: 0
            });
          }
        }
        currentCloud.leaderboard = standingsRows;
        currentCloud.poolMembers = existingMembers;
        var stPatch = {
          leaderboard: standingsRows,
          poolMembers: existingMembers,
          standingsUpdatedAt: new Date().toISOString()
        };
        var thruWk = standingsThroughWeek_(subject, plainBody, msgWeekNum);
        if (thruWk) stPatch.standingsThroughWeek = thruWk;
        var recap = parseWeekRecap_(plainBody);
        if (recap) stPatch.weekRecap = recap;
        // Standings emails report on a finished week; they never change the active week
        // (only a new slate rollover or the commissioner does).
        patchFirebaseNode("", stPatch);
        stats.importedStandings = standingsRows.length;
        botLog_("✓ Pushed " + standingsRows.length + " standings rows & updated poolMembers priorPts in Firebase!");
      }

      // ----------------------------------------------------------------------
      // PIPELINE 2: Check for a New Weekly Game Slate (Google Form / WordPress)
      // IMPORTANT: Before resetting the week, we FIRST run a final ESPN live score &
      // play-by-play sync for the outgoing week, grade all pool members, and snapshot
      // the outgoing week into `weekArchives` & `live_games/week_X_archive`!
      // ----------------------------------------------------------------------
      var isSatOrFriNight = false;
      try {
        var cstDayNow = parseInt(Utilities.formatDate(new Date(), "America/Chicago", "u"), 10);
        if (cstDayNow === 6 || cstDayNow === 5) isSatOrFriNight = true;
      } catch (eDay) {}

      var hasSpreadsheetAtt = attachments.some(function(att) {
        var aName = (att.getName() || "").toLowerCase();
        return aName.indexOf(".xlsx") !== -1 || aName.indexOf(".csv") !== -1 || aName.indexOf(".tsv") !== -1;
      });
      var isSpreadsheetSubject = /spreadsheet|master\s*grid|picks|selections/i.test(subject);

      // ONLY allow Pipeline 2 to archive & reset if from official org, NO spreadsheet attachments, NOT Saturday, and strictly a NEW FUTURE WEEK!
      var formUrl = (isFromOfficialOrg && !hasSpreadsheetAtt && !isSpreadsheetSubject && !isSatOrFriNight) ? extractGoogleFormUrl(htmlBody, plainBody) : null;
      if (formUrl && subject.toLowerCase().indexOf("response") === -1) {
        var scrapedGames = scrapeGoogleFormGames(formUrl);
        if (scrapedGames && scrapedGames.length >= MIN_SLATE_GAMES) {
          var curWkNum = (currentCloud && currentCloud.currentWeek) ? parseInt(currentCloud.currentWeek, 10) : 8;
          var newWkNum = msgWeekNum !== null ? msgWeekNum : (curWkNum + 1);
          // A Week 0-2 slate from July on, while the pool is still on an earlier year, starts a
          // new season. Docs without `season` are the 2026 season.
          var cloudSeason = parseInt(currentCloud && currentCloud.season, 10) || 2026;
          var nowDate = new Date();
          var startsSeason = newWkNum <= 2 && newWkNum < curWkNum && cloudSeason < nowDate.getFullYear() && nowDate.getMonth() >= 6;

          // The games already up are not a new week, whatever the week number says: a re-read email
          // with no week number would otherwise bump the week (and wipe picks) every run.
          var slateKey = function(gs) { return (gs || []).map(function(g) { return String(g.away) + "@" + String(g.home); }).sort().join("|"); };
          var sameSlate = slateKey(scrapedGames) === slateKey(activeGames);
          if (sameSlate) botLog_("ℹ️ Skipping slate reset: these games are already the active slate");
          // NEVER reset picks if newWkNum <= curWkNum (current or past week), except a new season.
          if (!sameSlate && (newWkNum > curWkNum || startsSeason)) {
          var prevWkNum = curWkNum;
          // "Bowl Season Pick Sheet" has no week number: it is the next week, on ESPN's postseason board.
          var isBowlSlate = scrapedGames.some(function(g) { return g.choices; }) || (msgWeekNum === null && /\bbowl\b/i.test(subject));
          var newWkLabel = isBowlSlate ? "Bowl Season" : "Week " + newWkNum;

          // STEP 1 (PRE-RESET): Pull final ESPN scores & play-by-play drives for the outgoing week before resetting!
          var finalOutgoingSync = syncEspnLiveStateToFirestore(true, activeGames, prevWkNum);
          var finalOutgoingScores = (finalOutgoingSync && finalOutgoingSync.gamesMap && Object.keys(finalOutgoingSync.gamesMap).length > 0)
            ? finalOutgoingSync.gamesMap
            : ((currentCloud && currentCloud.liveScores) ? currentCloud.liveScores : {});

          // STEP 2 (PRE-RESET): Archive the outgoing week's games, picks, leaderboard, and final ESPN scores/drives
          var prevArchKey = "week_" + prevWkNum;
          var prevArchive = {
            weekNum: prevWkNum,
            weekLabel: (currentCloud && currentCloud.weekLabel) || ("Week " + prevWkNum),
            archivedAt: new Date().toISOString(),
            games: activeGames,
            michael: (currentCloud && currentCloud.michael) || {},
            kinyion: (currentCloud && currentCloud.kinyion) || {},
            // Copies: STEP 3 clears picks on the live rows, which must not empty the archive (B113).
            watchlist: JSON.parse(JSON.stringify((currentCloud && currentCloud.watchlist) || [])),
            leaderboard: (currentCloud && currentCloud.leaderboard) || [],
            poolMembers: JSON.parse(JSON.stringify((currentCloud && currentCloud.poolMembers) || [])),
            customPicks: weekUserPicks_(prevWkNum), // each player's own app picks (Past weeks)
            liveScores: finalOutgoingScores
          };
          // Its own doc in pickem_v14_archives: in shared_state each week (~170 KB) would push that
          // doc toward Firestore's 1 MiB limit until a commissioner's browser moved it (B118).
          // Only if that write fails is it kept in shared_state, as before.
          var existingArchives = (currentCloud && currentCloud.weekArchives && typeof currentCloud.weekArchives === "object")
            ? currentCloud.weekArchives
            : {};
          var archivedToCollection = patchFirestoreDocUrl(FIRESTORE_BASE_URL + "/pickem_v14_archives/" + prevArchKey, prevArchive);
          if (!archivedToCollection) existingArchives[prevArchKey] = prevArchive;
          botLog_("✓ Archived outgoing Week " + prevWkNum + " final ESPN scores & drives before resetting for " + newWkLabel);

          // STEP 3: Reset pool picks & initialize `live_games/week_state` for the new week
          var resetMembers = (currentCloud && currentCloud.poolMembers && Array.isArray(currentCloud.poolMembers)) ? currentCloud.poolMembers : [];
          for (var rm = 0; rm < resetMembers.length; rm++) {
            delete resetMembers[rm]._picksCleared;
            resetMembers[rm].awaitingSheet = true;
            resetMembers[rm].picks = {};
            resetMembers[rm].livePts = 0;
            resetMembers[rm].inProgressPts = 0;
            resetMembers[rm].finalPts = 0;
          }
          var resetWl = (currentCloud && currentCloud.watchlist && Array.isArray(currentCloud.watchlist)) ? currentCloud.watchlist : [];
          for (var rw = 0; rw < resetWl.length; rw++) {
            resetWl[rw].picks = {};
          }
          var rollPatch = {
            customGames: scrapedGames,
            currentWeek: newWkNum,
            weekLabel: newWkLabel,
            liveScores: {},
            poolMembers: resetMembers,
            watchlist: resetWl,
            deletedPicksByMember: {}, // "picks cleared" flags belong to the outgoing week
            seasonType: isBowlSlate ? 3 : 2, // ESPN: 2 regular season, 3 bowls and playoff (all in its week 1)
            scrapedAt: new Date().toISOString()
          };
          // Last week's tiebreaker id would point at a wrong game; null lets the form job fill it in.
          var tbNew = scrapedGames.filter(function(g) { return g.isTiebreaker; })[0];
          rollPatch.tiebreakerGameId = tbNew ? tbNew.id : null;
          rollPatch.tiebreakerGame = tbNew ? (tbNew.away + " at " + tbNew.home) : null;
          if (!archivedToCollection) rollPatch.weekArchives = existingArchives;
          var seasonSaved = true;
          if (startsSeason) {
            // Last season's weeks move to "s<year>_week_N" history docs; standings start at 0.
            seasonSaved = archiveSeason_(cloudSeason, existingArchives);
            [resetMembers, resetWl].forEach(function(rows) {
              rows.forEach(function(r) { r.priorPts = 0; delete r.priorRank; delete r.rank; });
            });
            Object.assign(rollPatch, { season: nowDate.getFullYear(), weekArchives: {}, leaderboard: [], standingsThroughWeek: null, weekRecap: null, officialSheetSyncedForWeek: null });
          }
          var rolledOver = seasonSaved && patchFirebaseNode("", rollPatch);
          if (!rolledOver) {
            // shared_state still shows the old week: don't advance week_state either, and
            // leave this email unprocessed so the rollover is retried on the next run.
            recordBotError_("Week rollover to " + newWkLabel + " failed to save; will retry");
            keepUnprocessed = true;
          } else {
          try {
            PropertiesService.getScriptProperties().deleteProperty("LAST_LIVE_STATE_HASH");
          } catch (eProp) {}

          activeGames = scrapedGames;
          currentCloud.customGames = scrapedGames;
          currentCloud.currentWeek = newWkNum;
          currentCloud.weekLabel = newWkLabel;
          if (rollPatch.weekArchives) currentCloud.weekArchives = rollPatch.weekArchives;
          if (rollPatch.season) currentCloud.season = rollPatch.season;
          // Immediately seed `live_games/week_state` with the new week's ESPN schedule & initial state
          syncEspnLiveStateToFirestore(true, scrapedGames, newWkNum);
          stats.importedGames = scrapedGames.length;
          botLog_("✓ Pushed " + scrapedGames.length + " new weekly games (" + newWkLabel + "), archived outgoing week, & initialized live_games/week_state!");
          }
          } else {
            botLog_("ℹ️ Skipping slate reset: Week " + newWkNum + " is not greater than active Week " + curWkNum);
          }
        } else {
          // Used to fail silently, so a changed form layout left the old week up with no sign why.
          recordBotError_("Slate email \"" + subject + "\": read " + (scrapedGames ? scrapedGames.length : 0) + " games from its form (need " + MIN_SLATE_GAMES + "); week not reset, will retry");
          keepUnprocessed = true;
        }
      } else if (isFromOfficialOrg && /pick sheet|form/i.test(subject)) {
        botLog_("ℹ️ Not treated as a new slate: " + (isSatOrFriNight ? "slates aren't read on Fri/Sat" : (hasSpreadsheetAtt || isSpreadsheetSubject ? "it looks like a spreadsheet email" : "no Google Form link found")) + " (" + subject + ")");
      }

      // ----------------------------------------------------------------------
      // PIPELINE 3: Check for Master Weekly `.xlsx` or `.csv` Pool Spreadsheet Attachment
      // (e.g., "College Pick'em '26 - Week 7 Spreadsheet" -> "College Pick'em '26 - Week 7.xlsx")
      // ----------------------------------------------------------------------
      // STRICT SPREADSHEET IMPORT: Only from separatedatturf@gmail.com, skip self-generated exports
      if (isFromOfficialOrg) {
        for (var a = 0; a < attachments.length; a++) {
          var att = attachments[a];
          var attName = String(att.getName() || "").toLowerCase();

          // Reject any self-generated app master CSV export (MANDATORY FIX 3)
          if (attName.indexOf("college_pickem_26_") !== -1 || attName.indexOf("_master.csv") !== -1 || attName.indexOf("master_grid") !== -1) {
            botLog_("⏭️ Skipping app self-generated master CSV attachment: " + att.getName());
            continue;
          }

          var isXlsx = attName.indexOf(".xlsx") !== -1;
          var isCsv = attName.indexOf(".csv") !== -1 || attName.indexOf(".tsv") !== -1;
          if (!isXlsx && !isCsv) continue;
          var curWkForSheet = parseInt(currentCloud.currentWeek, 10) || 0;
          if (msgWeekNum && curWkForSheet && msgWeekNum !== curWkForSheet) {
            // A sheet for another week must never be parsed against this week's slate.
            botLog_("⏭️ Skipping " + att.getName() + ": it is for Week " + msgWeekNum + ", active week is " + curWkForSheet);
            continue;
          }
          // An .xlsx can hold several tabs (Picks, Scoreboard, Contestants); take the first that parses.
          var sheetGrids = isXlsx ? extractGridsFromXlsxAttachment(att).map(function(sh) { return sh.grid; })
                                  : [Utilities.parseCsv(att.getDataAsString())];
          var poolResult = null;
          var parsedCount = 0;
          for (var sg = 0; sg < sheetGrids.length; sg++) {
            var tryResult = parsePoolSpreadsheetGrid(sheetGrids[sg], activeGames, currentCloud);
            var tryCount = tryResult ? tryResult.poolMembers.length : 0;
            if (tryCount > parsedCount) { poolResult = tryResult; parsedCount = tryCount; }
            if (tryCount >= 10) break;
          }
          if (parsedCount < 10) {
            recordBotError_("Sheet " + att.getName() + " parsed only " + parsedCount + " members (need 10); not imported");
            continue;
          }
          if (importPoolSheetResult_(poolResult, curWkForSheet || msgWeekNum, att.getName(), currentCloud)) {
            stats.importedPoolMembers = parsedCount;
            botLog_("✓ Imported " + att.getName() + ": " + parsedCount + " pool members merged into Firebase");
          }
        }
      }

      // ----------------------------------------------------------------------
      // PIPELINE 4: Check for Individual Pick Confirmation Emails
      // ----------------------------------------------------------------------
      // Only the pool's own address. Google Forms receipts used to count too, but anyone can
      // build a form that mails a "receipt" here, and the real form never sends one.
      var isReceiptSender = isFromOfficialOrg;
      if (isReceiptSender && activeGames && activeGames.length > 0 && attachments.length === 0) {
        var pickResult = parsePicksFromEmailText(plainBody, activeGames);
        if (pickResult.matchedCount >= minGamesFor_(activeGames)) {
          var targetProfile = detectProfileOwner(subject, plainBody, msg.getFrom(), currentCloud);
          if (targetProfile && receiptIsLate_(msg.getDate(), currentCloud)) {
            // Anyone can make a Google Form that mails a "receipt" here, so one can't move picks
            // once the players themselves are locked.
            botLog_("⏭️ Skipping pick receipt for " + targetProfile + ": it arrived after the deadline.");
          } else if (targetProfile) {
            // Guard: Never overwrite in-app picks if player already has active saved picks in Firestore!
            if (hasActiveInAppPicks_(targetProfile, currentCloud, activeGames)) {
              botLog_("ℹ️ Skipping confirmation email for " + targetProfile + ": player already has active in-app picks in Firestore.");
            } else {
              if (savePicksToTargetProfile(targetProfile, pickResult, currentCloud) === false) {
                keepUnprocessed = true; // retried next run; these picks exist nowhere else
              } else {
                botLog_("✓ Imported " + pickResult.matchedCount + " picks for " + targetProfile);
              }
            }
          } else {
            botLog_("ℹ️ Skipping pick confirmation email from " + msg.getFrom() + " (could not resolve to specific contestant; Michael A protected)");
          }
        }
      }

      if (!keepUnprocessed) {
        processedIds[msgId] = new Date().toISOString().slice(0, 10);
        saveProcessedIds_(props, processedIds);
      }
    }
  }

  return stats;
}

// Saved after every message, so a run killed by the 6-minute limit doesn't redo
// (and re-write) everything next time. Keeps the newest 150 IDs (~5 KB, under 9 KB).
function saveProcessedIds_(props, processedIds) {
  var keys = Object.keys(processedIds);
  if (keys.length > 150) {
    var keep = {};
    keys.slice(keys.length - 150).forEach(function(k) { keep[k] = processedIds[k]; });
    keys.slice(0, keys.length - 150).forEach(function(k) { delete processedIds[k]; });
    Object.assign(processedIds, keep);
  }
  props.setProperty("PROCESSED_MSG_IDS", JSON.stringify(processedIds));
}

// Reads one document by path (e.g. "pickem_v14_users/michael"). Returns null if
// missing or unreadable.
// ifUnreadable: returned when the read failed, so a caller can tell that from a doc that isn't there.
function fetchFirestoreDoc_(docPath, ifUnreadable) {
  var failed = ifUnreadable === undefined ? null : ifUnreadable;
  try {
    var res = UrlFetchApp.fetch(FIRESTORE_BASE_URL + "/" + docPath, { muteHttpExceptions: true, headers: firestoreAuthHeaders_() });
    if (res.getResponseCode() === 404) return null;
    if (res.getResponseCode() !== 200) return failed;
    var json = JSON.parse(res.getContentText());
    return json && json.fields ? fromFirestoreValue({ mapValue: { fields: json.fields } }) : null;
  } catch (e) {
    return failed;
  }
}

// True if an email dated `when` came after this week's pick deadline (the one the app's rules
// enforce, in pickem_v14/kickoff_locks). No deadline for this week yet means not late.
function receiptIsLate_(when, currentCloud) {
  var locks = fetchFirestoreDoc_("pickem_v14/kickoff_locks", { unreadable: true });
  if (!locks) return false;
  if (locks.unreadable) return true; // can't tell: don't let it through
  if (String(locks.week) !== String(currentCloud && currentCloud.currentWeek) || !locks.deadlineAt) return false;
  return new Date(when).getTime() >= new Date(locks.deadlineAt).getTime();
}

// True if this player already saved picks in the app this week, in which case a
// Google Form confirmation email must not overwrite them. Only picks for this week's games
// count: leftover keys from older weeks used to block every confirmation.
function hasActiveInAppPicks_(targetProfile, currentCloud, activeGames) {
  var need = Math.min(15, (activeGames || []).length) || 15;
  var hiddenKey = hiddenProfileForTarget_(targetProfile, currentCloud);
  if (hiddenKey) {
    // The private doc is the only copy of these picks: if it can't be read, assume they're there.
    var hiddenDoc = fetchFirestoreDoc_("pickem_v14_private_picks/" + encodeURIComponent(hiddenKey), { unreadable: true });
    if (hiddenDoc && hiddenDoc.unreadable) return true;
    return !!(hiddenDoc && countSlatePicks_(hiddenDoc.picks, activeGames) >= need);
  }
  if (targetProfile.indexOf("pm:") === 0) {
    var nameLow = standardizeBotParticipantName(targetProfile.slice(3)).toLowerCase();
    var pms = (currentCloud && Array.isArray(currentCloud.poolMembers)) ? currentCloud.poolMembers : [];
    for (var i = 0; i < pms.length; i++) {
      if (standardizeBotParticipantName(pms[i].name).toLowerCase() === nameLow) {
        return countSlatePicks_(pms[i].picks, activeGames) >= need;
      }
    }
    return false;
  }
  var userDoc = fetchFirestoreDoc_("pickem_v14_users/" + encodeURIComponent(targetProfile));
  return !!(userDoc && countSlatePicks_(userDoc.picks, activeGames) >= need);
}

// A sheet with no points column parses as everyone on 0, which must not wipe the standings. One
// player on 0 among real totals is a genuine correction and goes through.
function keepRealLeaderboard_(incoming, current) {
  var hasPoints = function(rows) {
    return (rows || []).some(function(r) { return r && parseFloat(r.priorPts) > 0; });
  };
  return !hasPoints(incoming) && hasPoints(current) ? current : incoming;
}

// Picks that name a team in this week's game with that id.
function countSlatePicks_(picks, activeGames) {
  if (!picks || !activeGames) return 0;
  var n = 0;
  for (var i = 0; i < activeGames.length; i++) {
    var g = activeGames[i];
    var v = picks[g.id] || picks[String(g.id)];
    if (!v) continue;
    var k = normalizeBotTeamKey(v);
    if (k && (k === normalizeBotTeamKey(g.away) || k === normalizeBotTeamKey(g.home))) n++;
  }
  return n;
}

// Removes a player's "picks cleared" flag. The app keys Kinyon C as "kinyion c" (its older
// spelling), so both spellings are cleared for him.
function dropClearedFlag_(delMap, name) {
  var low = standardizeBotParticipantName(name).toLowerCase();
  delete delMap[low];
  if (low === "kinyon c") delete delMap["kinyion c"];
}

// Merges a parsed official sheet into shared_state.poolMembers: members in the sheet get
// the sheet's picks/tiebreaker; members NOT in the sheet are kept as they are (never dropped).
function importPoolSheetResult_(poolResult, sheetWkNum, fileName, currentCloud) {
  var existing = (currentCloud && Array.isArray(currentCloud.poolMembers)) ? currentCloud.poolMembers.slice() : [];
  var indexByName = {};
  for (var i = 0; i < existing.length; i++) {
    indexByName[standardizeBotParticipantName(existing[i].name).toLowerCase()] = i;
  }
  for (var j = 0; j < poolResult.poolMembers.length; j++) {
    var pm = poolResult.poolMembers[j];
    var key = pm.name.toLowerCase();
    if (indexByName[key] === undefined) {
      indexByName[key] = existing.length;
      existing.push(pm);
      continue;
    }
    var cur = existing[indexByName[key]];
    var merged = Object.assign({}, cur);
    delete merged._picksCleared; // the sheet's picks replace an earlier clear
    merged.picks = Object.assign({}, cur.picks || {}, pm.picks);
    if (pm.tiebreaker && pm.tiebreaker !== "—") merged.tiebreaker = pm.tiebreaker;
    if (pm.priorPts) merged.priorPts = pm.priorPts;
    merged.awaitingSheet = false;
    existing[indexByName[key]] = merged;
  }

  var clearedDelMap = (currentCloud && currentCloud.deletedPicksByMember) ? Object.assign({}, currentCloud.deletedPicksByMember) : {};
  poolResult.poolMembers.forEach(function(pm) {
    dropClearedFlag_(clearedDelMap, pm.name);
  });
  var nowIso = new Date().toISOString();
  var ok = patchFirebaseNode("", {
    poolMembers: existing,
    leaderboard: keepRealLeaderboard_(poolResult.leaderboard, currentCloud && currentCloud.leaderboard),
    michael: poolResult.michael,
    kinyion: poolResult.kinyion,
    watchlist: poolResult.watchlist,
    officialSheetSyncedForWeek: sheetWkNum,
    lastScrapedFile: fileName,
    deletedPicksByMember: clearedDelMap,
    updatedAt: nowIso
  });
  if (!ok) return false;
  currentCloud.poolMembers = existing;
  currentCloud.officialSheetSyncedForWeek = sheetWkNum;
  if (poolResult.michael && poolResult.michael.picks) {
    patchFirestoreUserDoc("michael", { profileKey: "michael", displayName: "Michael A", linkedMemberName: "Michael A", picks: poolResult.michael.picks, tiebreaker: poolResult.michael.tiebreaker || "28-24", updatedAt: nowIso });
  }
  if (poolResult.kinyion && poolResult.kinyion.picks) {
    patchFirestoreUserDoc("kinyion", { profileKey: "kinyion", displayName: "Kinyon C", linkedMemberName: "Kinyon C", picks: poolResult.kinyion.picks, tiebreaker: poolResult.kinyion.tiebreaker || "31-24", updatedAt: nowIso });
  }
  return true;
}

// ============================================================================
// NATIVE ZERO-CONFIG .XLSX ATTACHMENT PARSER (Unzips XML directly in memory)
// ============================================================================
// Returns every worksheet of the workbook as { name, grid }, the one most likely to hold the
// picks first: a sheet named like "Picks", then the rest by size. Sheet size alone is not a safe
// signal (a Scoreboard tab full of formulas can outweigh the Picks tab), so callers try each
// grid in order and keep the first that parses.
function extractGridsFromXlsxAttachment(att) {
  try {
    var zipBlob = att.copyBlob().setContentType("application/zip");
    var files = Utilities.unzip(zipBlob);
    var sharedStringsXml = null;
    var workbookXml = null;
    var relsXml = null;
    var candidateSheets = [];

    for (var i = 0; i < files.length; i++) {
      var fname = (files[i].getName() || "").toLowerCase();
      if (fname === "xl/sharedstrings.xml") {
        sharedStringsXml = files[i].getDataAsString();
      } else if (fname === "xl/workbook.xml") {
        workbookXml = files[i].getDataAsString();
      } else if (fname === "xl/_rels/workbook.xml.rels") {
        relsXml = files[i].getDataAsString();
      } else if (fname.indexOf("xl/worksheets/") === 0 && fname.indexOf(".xml") !== -1 && fname.indexOf("_rels") === -1) {
        var str = files[i].getDataAsString();
        candidateSheets.push({ file: fname, name: "", xml: str, len: str.length });
      }
    }
    if (candidateSheets.length === 0) return [];

    // Tab names: workbook.xml lists <sheet name=".." r:id=".."/>, the rels map r:id -> worksheets/sheetN.xml.
    var targetById = {};
    (relsXml ? relsXml.match(/<Relationship\b[^>]*>/g) || [] : []).forEach(function(tag) {
      var id = (tag.match(/\bId="([^"]+)"/) || [])[1];
      var target = (tag.match(/\bTarget="([^"]+)"/) || [])[1];
      if (id && target) targetById[id] = "xl/" + target.replace(/^\/?(xl\/)?/, "").toLowerCase();
    });
    var nameByFile = {};
    (workbookXml ? workbookXml.match(/<sheet\b[^>]*>/g) || [] : []).forEach(function(tag) {
      var nm = (tag.match(/\bname="([^"]*)"/) || [])[1];
      var rid = (tag.match(/\br:id="([^"]+)"/) || [])[1];
      if (nm && rid && targetById[rid]) nameByFile[targetById[rid]] = decodeXmlEntities(nm);
    });
    candidateSheets.forEach(function(sh) { sh.name = nameByFile[sh.file] || sh.file; });

    candidateSheets.sort(function(a, b) {
      var ap = /pick/i.test(a.name) ? 1 : 0;
      var bp = /pick/i.test(b.name) ? 1 : 0;
      if (ap !== bp) return bp - ap;
      return b.len - a.len;
    });

    var sharedStrings = [];
    if (sharedStringsXml) {
      var ssMatches = sharedStringsXml.match(/<si[\s>][\s\S]*?<\/si>/g) || [];
      for (var s = 0; s < ssMatches.length; s++) {
        var tParts = ssMatches[s].match(/<t[^>]*>([\s\S]*?)<\/t>/g) || [];
        var combinedStr = "";
        for (var tp = 0; tp < tParts.length; tp++) {
          combinedStr += tParts[tp].replace(/<[^>]+>/g, "");
        }
        sharedStrings.push(decodeXmlEntities(combinedStr));
      }
    }

    return candidateSheets.map(function(sh) {
      return { name: sh.name, grid: xlsxSheetXmlToGrid_(sh.xml, sharedStrings) };
    });
  } catch (e) {
    botLog_("XLSX unzip parse error: " + e.message);
    return [];
  }
}

// Kept for callers that want one grid: the most likely picks sheet.
function extractGridFromXlsxAttachment(att) {
  var sheets = extractGridsFromXlsxAttachment(att);
  return sheets.length ? sheets[0].grid : [];
}

function xlsxSheetXmlToGrid_(sheetXml, sharedStrings) {
  var grid = [];
  var rowMatches = sheetXml.match(/<row[\s>][\s\S]*?<\/row>/g) || [];
  for (var r = 0; r < rowMatches.length; r++) {
    var rowXml = rowMatches[r];
    var cellMatches = rowXml.match(/<c[\s>][\s\S]*?(?:<\/c>|\/>)/g) || [];
    var rowArr = [];
    for (var c = 0; c < cellMatches.length; c++) {
      var cXml = cellMatches[c];
      var refMatch = cXml.match(/\br="([A-Z]+)\d+"/);
      var colIdx = refMatch ? colLettersToIndex(refMatch[1]) : c;
      var typeMatch = cXml.match(/\bt="([^"]+)"/);
      var cType = typeMatch ? typeMatch[1] : "";
      var vMatch = cXml.match(/<v>([\s\S]*?)<\/v>/);
      var val = "";
      if (cType === "s" && vMatch) {
        var idx = parseInt(vMatch[1], 10);
        val = sharedStrings[idx] !== undefined ? sharedStrings[idx] : "";
      } else if (cType === "inlineStr") {
        var isMatch = cXml.match(/<t[^>]*>([\s\S]*?)<\/t>/);
        val = isMatch ? decodeXmlEntities(isMatch[1]) : "";
      } else if (vMatch) {
        val = decodeXmlEntities(vMatch[1]);
      }
      while (rowArr.length <= colIdx) rowArr.push("");
      rowArr[colIdx] = String(val).trim();
    }
    if (rowArr.length > 0) grid.push(rowArr);
  }
  return grid;
}

function colLettersToIndex(letters) {
  var num = 0;
  for (var i = 0; i < letters.length; i++) {
    num = num * 26 + (letters.charCodeAt(i) - 64);
  }
  return num - 1;
}

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function standardizeBotParticipantName(rawName) {
  var clean = String(rawName || "").replace(/\s+/g, " ").trim().replace(/\.$/, "");
  var low = clean.toLowerCase().replace(/[^a-z0-9 ]/g, "").trim();
  if (low === "michael" || low === "michael a" || low.indexOf("michael adams") === 0) return "Michael A";
  if (low === "kinyon" || low === "kinyon c" || low === "kinyion" || low === "kinyion c" || low.indexOf("kinyon") === 0 || low.indexOf("kinyion") === 0 || low.indexOf("kenyon") === 0) return "Kinyon C";
  return clean;
}

var BOT_TEAM_ALIASES = {
  "miamifl": "miami", "miamiflorida": "miami", "theu": "miami",
  "pitt": "pittsburgh",
  "unc": "northcarolina",
  "southerncalifornia": "usc", "southerncal": "usc",
  "byu": "byu",
  "lsu": "lsu",
  "tcu": "tcu",
  "smu": "smu",
  "texasam": "texasam", "tamu": "texasam", "am": "texasam", "taam": "texasam", "tam": "texasam",
  "vandy": "vanderbilt", "van": "vanderbilt",
  "cal": "california", "calberkeley": "california",
  "bama": "alabama", "ala": "alabama",
  "uga": "georgia",
  "cincy": "cincinnati", "cin": "cincinnati",
  "clem": "clemson",
  "kent": "kentucky", "uk": "kentucky",
  "hou": "houston", "uh": "houston",
  "utes": "utah",
  "missst": "mississippistate", "msst": "mississippistate", "missstate": "mississippistate",
  "scar": "southcarolina", "sc": "southcarolina", "socar": "southcarolina",
  "vatech": "virginiatech", "vt": "virginiatech", "vtech": "virginiatech",
  "gatech": "georgiatech", "gt": "georgiatech",
  "kstate": "kansasstate", "ksu": "kansasstate",
  "oklast": "oklahomastate", "okst": "oklahomastate", "okstate": "oklahomastate",
  "michst": "michiganstate", "msu": "michiganstate",
  "arizst": "arizonastate", "asu": "arizonastate",
  "iowast": "iowastate", "isu": "iowastate",
  "nwest": "northwestern", "nw": "northwestern", "nu": "northwestern",
  "ttech": "texastech", "ttu": "texastech",
  "colo": "colorado",
  "okla": "oklahoma", "ou": "oklahoma",
  "mich": "michigan",
  "wisc": "wisconsin", "wis": "wisconsin",
  "syr": "syracuse",
  "minn": "minnesota",
  "illini": "illinois",
  "bc": "bostoncollege",
  "wvu": "westvirginia", "wva": "westvirginia"
};

function normalizeBotKey(str) {
  var raw = String(str || "");
  if (!raw) return "";
  var s = raw.toLowerCase()
    .replace(/#\d+\s*/g, "")
    .replace(/&/g, "")
    .replace(/\buniv(ersity)?( of)?\b/g, "")
    .replace(/\bst\.?(?=\s|\)|$)/g, "state")
    .replace(/[^a-z0-9]/g, "")
    .trim();
  return BOT_TEAM_ALIASES[s] || s;
}

function isFakeContestantName(name) {
  if (!name) return true;
  var low = String(name).trim().toLowerCase();
  return (
    low === "dates" || low === "channel" || low === "time" || low.indexOf("time") === 0 ||
    low.indexOf("college") === 0 || low === "name" || low === "player" || low === "contestants" ||
    low === "scoreboard" || low === "total" || low === "points" || low === "tie-brkr" ||
    low === "weekly" || low === "game" || low === "point" || low === "winners" || low === "value" ||
    low === "how to score" || /^\d+$/.test(low)
  );
}

function isSafeBotTeamSubstrMatch(hayNorm, needleNorm) {
  if (!hayNorm || !needleNorm) return false;
  if (hayNorm === needleNorm) return true;
  if (needleNorm.length < 4 || hayNorm.length < 4) return false;
  var idx = hayNorm.indexOf(needleNorm);
  if (idx === -1) return false;
  var prefix = hayNorm.slice(0, idx);
  var suffix = hayNorm.slice(idx + needleNorm.length);
  var blockedPrefixes = /(west|south|north|east|central|middle|coastal|western|eastern|northern|southern)$/;
  var blockedSuffixes = /^(state|st|tech|am|at|oh|ohio|fl|christian|southern|northern|eastern|western|central|international|atlantic|college|elpaso|sanantonio)/;
  if (prefix && blockedPrefixes.test(prefix)) return false;
  if (suffix && blockedSuffixes.test(suffix)) return false;
  // Whole team names that end in another team's name: Arkansas/Kansas, Sam Houston/Houston.
  if (prefix === "ar" || prefix === "sam") return false;
  return true;
}

function resolveBotSheetTeam(cellVal, g) {
  if (!cellVal || !g) return null;
  var norm = normalizeBotKey(cellVal);
  if (!norm) return null;
  if (g.choices) {
    var hit = g.choices.filter(function(c) { return norm === normalizeBotKey(c.code) || norm === normalizeBotKey(c.team); });
    if (hit.length === 1) return hit[0].team;
  }
  var aKey = normalizeBotKey(g.away);
  var hKey = normalizeBotKey(g.home);
  var aCode = normalizeBotKey(g.awayCode);
  var hCode = normalizeBotKey(g.homeCode);
  if (norm === aKey || norm === aCode) return g.away;
  if (norm === hKey || norm === hCode) return g.home;
  // Partial matches must not cross into a different school: "Michigan" is not
  // "Michigan State", "Texas" is not "Texas Tech" (isSafeBotTeamSubstrMatch blocks those).
  var matchAway = isSafeBotTeamSubstrMatch(aKey, norm) || isSafeBotTeamSubstrMatch(norm, aKey) || isSafeBotTeamSubstrMatch(aCode, norm);
  var matchHome = isSafeBotTeamSubstrMatch(hKey, norm) || isSafeBotTeamSubstrMatch(norm, hKey) || isSafeBotTeamSubstrMatch(hCode, norm);
  if (matchAway && !matchHome) return g.away;
  if (matchHome && !matchAway) return g.home;
  return null;
}

// A column header like "Arizona @ Texas Tech" / "SMU at Syracuse" / "Iowa vs Wisconsin"
// names both teams of one game; plain resolveBotSheetTeam rejects it as ambiguous.
function headerMatchesGame_(hCell, g) {
  var parts = String(hCell || "").split(/\s+(?:@|at|vs\.?|v\.?)\s+|\s*@\s*/i);
  if (parts.length !== 2) return false;
  var left = resolveBotSheetTeam(parts[0], g);
  var right = resolveBotSheetTeam(parts[1], g);
  return !!(left && right && left !== right);
}

function parsePoolSpreadsheetGrid(grid, gamesList, currentCloud) {
  if (!grid || !grid.length || !gamesList || !gamesList.length) return null;
  var numGames = gamesList.length;
  var poolMembers = [];

  // STEP 1: Scan first 6 rows to locate header row and map columns to games if available
  var colToGameId = {};
  var nameCol = 0;
  var priorPtsCol = -1;
  var tbCol = -1;

  for (var hRowIdx = 0; hRowIdx < Math.min(6, grid.length); hRowIdx++) {
    var hRow = grid[hRowIdx];
    if (!hRow || hRow.length < 5) continue;
    for (var c = 0; c < hRow.length; c++) {
      var hCell = String(hRow[c] || "").trim();
      var hLow = hCell.toLowerCase();
      if (hLow.indexOf("contestant") !== -1 || hLow === "name" || hLow === "player" || hLow === "member") {
        nameCol = c;
      } else if (priorPtsCol === -1 && (hLow.indexOf("prior") !== -1 || hLow.indexOf("season") !== -1 || hLow === "pts" || hLow === "total" || hLow === "points")) {
        priorPtsCol = c;
      } else if (tbCol === -1 && (hLow.indexOf("tie") !== -1 || hLow === "tb" || hLow.indexOf("score") !== -1 || hLow.indexOf("tie-brkr") !== -1 || hLow.indexOf("om / tex") !== -1)) {
        tbCol = c;
      } else {
        // Test if header matches a game (each game claims one column: a "Tenn" pick in the
        // Cotton Bowl column must not map to the Iowa/Tennessee game a second time)
        for (var gi = 0; gi < gamesList.length; gi++) {
          var gObj = gamesList[gi];
          if (colToGameId[c] !== undefined) continue;
          if (Object.keys(colToGameId).some(function(k) { return colToGameId[k] === gObj.id; })) continue;
          if (headerMatchesGame_(hCell, gObj) || resolveBotSheetTeam(hCell, gObj)) {
            colToGameId[c] = gObj.id;
            break;
          }
        }
      }
    }
  }

  // If column headers didn't match at least 15 games, fall back to sequential columns 1..numGames
  if (Object.keys(colToGameId).length < minGamesFor_(gamesList)) {
    for (var gSeq = 1; gSeq <= numGames; gSeq++) {
      colToGameId[gSeq] = gSeq;
    }
  } else {
    // Games no header matched (bracket columns read "Quarter / Final") take their slate column
    // when it is free: column N is game N on the commissioner's sheet.
    var mappedIds = {};
    Object.keys(colToGameId).forEach(function(k) { mappedIds[colToGameId[k]] = true; });
    gamesList.forEach(function(gm, idx) {
      if (!mappedIds[gm.id] && colToGameId[idx + 1] === undefined && idx + 1 !== nameCol && idx + 1 !== priorPtsCol && idx + 1 !== tbCol) colToGameId[idx + 1] = gm.id;
    });
  }

  // STEP 2: Process contestant rows
  var seenNames = {};
  for (var r = 0; r < grid.length; r++) {
    var row = grid[r];
    if (!row || row.length < 5) continue;

    var rawName = String(row[nameCol] || row[0] || "").trim();
    if (!rawName || isFakeContestantName(rawName)) continue;
    var lowName = rawName.toLowerCase();
    if (seenNames[lowName]) continue;

    // Reject header-like row numbers (e.g., "1", "2") if next cell is a name
    if (/^\d{1,3}$/.test(rawName) && row[nameCol + 1] && /[a-zA-Z]/.test(row[nameCol + 1])) {
      rawName = String(row[nameCol + 1]).trim();
      lowName = rawName.toLowerCase();
      if (seenNames[lowName] || isFakeContestantName(rawName)) continue;
    }

    var picksMap = {};
    var matchedGames = 0;

    // A. Use mapped columns first
    for (var colIdx in colToGameId) {
      var gid = colToGameId[colIdx];
      var gObj2 = null;
      for (var gg = 0; gg < gamesList.length; gg++) {
        if (gamesList[gg].id === gid) { gObj2 = gamesList[gg]; break; }
      }
      if (gObj2) {
        var cellVal = row[parseInt(colIdx, 10)];
        var picked = resolveBotSheetTeam(cellVal, gObj2);
        if (picked) {
          picksMap[gid] = picked;
          matchedGames++;
        }
      }
    }

    // B. If mapped columns found fewer than 15 picks, scan sequentially (column 1..numGames)
    if (matchedGames < minGamesFor_(gamesList)) {
      for (var gIdx = 0; gIdx < numGames; gIdx++) {
        var gm = gamesList[gIdx];
        if (picksMap[gm.id]) continue;
        var cellStr = row[gIdx + 1];
        var resolvedTeam = resolveBotSheetTeam(cellStr, gm);
        if (resolvedTeam) {
          picksMap[gm.id] = resolvedTeam;
          matchedGames++;
        }
      }
    }

    // C. If still under threshold, scan all remaining cells in the row against all games
    if (matchedGames < minGamesFor_(gamesList)) {
      for (var c2 = 0; c2 < row.length; c2++) {
        if (c2 === nameCol || c2 === priorPtsCol || c2 === tbCol) continue;
        var cVal = row[c2];
        if (!cVal || /^\d+\.?\d*$/.test(cVal) || /^\d+-\d+$/.test(cVal)) continue;
        for (var g3 = 0; g3 < gamesList.length; g3++) {
          var gm3 = gamesList[g3];
          if (picksMap[gm3.id]) continue;
          var rTeam = resolveBotSheetTeam(cVal, gm3);
          if (rTeam) {
            picksMap[gm3.id] = rTeam;
            matchedGames++;
            break;
          }
        }
      }
    }

    // Skip formula/zero grid rows (e.g. secondary scoring table with 0s)
    if (matchedGames === 0 || matchedGames < Math.floor(numGames * 0.4)) continue;
    seenNames[lowName] = true;

    // Only a plain number counts as points (parseFloat("28-24") would read a tiebreaker as 28).
    var isPtsCell = function(v) { return v !== undefined && v !== null && /^\d+(\.\d+)?$/.test(String(v).trim()); };
    var priorPts = 0;
    if (priorPtsCol !== -1 && isPtsCell(row[priorPtsCol])) {
      priorPts = parseFloat(row[priorPtsCol]) || 0;
    } else if (isPtsCell(row[36])) {
      priorPts = parseFloat(row[36]) || 0;
    } else if (isPtsCell(row[numGames + 1])) {
      priorPts = parseFloat(row[numGames + 1]) || 0;
    }

    var tbRaw = "";
    if (tbCol !== -1 && row[tbCol]) {
      tbRaw = String(row[tbCol]).trim();
    } else if (row[37] && /^\d{1,2}\s*-\s*\d{1,2}$/.test(String(row[37]).trim())) {
      tbRaw = String(row[37]).trim();
    } else if (row[numGames + 2]) {
      tbRaw = String(row[numGames + 2]).trim();
    }
    // Scan for tiebreaker pattern "XX-YY" if missing
    if (!tbRaw || tbRaw === "—") {
      for (var tc = 0; tc < row.length; tc++) {
        if (/^\d{1,2}\s*-\s*\d{1,2}$/.test(String(row[tc] || "").trim())) {
          tbRaw = String(row[tc]).trim();
          break;
        }
      }
    }

    var stdName = standardizeBotParticipantName(rawName);

    poolMembers.push({
      name: stdName,
      priorPts: priorPts,
      tiebreaker: tbRaw || "—",
      picks: picksMap,
      livePts: 0,
      inProgressPts: 0,
      finalPts: 0
    });
  }

  if (poolMembers.length === 0) return null;

  // Build sorted leaderboard from priorPts
  var sorted = poolMembers.slice().sort(function(a, b) {
    if (b.priorPts !== a.priorPts) return b.priorPts - a.priorPts;
    return a.name.localeCompare(b.name);
  });

  var leaderboard = [];
  var prevPts = null, prevRank = 1;
  for (var i = 0; i < sorted.length; i++) {
    var p = sorted[i];
    var rkStr = "";
    if (p.priorPts === prevPts) {
      rkStr = "T-" + prevRank;
    } else {
      var hasTie = (i + 1 < sorted.length && sorted[i + 1].priorPts === p.priorPts);
      prevRank = i + 1;
      prevPts = p.priorPts;
      rkStr = hasTie ? ("T-" + prevRank) : String(prevRank);
    }
    leaderboard.push({
      rank: rkStr,
      name: p.name,
      priorPts: p.priorPts,
      note: p.name === "Michael A" ? "Active Profile (You)" : (p.name === "Kinyon C" ? "Active Profile (H2H)" : "Pool Member")
    });
  }

  var michaelObj = (currentCloud && currentCloud.michael) ? currentCloud.michael : { picks: {}, tiebreaker: "28-24", target: 20 };
  var kinyionObj = (currentCloud && currentCloud.kinyion) ? currentCloud.kinyion : { picks: {}, tiebreaker: "31-24", target: 20 };

  for (var j = 0; j < poolMembers.length; j++) {
    if (poolMembers[j].name === "Michael A") {
      if (Object.keys(poolMembers[j].picks).length > 0) {
        michaelObj.picks = poolMembers[j].picks;
      } else if (michaelObj.picks && Object.keys(michaelObj.picks).length > 0) {
        // Restore Michael A's picks from cloud if sheet had empty picks!
        poolMembers[j].picks = michaelObj.picks;
      }
      if (poolMembers[j].tiebreaker && poolMembers[j].tiebreaker !== "—") michaelObj.tiebreaker = poolMembers[j].tiebreaker;
    } else if (poolMembers[j].name === "Kinyon C") {
      if (Object.keys(poolMembers[j].picks).length > 0) {
        kinyionObj.picks = poolMembers[j].picks;
      } else if (kinyionObj.picks && Object.keys(kinyionObj.picks).length > 0) {
        poolMembers[j].picks = kinyionObj.picks;
      }
      if (poolMembers[j].tiebreaker && poolMembers[j].tiebreaker !== "—") kinyionObj.tiebreaker = poolMembers[j].tiebreaker;
    }
  }

  // Auto-populate Watchlist with Top 3 Pool Leaders (excluding Michael & Kinyon)
  var topRivals = [];
  for (var k = 0; k < sorted.length && topRivals.length < 3; k++) {
    if (sorted[k].name !== "Michael A" && sorted[k].name !== "Kinyon C") {
      topRivals.push({
        id: "w" + (topRivals.length + 1),
        name: sorted[k].name,
        rank: leaderboard[k].rank,
        priorPts: sorted[k].priorPts,
        picks: sorted[k].picks
      });
    }
  }

  return {
    poolMembers: poolMembers,
    leaderboard: leaderboard,
    michael: michaelObj,
    kinyion: kinyionObj,
    watchlist: topRivals
  };
}

// ============================================================================
// HELPER 1: Extract Google Form URL from Email or Linked WordPress Post
// ============================================================================
// A new slate needs this many games read from its form (Championship Week has 10).
var MIN_SLATE_GAMES = 5;
// Picks a receipt or spreadsheet row must match: 15, or every game on a smaller slate.
function minGamesFor_(games) {
  return Math.max(1, Math.min(15, (games || []).length));
}

function extractGoogleFormUrl(htmlBody, plainBody) {
  var combined = htmlBody + "\n" + plainBody;
  var directForm = combined.match(/https:\/\/docs\.google\.com\/forms\/d\/e\/[^"'\s<>]+/i);
  if (directForm) return directForm[0].replace(/&amp;/g, "&");

  var wpMatch = combined.match(/https:\/\/[a-z0-9.-]*separatedatturf[a-z0-9.-]*\/[^"'\s<>]+/i);
  if (wpMatch) {
    try {
      var wpHtml = UrlFetchApp.fetch(wpMatch[0], { muteHttpExceptions: true }).getContentText();
      var embedded = wpHtml.match(/https:\/\/docs\.google\.com\/forms\/d\/e\/[^"'\s<>]+/i);
      if (embedded) return embedded[0].replace(/&amp;/g, "&");
    } catch (e) {}
  }
  return null;
}

// ============================================================================
// HELPER 2: Scrape 26 Games & Spreads from Google Form `FB_PUBLIC_LOAD_DATA_`
// ============================================================================
function scrapeGoogleFormGames(formUrl) {
  try {
    var cleanUrl = formUrl.replace(/\/viewResponse.*$/i, "/viewform");
    var html = UrlFetchApp.fetch(cleanUrl, { muteHttpExceptions: true }).getContentText();
    var match = html.match(/var\s+FB_PUBLIC_LOAD_DATA_\s*=\s*(\[\s*null[\s\S]*?\]);\s*<\/script>/);
    if (!match || !match[1]) return [];

    var data = JSON.parse(match[1]);
    var questions = (data[1] && data[1][1]) ? data[1][1] : [];
    var games = [];
    var tbTitle = "";

    // One form question = one game: title "Away 6-1\nat Home 6-1 (-3.5)" (or "vs." for a
    // neutral site) and two answer choices that are the pool's team codes ("Arizona", "TTech").
    for (var i = 0; i < questions.length; i++) {
      var qTitle = questions[i][1] ? String(questions[i][1]).trim() : "";
      if (/pick the score|tie-?breaker/i.test(qTitle)) { tbTitle = qTitle; continue; }
      var titleLines = qTitle.split(/\r?\n/).map(function(l) { return l.trim(); }).filter(Boolean);
      if (titleLines.length < 2) continue;
      var parsed = buildGamesArrayFromLines(titleLines);
      var choices = (questions[i][4] && questions[i][4][0] && questions[i][4][0][1]) || [];
      if (choices.length > 2) {
        var cg = buildChoiceGame_(titleLines, questions[i][2] ? String(questions[i][2]).trim() : "", choices, games);
        if (cg) { cg.id = games.length + 1; cg.rationale = "Auto-Scraped by Gmail Bot (Row #" + cg.id + ")"; games.push(cg); }
        continue;
      }
      if (parsed.length !== 1 && choices.length === 2) { // a game question always has two team choices
        // Newer layout: "[Rivalry name]\n(7-4) Away\n(9-2) #13 Home (-5.5)", kickoff in the description
        var pair = titleLines.slice(-2);
        if (!/^(?:at|vs\.?)\s+/i.test(pair[1])) pair[1] = "at " + pair[1];
        var desc = normalizeFormKick_(questions[i][2] ? String(questions[i][2]).trim() : "");
        parsed = buildGamesArrayFromLines(desc ? pair.concat([desc]) : pair);
      }
      if (parsed.length !== 1) continue;
      var game = parsed[0];
      game.id = games.length + 1;
      game.rationale = "Auto-Scraped by Gmail Bot (Row #" + game.id + ")";
      if (choices.length === 2 && choices[0][0] && choices[1][0]) {
        game.awayCode = String(choices[0][0]).trim();
        game.homeCode = String(choices[1][0]).trim();
      }
      var label = formRoundLabel_(titleLines);
      if (label) game.bowl = label;
      var mult = formMultiplier_(qTitle);
      if (mult > 1) { game.mult = mult; game.awayPts *= mult; game.homePts *= mult; }
      games.push(game);
    }
    markFormTiebreaker_(tbTitle, games);
    return games;
  } catch (e) {
    botLog_("Form scrape error: " + e.message);
    return [];
  }
}

// "** Double Point Value **" -> 2, "*** Triple ... ***" -> 3, "**** 4x Point Value ****" -> 4.
function formMultiplier_(title) {
  var t = String(title || "");
  if (/\b4x\b|quadruple/i.test(t)) return 4;
  if (/\b3x\b|triple/i.test(t)) return 3;
  if (/\b2x\b|double/i.test(t)) return 2;
  return 1;
}

// The bowl or playoff round a question names: "Gasparilla Bowl", "Fiesta Bowl" (from
// "Quarterfinal - Fiesta Bowl"), "National Championship", "CFP First Round". Null for a plain matchup.
function formRoundLabel_(titleLines) {
  for (var i = 0; i < titleLines.length; i++) {
    var l = titleLines[i];
    if (/college football playoff/i.test(l)) continue;
    var dash = l.match(/^(?:quarterfinal|semifinal)s?\s*[-–:]\s*(.+)$/i);
    if (dash) return dash[1].trim();
    if (/^first round$/i.test(l)) return "CFP First Round";
    if (/national championship/i.test(l)) return "National Championship";
    if (/\b(bowl|classic)\b/i.test(l) && !/\d/.test(l) && !/your\b/i.test(l)) return l;
  }
  return null;
}

// A playoff question with more than two answers (Bowl Season 2026: quarterfinals 3, semifinals 6,
// the title game 8). Picks must follow your own bracket, so each side of the game is a slot:
// the winner of an earlier slate game ({ feed: id }) or a seeded team ({ team, code }).
// Until every slot is known the game is bracketOpen: the bot fills in the real teams as earlier
// games go final (settleBracketGames_), and nothing matches it to an ESPN event before that.
function buildChoiceGame_(titleLines, desc, opts, games) {
  var codes = opts.map(function(o) { return String(o[0] || "").trim(); }).filter(Boolean);
  if (codes.length < 3) return null;
  var teamsOf = function(g) {
    return g.choices ? g.choices.map(function(c) { return c.code; }) : [g.awayCode, g.homeCode].filter(Boolean);
  };
  var known = {}; // code -> team name, from earlier questions
  games.forEach(function(g) {
    if (g.choices) g.choices.forEach(function(c) { known[c.code] = c.team; });
    else { known[g.awayCode] = g.away; known[g.homeCode] = g.home; }
  });
  // Seeded teams appear only in this title: "(13-0)   #2 Utah". Pair new names with new codes in order.
  var titleNames = [];
  titleLines.forEach(function(l) {
    if (/college football playoff|quarterfinal|semifinal|national championship|point value|^your\b|^vs\.?$/i.test(l)) return;
    l.split(/\s+or\s+/i).forEach(function(part) { var n = cleanFormTeamName_(part); if (n) titleNames.push(n); });
  });
  var knownNames = Object.keys(known).map(function(k) { return normalizeBotTeamKey(known[k]); });
  var newNames = titleNames.filter(function(n) { return knownNames.indexOf(normalizeBotTeamKey(n)) === -1; });
  var newCodes = codes.filter(function(c) { return !known[c]; });
  var choices = codes.map(function(c) {
    var nIdx = newCodes.indexOf(c);
    return { code: c, team: known[c] || (newCodes.length === newNames.length && nIdx !== -1 ? newNames[nIdx] : c) };
  });
  // Feeders: earlier games sharing a team, minus any that sit inside a later round (a first-round
  // game inside its quarterfinal). The title game lists only 8 of the 12 teams, so overlap, not subset.
  var inSet = function(c) { return codes.indexOf(c) !== -1; };
  var cands = games.filter(function(g) { return teamsOf(g).some(inSet); });
  var feeders = cands.filter(function(g) {
    var t = teamsOf(g);
    return !cands.some(function(o) { return o !== g && o.choices && t.every(function(c) { return teamsOf(o).indexOf(c) !== -1; }); });
  });
  var covered = {};
  feeders.forEach(function(f) { teamsOf(f).forEach(function(c) { covered[c] = true; }); });
  var slots = feeders.map(function(f) { return { feed: f.id, at: Math.min.apply(null, teamsOf(f).map(function(c) { var k = codes.indexOf(c); return k === -1 ? 99 : k; })) }; })
    .concat(choices.filter(function(c) { return !covered[c.code]; }).map(function(c) { return { team: c.team, code: c.code, at: codes.indexOf(c.code) }; }))
    .sort(function(a, b) { return a.at - b.at; })
    .map(function(sl) { delete sl.at; return sl; });
  var label = function(sl) {
    if (!sl.feed) return sl.team;
    var f = games.filter(function(g) { return g.id === sl.feed; })[0];
    return (f.bracketOpen || f.choices ? (f.bowl || "Game " + f.id) : f.away + "/" + f.home) + " winner";
  };
  var kick = normalizeFormKick_(desc);
  var mult = formMultiplier_(titleLines.join(" "));
  var two = slots.length === 2;
  var g = buildGamesArrayFromLines([two ? label(slots[0]) : "Playoff team", "vs. " + (two ? label(slots[1]) : "Playoff team"), kick])[0];
  if (!g) return null;
  g.choices = choices;
  g.bowl = formRoundLabel_(titleLines);
  g.mult = mult;
  g.awayPts = mult; g.homePts = mult; // spreads come later; base value 1 until then
  g.poolLine = ""; g.liveLine = "";
  g.awayProbEstimate = 0.5; g.homeProbEstimate = 0.5;
  g.awayCode = two && slots[0].code ? slots[0].code : "";
  g.homeCode = two && slots[1].code ? slots[1].code : "";
  g.rec = g.grokPick = g.kinyionDefault = (two && slots[1].team) || (two && slots[0].team) || choices[0].team;
  g.insights.vegas = (g.bowl || "Playoff") + ": pick any team your bracket sends here (" + mult + "x points).";
  if (two) { g.slots = slots; if (slots.some(function(sl) { return sl.feed; })) g.bracketOpen = true; }
  else g.bracketOpen = true; // can't tell which games feed it; the commissioner sets the teams
  return g;
}

// The form's "PICK THE SCORE:\nSEC Championship\n#3 Texas\n#1 Georgia (-9.5)\nOver/Under: 44.5"
// question names the official tiebreaker game: flag it and keep its over/under.
function markFormTiebreaker_(title, games) {
  var lines = String(title || "").split(/\r?\n/).filter(function(l) { return l.trim() && !/pick the score|over\s*\/\s*under/i.test(l); });
  var clean = function(s) { return String(s || "").replace(/\([^)]*\)/g, " ").replace(/#\d+/g, " ").replace(/\b\d+-\d+\b/g, " ").toLowerCase().replace(/[^a-z0-9]/g, ""); };
  var one = lines.join(" ").match(/^(.*?)\s+(?:at|vs\.?|@)\s+(.*)$/i);
  var pair = one ? [one[1], one[2]] : lines.slice(-2);
  if (pair.length !== 2) {
    var named = clean(lines.join(" "));
    var byName = named ? games.filter(function(g) { return g.bowl && named.indexOf(clean(g.bowl)) !== -1; }) : [];
    if (byName.length === 1) byName[0].isTiebreaker = true;
    return;
  }
  var a = clean(pair[0]), b = clean(pair[1]);
  var hits = games.filter(function(g) {
    var ga = clean(g.away), gh = clean(g.home);
    return (ga === a && gh === b) || (ga === b && gh === a);
  });
  if (hits.length !== 1) return;
  hits[0].isTiebreaker = true;
  var ou = String(title).match(/over\s*\/\s*under:?\s*(\d+(?:\.\d+)?)/i);
  if (ou) hits[0].ouTotal = parseFloat(ou[1]);
}

// "Friday, 11/27 - 8:00 FOX" -> "Fri 11/27 8:00 PM FOX". The form leaves out AM/PM; college kickoffs
// at 11 are morning games and 12 through 10 are afternoon or night.
function normalizeFormKick_(desc) {
  // Neutral-site games add a venue line ("Bank of America Stadium (Charlotte, NC)"); the kickoff is line 1.
  var m = String(desc || "").split(/\r?\n/)[0].match(/^\s*(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\s*(\d{1,2}\/\d{1,2})?(?:\/\d{2,4})?\s*[-–]?\s*(\d{1,2}):(\d{2})\s*([AP]M)?\s*(.*)$/i);
  if (!m) return desc;
  var hr = parseInt(m[3], 10);
  var ampm = m[5] ? m[5].toUpperCase() : (hr === 11 ? "AM" : "PM");
  return [m[1].charAt(0).toUpperCase() + m[1].slice(1, 3).toLowerCase(), m[2] || "", hr + ":" + m[4] + " " + ampm, m[6].trim()].filter(Boolean).join(" ");
}

// Last finished week a standings email's totals include: its "Week 12 - Top 5" line, else
// week - 1 for a "Week 13 Pick Sheet / Standings" email, else the subject's week.
// The standings email's "Week 12 - Top 5" block and the comment lines under it, for the app's
// weekly recap card: { week, top: [{ rank, name, pts }], note } or null.
function parseWeekRecap_(body) {
  var lines = String(body || "").replace(/\r/g, "").split("\n").map(function(l) { return l.replace(/\*/g, "").trim(); });
  var start = -1, week = null;
  for (var i = 0; i < lines.length; i++) {
    var m = lines[i].match(/^week\s*(\d{1,2})\s*[-–:]\s*top\s*\d*/i);
    if (m) { start = i + 1; week = parseInt(m[1], 10); break; }
  }
  if (start < 0) return null;
  var top = [], j = start, lastRank = null;
  for (; j < lines.length && top.length < 10; j++) {
    if (!lines[j]) { if (top.length) break; continue; }
    var r = lines[j].match(/^(?:(\d{1,3})\s+)?(.+?)\s+(\d{1,3})$/);
    if (!r) break;
    if (r[1]) lastRank = parseInt(r[1], 10);
    top.push({ rank: lastRank, name: standardizeBotParticipantName(r[2]), pts: parseInt(r[3], 10) });
  }
  if (!top.length) return null;
  var note = [];
  for (; j < lines.length && note.length < 4; j++) {
    if (/overall|standings/i.test(lines[j])) break;
    if (lines[j]) note.push(lines[j]);
  }
  return { week: week, top: top, note: note.join(" ").slice(0, 300) };
}

function standingsThroughWeek_(subject, body, msgWeekNum) {
  var top = String(body || "").match(/week\s*(\d{1,2})\s*[-–:]\s*top/i);
  if (top) return parseInt(top[1], 10);
  if (!msgWeekNum) return null;
  return /pick\s*sheet/i.test(subject || "") ? msgWeekNum - 1 : msgWeekNum;
}

// "(8-4) #19 Florida (-3)" -> "Florida". A letters-only qualifier stays, so "Miami (Ohio)" is
// "Miami (OH)" (ESPN's name), not "Miami", which is another team in the same slate.
function cleanFormTeamName_(line) {
  return String(line || "")
    .replace(/\([^)]*[\d+\-][^)]*\)/g, "")
    .replace(/\(\s*(?:pk|pick|even|\?+)\s*\)/gi, "")
    .replace(/#\d+/g, "").replace(/\d+-\d+/g, "")
    .replace(/\(\s*ohio\s*\)/gi, "(OH)")
    .replace(/[$=]/g, "").replace(/\s+/g, " ").trim();
}

function buildGamesArrayFromLines(lines) {
  var parsedGames = [];
  // "at Home" for a home game, "vs. Home" / "vs Home" for a neutral site (e.g. Florida vs. Georgia).
  var HOME_PREFIX = /^(?:at|vs\.?)\s+/i;
  for (var i = 0; i < lines.length - 1; i++) {
    if (HOME_PREFIX.test(lines[i + 1])) {
      var awayLine = lines[i];
      var homeLine = lines[i + 1].replace(HOME_PREFIX, "").trim();
      var candKick = lines[i + 2] || "";
      var nextAfterCand = lines[i + 3] || "";
      var isCandTeam = HOME_PREFIX.test(nextAfterCand) || /\(\s*-\d/.test(candKick) || /\b\d{1,2}-\d{1,2}\b/.test(candKick);
      var kickLine = (!candKick || isCandTeam) ? "Saturday CST" : candKick;

      var spAway = awayLine.match(/\(\s*-(\d+\.?\d*)/);
      var spHome = homeLine.match(/\(\s*-(\d+\.?\d*)/);
      var favIsAway = !!spAway;
      var spread = spAway ? parseFloat(spAway[1]) : (spHome ? parseFloat(spHome[1]) : 3.5);

      var awayRecMatch = awayLine.match(/(?:#\d+\s*)?\d+-\d+/);
      var homeRecMatch = homeLine.match(/(?:#\d+\s*)?\d+-\d+/);

      var away = cleanFormTeamName_(awayLine);
      var home = cleanFormTeamName_(homeLine);
      if (!away || !home) continue;

      var dogPts = spread >= 14.5 ? 3 : (spread >= 7.5 ? 2 : 1);
      var est = spreadWinProbEstimate_(spread);
      var dogProb = est.dog;
      var awayProb = favIsAway ? est.fav : est.dog;
      var homeProb = favIsAway ? est.dog : est.fav;
      var awayPts = favIsAway ? 1 : dogPts;
      var homePts = favIsAway ? dogPts : 1;
      var rec = favIsAway ? away : home;

      // Window from the kickoff hour (24h, Central); used to match only a few exact times, so
      // 2:00, 7:00 or 8:00 PM games all landed in the 11 AM window.
      var cstWin = "11:00 AM CST Window";
      var tm = kickLine.match(/(\d{1,2}):(\d{2})\s*([AP]M)/i);
      if (tm) {
        var h24 = (parseInt(tm[1], 10) % 12) + (/PM/i.test(tm[3]) ? 12 : 0);
        if (h24 >= 21) cstWin = "9:15 PM+ CST Late Night Window";
        else if (h24 >= 17) cstWin = "6:00 PM / 6:30 PM CST Primetime";
        else if (h24 >= 13 || (h24 === 12 && parseInt(tm[2], 10) >= 30)) cstWin = "2:30 PM CST Window";
      }

      parsedGames.push({
        id: parsedGames.length + 1,
        cstWindow: cstWin,
        away: away, awayCode: away.replace(/State$/i, "St").slice(0, 7), awayRec: awayRecMatch ? awayRecMatch[0] : "",
        home: home, homeCode: home.replace(/State$/i, "St").slice(0, 7), homeRec: homeRecMatch ? homeRecMatch[0] : "",
        kick: kickLine,
        poolLine: (favIsAway ? away : home) + " -" + spread,
        liveLine: (favIsAway ? away : home) + " -" + spread,
        awayPts: awayPts, homePts: homePts,
        // Fallback only: the app shows ESPN's predictor when it has one (getTeamWinProb in win-prob.js).
        awayProbEstimate: awayProb, homeProbEstimate: homeProb,
        rec: rec, grokPick: rec, kinyionDefault: rec,
        tier: dogPts === 2 && dogProb >= 0.28 ? "Multiplier Upside Play" : "Lean",
        sway: null,
        rationale: "Auto-Scraped by Gmail Bot (Row #" + (parsedGames.length + 1) + ")",
        insights: {
          vegas: "Pool Spread: " + (favIsAway ? away : home) + " -" + spread + " | Est. win prob (from spread): " + away + " " + Math.round(awayProb * 100) + "% vs " + home + " " + Math.round(homeProb * 100) + "%",
          stats: away + " vs " + home + " live statistical profile.",
          matchup: "Positional matchup favoring " + rec + ".",
          splits: kickLine
        },
        awayInj: [], // ESPN has no college injury data; the app says so instead of a made-up row
        homeInj: []
      });
    }
  }
  return parsedGames;
}

// ============================================================================
// HELPER 3: Parse Confirmation Email Picks & Route to Michael/Kinyon/Watchlist
// ============================================================================
// normalizeBotKey defined above with BOT_TEAM_ALIASES

function parsePicksFromEmailText(plainBody, gamesList) {
  var lines = String(plainBody || "").split(/\r?\n/).map(function(l) { return l.trim(); }).filter(Boolean);
  var picks = {};
  var matchedCount = 0;
  var usedLineIdx = {};

  for (var i = 0; i < gamesList.length; i++) {
    var g = gamesList[i];
    var aKey = normalizeBotKey(g.away);
    var hKey = normalizeBotKey(g.home);
    var aCode = normalizeBotKey(g.awayCode);
    var hCode = normalizeBotKey(g.homeCode);

    for (var j = 0; j < lines.length; j++) {
      if (usedLineIdx[j]) continue;
      var rawLine = lines[j];
      var numPrefix = rawLine.match(/^#?(\d{1,2})[.):\s-]+(.+)$/);
      if (numPrefix && parseInt(numPrefix[1], 10) !== Number(g.id)) continue;
      var cleanCandidate = numPrefix ? numPrefix[2] : rawLine;
      var lNorm = normalizeBotKey(cleanCandidate.replace(/\[.*?\]/g, "").replace(/\(.*?\)/g, ""));
      if (!lNorm) continue;
      if (g.choices) {
        var chosen = resolveBotSheetTeam(cleanCandidate, g);
        if (chosen) { picks[g.id] = chosen; usedLineIdx[j] = true; matchedCount++; break; }
        continue;
      }
      var hasAway = (lNorm === aKey || lNorm === aCode || isSafeBotTeamSubstrMatch(lNorm, aKey));
      var hasHome = (lNorm === hKey || lNorm === hCode || isSafeBotTeamSubstrMatch(lNorm, hKey));
      if (hasAway && !hasHome) {
        picks[g.id] = g.away;
        usedLineIdx[j] = true;
        matchedCount++;
        break;
      } else if (hasHome && !hasAway) {
        picks[g.id] = g.home;
        usedLineIdx[j] = true;
        matchedCount++;
        break;
      }
    }
  }

  var tbMatch = plainBody.match(/\b(\d{2}\s*-\s*\d{2})\b/);
  return {
    picks: picks,
    tiebreaker: tbMatch ? tbMatch[1].replace(/\s+/g, "") : null,
    matchedCount: matchedCount
  };
}

function detectProfileOwner(subject, body, sender, currentCloud) {
  var hay = (subject + " " + body.slice(0, 1000) + " " + sender).toLowerCase();
  var senderLow = String(sender || "").toLowerCase();

  // Strict check for Michael Adams / Michael A (NEVER generic "michael", do not match Michael D or Michael W!)
  if (hay.match(/\bmichael\s*a\b/i) || hay.match(/\bmichael\s*adams\b/i) || senderLow.indexOf("michael4ts14@gmail.com") !== -1) {
    if (!hay.match(/\bmichael\s*d\b/i) && !hay.match(/\bmichael\s*w\b/i)) {
      return "michael";
    }
  }
  // Check for Kinyon Cooper / Kinyon C
  if (hay.match(/\bkinyon\s*c\b/i) || hay.match(/\bkinyion\s*c\b/i) || hay.match(/\bkinyon\s*cooper\b/i) || hay.match(/\bkenyon\s*cooper\b/i)) {
    return "kinyion";
  }
  if (hay.indexOf("watchlist 1") !== -1 || hay.indexOf("pool leader") !== -1) return "w0";
  if (hay.indexOf("watchlist 2") !== -1 || hay.indexOf("rival 2") !== -1) return "w1";
  if (hay.indexOf("watchlist 3") !== -1 || hay.indexOf("rival 3") !== -1) return "w2";

  // Match against current pool members & accounts
  if (currentCloud && Array.isArray(currentCloud.poolMembers)) {
    for (var p = 0; p < currentCloud.poolMembers.length; p++) {
      var pm = currentCloud.poolMembers[p];
      if (!pm || !pm.name) continue;
      var stdPName = standardizeBotParticipantName(pm.name).toLowerCase();
      var authEm = String(pm.linkedAuthEmail || "").toLowerCase();
      if ((authEm && senderLow.indexOf(authEm) !== -1) || hay.indexOf(stdPName) !== -1) {
        return "pm:" + pm.name;
      }
    }
  }

  // Match against playerEmailsMap in commissionerConfig
  var emMap = registeredPlayerEmails_(currentCloud);
  for (var nameKey in emMap) {
    var regEmail = String(emMap[nameKey] || "").toLowerCase();
    if (regEmail && senderLow.indexOf(regEmail) !== -1) {
      return "pm:" + nameKey;
    }
  }

  // NEVER default unknown emails to "michael" — return null to prevent overwriting Michael A's picks!
  return null;
}

// The profile key when target ("pm:Name" or a key) is a player with hidden picks, else null. A
// hidden player's public pool row holds no picks, so they must be read and saved by profile.
function hiddenProfileForTarget_(target, currentCloud) {
  var privacy = (currentCloud && currentCloud.profilePrivacy) || {};
  var isHidden = function(k) { return !!(privacy[k] && privacy[k].hidden); };
  if (target.indexOf("pm:") !== 0) return isHidden(target) ? target : null;
  var low = standardizeBotParticipantName(target.slice(3)).toLowerCase();
  var people = [{ key: "michael", name: "Michael A" }, { key: "kinyion", name: "Kinyion C" }].concat((currentCloud && currentCloud.customUsers) || []);
  for (var i = 0; i < people.length; i++) {
    var p = people[i];
    if (p && isHidden(p.key) && standardizeBotParticipantName(p.linkedMemberName || p.name).toLowerCase() === low) return p.key;
  }
  return null;
}

function savePicksToTargetProfile(target, pickResult, currentCloud) {
  if (!target) return;
  var curWk = (currentCloud && currentCloud.currentWeek) || 8;
  var nowIso = new Date().toISOString();
  var hiddenKey = hiddenProfileForTarget_(target, currentCloud);
  if (hiddenKey) target = hiddenKey;

  if (target === "michael" || target === "kinyion" || target.indexOf("u_") === 0) {
    var existing = (currentCloud && currentCloud[target]) ? currentCloud[target] : { picks: {}, tiebreaker: "28-24", target: 20 };
    existing.picks = pickResult.picks;
    if (pickResult.tiebreaker) existing.tiebreaker = pickResult.tiebreaker;
    existing.manualEditsWeek = curWk;
    existing.updatedAt = nowIso;
    existing._picksCleared = false; // new picks replace an earlier clear
    var pickDoc = {
      profileKey: target,
      picks: existing.picks,
      _picksCleared: false,
      tiebreaker: existing.tiebreaker || "28-24",
      manualEditsWeek: curWk,
      currentWeek: curWk,
      updatedAt: nowIso
    };
    if (hiddenKey) {
      // Same shape as the app's save: picks only in the private doc. An undefined field stays in
      // the update mask, which deletes it from the public doc.
      if (!pickResult.tiebreaker) delete pickDoc.tiebreaker; // keep the one already in the private doc
      if (!patchFirestoreDocUrl(FIRESTORE_BASE_URL + "/pickem_v14_private_picks/" + encodeURIComponent(target), pickDoc)) return false;
      patchFirebaseNode("/" + target, Object.assign({}, existing, { picks: {}, tiebreaker: "", picksPrivate: true }));
      patchFirestoreUserDoc(target, Object.assign({}, pickDoc, { picks: undefined, tiebreaker: undefined, picksPrivate: true }));
    } else {
      patchFirebaseNode("/" + target, existing);
      patchFirestoreUserDoc(target, pickDoc);
    }
    var linkedName = existing.linkedMemberName || (target === "michael" ? "Michael A" : (target === "kinyion" ? "Kinyion C" : ""));
    ((currentCloud && currentCloud.customUsers) || []).forEach(function(cu) {
      if (!linkedName && cu && cu.key === target) linkedName = cu.linkedMemberName || cu.name || "";
    });
    var linkedLow = standardizeBotParticipantName(linkedName).toLowerCase();
    var curDel = (currentCloud && currentCloud.deletedPicksByMember) || {};
    if (linkedLow && (curDel[linkedLow] || (linkedLow === "kinyon c" && curDel["kinyion c"]))) {
      var delMapP = Object.assign({}, curDel);
      dropClearedFlag_(delMapP, linkedName);
      currentCloud.deletedPicksByMember = delMapP;
      patchFirebaseNode("", { deletedPicksByMember: delMapP });
    }
    // A hidden player's row never gets picks, but a leftover flag would make the app hide the new ones.
    var hiddenRows = hiddenKey && currentCloud && Array.isArray(currentCloud.poolMembers) ? currentCloud.poolMembers : [];
    var staleRow = hiddenRows.filter(function(r) {
      return r && r._picksCleared && standardizeBotParticipantName(r.name).toLowerCase() === linkedLow;
    })[0];
    if (staleRow) {
      delete staleRow._picksCleared;
      patchFirebaseNode("", { poolMembers: hiddenRows });
    }
  } else if (target.indexOf("pm:") === 0) {
    var mName = target.slice(3);
    var pms = (currentCloud && Array.isArray(currentCloud.poolMembers)) ? currentCloud.poolMembers : [];
    for (var m = 0; m < pms.length; m++) {
      if (standardizeBotParticipantName(pms[m].name).toLowerCase() === standardizeBotParticipantName(mName).toLowerCase()) {
        pms[m].picks = pickResult.picks;
        if (pickResult.tiebreaker) pms[m].tiebreaker = pickResult.tiebreaker;
        pms[m].awaitingSheet = false;
        delete pms[m]._picksCleared;
        // New picks replace an earlier clear; a leftover flag would make the app hide them.
        var delMap = Object.assign({}, (currentCloud && currentCloud.deletedPicksByMember) || {});
        dropClearedFlag_(delMap, pms[m].name);
        if (currentCloud) currentCloud.deletedPicksByMember = delMap;
        patchFirebaseNode("", { poolMembers: pms, deletedPicksByMember: delMap });
        break;
      }
    }
  } else if (target.indexOf("w") === 0) {
    var wIdx = parseInt(target.slice(1), 10);
    var wl = (currentCloud && currentCloud.watchlist) ? currentCloud.watchlist : [];
    if (wl[wIdx]) {
      wl[wIdx].picks = pickResult.picks;
      patchFirebaseNode("", { watchlist: wl });
    }
  }
}

// ============================================================================
// HELPER 4: Parse Weekly Standings / Leaderboard Rows (Supports Tied Blocks!)
// ============================================================================
function parseStandingsFromText(plainBody, htmlBody) {
  var text = String(plainBody || "");
  var overallIdx = text.toLowerCase().indexOf("overall standings");
  var sliceText = overallIdx !== -1 ? text.slice(overallIdx) : text;
  var lines = sliceText.split(/\r?\n/).map(function(l) { return l.replace(/\*/g, "").trim(); }).filter(Boolean);
  var rows = [];
  var currentRank = "1";

  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    if (/^(overall standings|week\s*\d+|congratulations|we have a brand|trying to stay)/i.test(line)) {
      if (rows.length >= 15 && /^we have a brand|trying to stay/i.test(line)) break;
      continue;
    }
    var mRanked = line.match(/^(T?-?\d+)[.)\s\t-]+([A-Za-z0-9_ .,']+?)[\s\t:-]+(\d{1,3})(?:\s*pts|\s*points)?$/i);
    if (mRanked) {
      currentRank = mRanked[1].trim();
      rows.push({
        rank: currentRank,
        name: standardizeBotParticipantName(mRanked[2].trim()),
        priorPts: parseInt(mRanked[3], 10),
        note: "Auto-Synced via Gmail Bot"
      });
      continue;
    }
    if (rows.length > 0 && rows.length < 150) {
      var mTied = line.match(/^([A-Za-z][A-Za-z0-9_ .,']+?)[\s\t:-]+(\d{1,3})(?:\s*pts|\s*points)?$/i);
      if (mTied && !/^(week|game|saturday|sunday|friday|thursday)\b/i.test(mTied[1].trim())) {
        var prevRow = rows[rows.length - 1];
        var ptsVal = parseInt(mTied[2], 10);
        if (ptsVal <= prevRow.priorPts && ptsVal >= 0) {
          var tieRank = (ptsVal === prevRow.priorPts)
            ? (currentRank.indexOf("T-") === 0 ? currentRank : ("T-" + currentRank))
            : String(rows.length + 1);
          if (ptsVal === prevRow.priorPts) prevRow.rank = tieRank;
          else currentRank = tieRank;
          rows.push({
            rank: tieRank,
            name: standardizeBotParticipantName(mTied[1].trim()),
            priorPts: ptsVal,
            note: "Auto-Synced via Gmail Bot"
          });
        }
      }
    }
  }
  return rows;
}

function getDefaultWeek7GamesFallback() {
  return [
    { id: 1, away: "Ohio State", awayCode: "OhioSt", home: "Indiana", homeCode: "Indiana" },
    { id: 2, away: "Florida", awayCode: "Florida", home: "Texas", homeCode: "Texas" },
    { id: 3, away: "Mississippi State", awayCode: "MissSt", home: "LSU", homeCode: "LSU" },
    { id: 4, away: "Virginia", awayCode: "Virginia", home: "SMU", homeCode: "SMU" },
    { id: 5, away: "Northwestern", awayCode: "Nwest", home: "Michigan State", homeCode: "MichSt" },
    { id: 6, away: "Cincinnati", awayCode: "Cincy", home: "West Virginia", homeCode: "WVu" },
    { id: 7, away: "Kansas", awayCode: "Kansas", home: "Kansas State", homeCode: "KState" },
    { id: 8, away: "Pittsburgh", awayCode: "Pitt", home: "Boston College", homeCode: "BC" },
    { id: 9, away: "Alabama", awayCode: "Bama", home: "Tennessee", homeCode: "Tenn" },
    { id: 10, away: "Missouri", awayCode: "Mizzou", home: "Ole Miss", homeCode: "OleMiss" },
    { id: 11, away: "Auburn", awayCode: "Auburn", home: "Georgia", homeCode: "Georgia" },
    { id: 12, away: "Arizona State", awayCode: "ArizSt", home: "Texas Tech", homeCode: "TTech" },
    { id: 13, away: "Georgia Tech", awayCode: "GaTech", home: "Virginia Tech", homeCode: "VaTech" },
    { id: 14, away: "North Carolina", awayCode: "UNC", home: "Duke", homeCode: "Duke" },
    { id: 15, away: "Penn State", awayCode: "PennSt", home: "Michigan", homeCode: "Mich" },
    { id: 16, away: "Florida State", awayCode: "FSU", home: "Miami (FL)", homeCode: "Miami" },
    { id: 17, away: "Arkansas", awayCode: "Ark", home: "Vanderbilt", homeCode: "Vandy" },
    { id: 18, away: "TCU", awayCode: "TCU", home: "Baylor", homeCode: "Baylor" },
    { id: 19, away: "Notre Dame", awayCode: "ND", home: "BYU", homeCode: "BYU" },
    { id: 20, away: "Oklahoma State", awayCode: "OklaSt", home: "Houston", homeCode: "Hou" },
    { id: 21, away: "Wisconsin", awayCode: "Wisc", home: "UCLA", homeCode: "UCLA" },
    { id: 22, away: "Kentucky", awayCode: "Kent", home: "Oklahoma", homeCode: "Okla" },
    { id: 23, away: "Louisville", awayCode: "Lville", home: "Syracuse", homeCode: "Syr" },
    { id: 24, away: "Utah", awayCode: "Utah", home: "Colorado", homeCode: "Colo" },
    { id: 25, away: "Wake Forest", awayCode: "Wake", home: "California", homeCode: "Cal" },
    { id: 26, away: "Nebraska", awayCode: "Neb", home: "Oregon", homeCode: "Oregon" }
  ];
}

// ============================================================================
// CLOUD FIRESTORE REST API BRIDGE (100% Cloud Firestore — No RTDB Needed!)
// ============================================================================
function toFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === "boolean") return { booleanValue: val };
  if (typeof val === "number") {
    if (!isFinite(val)) return { integerValue: "0" };
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === "string") return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(toFirestoreValue) } };
  }
  if (typeof val === "object") {
    var fields = {};
    for (var k in val) {
      if (Object.prototype.hasOwnProperty.call(val, k) && val[k] !== undefined) {
        fields[k] = toFirestoreValue(val[k]);
      }
    }
    return { mapValue: { fields: fields } };
  }
  return { stringValue: String(val) };
}

function fromFirestoreValue(fVal) {
  if (!fVal || typeof fVal !== "object") return null;
  if ("nullValue" in fVal) return null;
  if ("booleanValue" in fVal) return Boolean(fVal.booleanValue);
  if ("integerValue" in fVal) return parseInt(fVal.integerValue, 10);
  if ("doubleValue" in fVal) return parseFloat(fVal.doubleValue);
  if ("stringValue" in fVal) return String(fVal.stringValue);
  if ("timestampValue" in fVal) return String(fVal.timestampValue);
  if ("arrayValue" in fVal) {
    var arr = (fVal.arrayValue && fVal.arrayValue.values) ? fVal.arrayValue.values : [];
    return arr.map(fromFirestoreValue);
  }
  if ("mapValue" in fVal) {
    var obj = {};
    var fields = (fVal.mapValue && fVal.mapValue.fields) ? fVal.mapValue.fields : {};
    for (var k in fields) {
      if (Object.prototype.hasOwnProperty.call(fields, k)) {
        obj[k] = fromFirestoreValue(fields[k]);
      }
    }
    return obj;
  }
  return null;
}

function fetchFirebaseNode(subPath) {
  try {
    var res = UrlFetchApp.fetch(FIRESTORE_DOC_URL, { muteHttpExceptions: true, headers: firestoreAuthHeaders_() });
    var code = res.getResponseCode();
    if (code !== 200) {
      recordBotError_("GET shared_state -> HTTP " + code + ": " + String(res.getContentText()).slice(0, 200));
      return null;
    }
    var json = JSON.parse(res.getContentText());
    if (!json || !json.fields) return {};
    var fullDoc = fromFirestoreValue({ mapValue: { fields: json.fields } }) || {};
    if (subPath && subPath.charAt(0) === "/") {
      var key = subPath.slice(1);
      return fullDoc[key] || null;
    }
    return fullDoc;
  } catch (e) {
    botLog_("Firestore fetch error: " + e.message);
    return null;
  }
}

function patchFirebaseNode(subPath, dataObj) {
  var payloadObj = dataObj;
  if (subPath && subPath.charAt(0) === "/") {
    var key = subPath.slice(1);
    payloadObj = {};
    payloadObj[key] = dataObj;
  }
  // Version stamp for the pool rows: an app tab holding an older copy won't save it back (B103).
  if (payloadObj && (payloadObj.poolMembers || payloadObj.leaderboard)) {
    payloadObj = Object.assign({}, payloadObj, { poolUpdatedAt: new Date().toISOString() });
  }
  return patchFirestoreDocUrl(FIRESTORE_DOC_URL, payloadObj);
}

function patchFirestoreUserDoc(profKey, userObj) {
  if (!profKey || !userObj) return false;
  return patchFirestoreDocUrl(FIRESTORE_USERS_URL + "/" + encodeURIComponent(profKey), userObj);
}

function resetProcessedEmailHistory() {
  PropertiesService.getUserProperties().deleteProperty("PROCESSED_MSG_IDS");
  PropertiesService.getScriptProperties().deleteProperty("LAST_LIVE_STATE_HASH");
  botLog_("Cleared processed email & live state cache!");
}

// ============================================================================
// SERVER-SIDE ESPN LIVE SCORE & PLAY-BY-PLAY TRACKER (`live_games/week_state`)
// Tracks live scores, quarter/clock, team possession, yardLine (0..100),
// down & distance, red-zone status, and real-time play-by-play drive timelines
// on the same timing as ESPN so the client SVG field graphics glide in real time!
// ============================================================================
// Merged into the sheet aliases above (a second `var BOT_TEAM_ALIASES = {...}` used to replace
// them, silently dropping 56 of the 70 aliases the spreadsheet matcher relies on).
Object.assign(BOT_TEAM_ALIASES, {
  "miamifl": "miami", "miamiflorida": "miami", "theu": "miami",
  "miamiohio": "miamioh", "miamiofohio": "miamioh",
  "mississippi": "olemiss", "pitt": "pittsburgh",
  "northcarolinastate": "ncstate", "unc": "northcarolina",
  "southerncalifornia": "usc", "southerncal": "usc",
  "centralflorida": "ucf", "connecticut": "uconn", "massachusetts": "umass",
  "brighamyoung": "byu", "louisianastate": "lsu", "texaschristian": "tcu",
  "southernmethodist": "smu", "floridainternational": "fiu", "floridaatlantic": "fau",
  "texassanantonio": "utsa", "texaselpaso": "utep", "nevadalasvegas": "unlv",
  "alabamabirmingham": "uab", "louisianamonroe": "ulmonroe", "ulm": "ulmonroe",
  "louisianalafayette": "louisiana", "ullafayette": "louisiana",
  "appalachianstate": "appstate", "jacksonvillestate": "jaxstate",
  "middletennesseestate": "middletennessee", "mtsu": "middletennessee",
  "westernkentucky": "westernkentucky", "wku": "westernkentucky",
  "georgiasouthern": "georgiasouthern", "gasouthern": "georgiasouthern",
  "samhoustonstate": "samhouston", "texasam": "texasam", "tamu": "texasam",
  "vandy": "vanderbilt", "cal": "california", "calberkeley": "california",
  "bama": "alabama", "uga": "georgia", "ecu": "eastcarolina", "niu": "northernillinois"
});

function normalizeBotTeamKey(str) {
  var s = String(str || "").toLowerCase()
    .replace(/#\d+\s*/g, "")
    .replace(/&/g, "")
    .replace(/\buniv(ersity)?( of)?\b/g, "")
    .replace(/\bst\.?(?=\s|\)|$)/g, "state")
    .replace(/[^a-z0-9]/g, "")
    .trim();
  return BOT_TEAM_ALIASES[s] || s;
}

function getBotCompetitorKeys(espnComp) {
  var t = (espnComp && espnComp.team) || {};
  var raw = [t.location, t.shortDisplayName, t.displayName, t.nickname];
  var keys = [];
  for (var i = 0; i < raw.length; i++) {
    var k = normalizeBotTeamKey(raw[i]);
    if (k && keys.indexOf(k) === -1) keys.push(k);
  }
  return keys;
}

function botTeamMatchScore(sheetTeamName, espnComp) {
  if (!espnComp || !espnComp.team) return 0;
  var target = normalizeBotTeamKey(sheetTeamName);
  if (!target) return 0;
  if (getBotCompetitorKeys(espnComp).indexOf(target) !== -1) return 2;
  var abbr = normalizeBotTeamKey(espnComp.team.abbreviation);
  if (abbr && target.length <= 5 && target === abbr) return 1;
  return 0;
}

function scoreBotGameAgainstEvent(g, awayComp, homeComp) {
  var aa = botTeamMatchScore(g.away, awayComp);
  var hh = botTeamMatchScore(g.home, homeComp);
  var ah = botTeamMatchScore(g.away, homeComp);
  var ha = botTeamMatchScore(g.home, awayComp);
  if (aa && hh) return { score: 10 + aa + hh, flipped: false };
  if (ah && ha) return { score: 8 + ah + ha, flipped: true };
  return { score: 0, flipped: false };
}

function parseBotSpotTextToYl100(spotText, g, awayAbbr, homeAbbr, possSide, yardsToEndzone) {
  var txt = String(spotText || "").trim();
  if (txt) {
    if (txt === "50" || /50\s*(?:yd|yard)?/i.test(txt)) return 50;
    var m = txt.match(/^([A-Za-z&.' -]+?)\s+(\d{1,2})$/);
    if (m) {
      var prefixNorm = normalizeBotTeamKey(m[1].trim());
      var yd = parseInt(m[2], 10);
      if (!isNaN(yd) && yd >= 0 && yd <= 50) {
        var aNorm = normalizeBotTeamKey(g.away);
        var hNorm = normalizeBotTeamKey(g.home);
        var aCode = normalizeBotTeamKey(awayAbbr || g.awayCode);
        var hCode = normalizeBotTeamKey(homeAbbr || g.homeCode);
        if (prefixNorm === aNorm || prefixNorm === aCode) return Math.max(0, Math.min(100, yd));
        if (prefixNorm === hNorm || prefixNorm === hCode) return Math.max(0, Math.min(100, 100 - yd));
      }
    }
  }
  if (typeof yardsToEndzone === "number" && !isNaN(yardsToEndzone) && yardsToEndzone >= 0 && yardsToEndzone <= 100) {
    if (possSide === "away") return Math.max(0, Math.min(100, 100 - yardsToEndzone));
    if (possSide === "home") return Math.max(0, Math.min(100, yardsToEndzone));
  }
  return null;
}

function formatBotYl100ToSpot(yl100, g) {
  var y = Math.round(Math.max(0, Math.min(100, yl100)));
  if (y === 50) return "50";
  var aCode = (g.awayCode || g.away || "AWAY").toUpperCase();
  var hCode = (g.homeCode || g.home || "HOME").toUpperCase();
  if (y <= 0) return aCode + " Endzone";
  if (y >= 100) return hCode + " Endzone";
  if (y < 50) return aCode + " " + y;
  return hCode + " " + (100 - y);
}

function parseBotSingleDrive(drv, g, awayTeamId, homeTeamId, awayAbbr, homeAbbr, driveIdx) {
  if (!drv || !g) return null;
  var playsArr = Array.isArray(drv.plays) ? drv.plays : [];
  var firstPlay = playsArr.length > 0 ? playsArr[0] : null;
  var realLastPlay = null;
  for (var i = playsArr.length - 1; i >= 0; i--) {
    var cand = playsArr[i];
    var pType = (cand && cand.type && cand.type.text) || "";
    var pTxt = (cand && (cand.text || cand.shortText)) || "";
    if (pType !== "End Period" && pType !== "End of Game" && !/^End of/i.test(pTxt)) {
      realLastPlay = cand;
      break;
    }
  }
  if (!realLastPlay && playsArr.length > 0) realLastPlay = playsArr[playsArr.length - 1];

  var possSide = null;
  if (drv.team) {
    var dTid = drv.team.id ? String(drv.team.id) : "";
    if (dTid && awayTeamId && dTid === String(awayTeamId)) possSide = "away";
    else if (dTid && homeTeamId && dTid === String(homeTeamId)) possSide = "home";
    if (!possSide) {
      var dNorm = normalizeBotTeamKey(drv.team.abbreviation || drv.team.location || drv.team.displayName);
      if (dNorm === normalizeBotTeamKey(g.away) || dNorm === normalizeBotTeamKey(awayAbbr)) possSide = "away";
      else if (dNorm === normalizeBotTeamKey(g.home) || dNorm === normalizeBotTeamKey(homeAbbr)) possSide = "home";
    }
  }
  if (!possSide) possSide = "away";

  var drvResult = String(drv.displayResult || drv.result || "").trim();
  var lastPlayTxt = realLastPlay ? String(realLastPlay.text || realLastPlay.shortText || "") : "";
  var isTdDrive = /^td|touchdown/i.test(drvResult) || (realLastPlay && realLastPlay.scoringPlay && /touchdown/i.test(lastPlayTxt));
  var isFgDrive = /^fg|field goal/i.test(drvResult) || (realLastPlay && realLastPlay.scoringPlay && /field goal good/i.test(lastPlayTxt));
  var isScoringDrive = !!drv.isScore || isTdDrive || isFgDrive || (realLastPlay && realLastPlay.scoringPlay === true);

  var startSpotRaw = (drv.start && drv.start.text) || (firstPlay && firstPlay.start && firstPlay.start.possessionText) || "";
  var startYte = (firstPlay && firstPlay.start && typeof firstPlay.start.yardsToEndzone === "number") ? firstPlay.start.yardsToEndzone : null;
  var startYl100 = parseBotSpotTextToYl100(startSpotRaw, g, awayAbbr, homeAbbr, possSide, startYte);
  if (startYl100 === null) startYl100 = (possSide === "away") ? 25 : 75;

  var endSpotRaw = "";
  var endYl100 = null;
  if (isTdDrive) {
    endYl100 = (possSide === "away") ? 100 : 0;
    endSpotRaw = (possSide === "away" ? (g.homeCode || g.home) : (g.awayCode || g.away)).toUpperCase() + " Endzone (TD)";
  }
  if (endYl100 === null && realLastPlay && realLastPlay.end && realLastPlay.end.possessionText) {
    endSpotRaw = realLastPlay.end.possessionText;
    endYl100 = parseBotSpotTextToYl100(endSpotRaw, g, awayAbbr, homeAbbr, possSide, realLastPlay.end.yardsToEndzone);
  }
  if (endYl100 === null && drv.end && drv.end.text && drv.end.text !== "0") {
    endSpotRaw = drv.end.text;
    endYl100 = parseBotSpotTextToYl100(endSpotRaw, g, awayAbbr, homeAbbr, possSide, null);
  }
  if (endYl100 === null) {
    var netYds = typeof drv.yards === "number" ? drv.yards : 0;
    endYl100 = Math.max(2, Math.min(98, possSide === "away" ? (startYl100 + netYds) : (startYl100 - netYds)));
    endSpotRaw = formatBotYl100ToSpot(endYl100, g);
  }

  var prevYl100 = endYl100;
  if (realLastPlay && realLastPlay.start && (realLastPlay.start.possessionText || typeof realLastPlay.start.yardsToEndzone === "number")) {
    var parsedStartSnap = parseBotSpotTextToYl100(realLastPlay.start.possessionText || "", g, awayAbbr, homeAbbr, possSide, realLastPlay.start.yardsToEndzone);
    if (parsedStartSnap !== null) prevYl100 = parsedStartSnap;
  } else if (realLastPlay && typeof realLastPlay.statYardage === "number") {
    prevYl100 = Math.max(0, Math.min(100, possSide === "away" ? (endYl100 - realLastPlay.statYardage) : (endYl100 + realLastPlay.statYardage)));
  }

  var lastDownDist = "";
  var distYards = 10;
  if (realLastPlay && realLastPlay.end && realLastPlay.end.downDistanceText && !drvResult) {
    lastDownDist = realLastPlay.end.downDistanceText;
    if (typeof realLastPlay.end.distance === "number" && realLastPlay.end.distance > 0) distYards = realLastPlay.end.distance;
  } else if (realLastPlay && realLastPlay.start && realLastPlay.start.downDistanceText) {
    lastDownDist = realLastPlay.start.downDistanceText;
    if (typeof realLastPlay.start.distance === "number" && realLastPlay.start.distance > 0) distYards = realLastPlay.start.distance;
  }

  var clockStr = "";
  if (realLastPlay && realLastPlay.period && realLastPlay.period.number) {
    var pNum = realLastPlay.period.number;
    var qtrStr = pNum > 4 ? ("OT" + (pNum - 4)) : ("Q" + pNum);
    var clk = (realLastPlay.clock && realLastPlay.clock.displayValue) ? realLastPlay.clock.displayValue : "";
    clockStr = qtrStr + (clk ? " " + clk : "");
  }

  var recentPlays = playsArr.slice(-5).reverse().map(function(p) {
    var txt = p.text || p.shortText || "Play recorded";
    var pClock = "";
    if (p.period && p.period.number) {
      pClock = (p.period.number > 4 ? "OT" : ("Q" + p.period.number)) + ((p.clock && p.clock.displayValue) ? " " + p.clock.displayValue : "");
    }
    var ddHdr = (p.start && p.start.downDistanceText)
      ? (p.start.downDistanceText + (p.start.possessionText ? " at " + p.start.possessionText : ""))
      : (p.end && p.end.possessionText ? ("At " + p.end.possessionText) : "");
    var statYds = typeof p.statYardage === "number" ? p.statYardage : null;
    var isScore = p.scoringPlay === true || /touchdown|field goal good|safety/i.test(txt);
    var isTurnover = /intercept|fumble/i.test(txt) && /recovered by|intercepted by|turnover/i.test(txt);
    return {
      clock: pClock,
      header: ddHdr ? (ddHdr + ": ") : "",
      text: txt,
      statYardage: statYds,
      isScore: isScore,
      isTurnover: isTurnover
    };
  });

  return {
    driveIndex: driveIdx,
    possessionSide: possSide,
    teamName: possSide === "away" ? g.away : g.home,
    teamCode: possSide === "away" ? (g.awayCode || awayAbbr) : (g.homeCode || homeAbbr),
    startSpotText: startSpotRaw || formatBotYl100ToSpot(startYl100, g),
    startYl100: startYl100,
    prevYl100: prevYl100,
    endSpotText: endSpotRaw || formatBotYl100ToSpot(endYl100, g),
    yl100: endYl100,
    downDistanceText: lastDownDist,
    distYards: distYards,
    clockStr: clockStr,
    result: drvResult || (isScoringDrive ? "Scoring Drive" : "Drive Active"),
    isScoringDrive: isScoringDrive,
    isTdDrive: isTdDrive,
    isRedZone: (possSide === "away" && endYl100 >= 80) || (possSide === "home" && endYl100 <= 20),
    playsCount: (drv.offensivePlays !== undefined ? drv.offensivePlays : playsArr.length) || 0,
    yards: drv.yards !== undefined ? drv.yards : 0,
    timeElapsed: (drv.timeElapsed && drv.timeElapsed.displayValue) ? drv.timeElapsed.displayValue : "0:00",
    description: drv.description || ((playsArr.length || 0) + " plays, " + (drv.yards || 0) + " yds"),
    lastPlays: recentPlays
  };
}

// Sub-minute ESPN live poller: runs 3 passes (0s, 20s, 40s) inside a 1-minute Apps Script trigger
// when live games are in progress so the SVG field graphics & play-by-play move on ESPN's exact cadence!
function pollEspnLiveGamesSubMinute() {
  if (!acquireRunLease_("espn", 360)) {
    botLog_("⏭️ ESPN poller already running; skipping this run.");
    return { ok: false, skipped: true, reason: "ESPN poller already running" };
  }
  try {
    var res = pollEspnLiveGamesLocked_();
    if (res.idle) return res;
    var latest = res.latest || {};
    writeBotStatus_("espn", {
      week: latest.week || null,
      matchedGames: latest.matchedGames || 0,
      inProgressCount: latest.inProgressCount || 0,
      completedCount: latest.completedCount || 0,
      wroteToFirestore: !!latest.wroteToFirestore,
      skippedReason: latest.skippedReason || null,
      passesRun: res.passesRun
    });
    return res;
  } catch (e) {
    recordBotError_("ESPN poller crashed: " + e.message);
    writeBotStatus_("espn", {});
    throw e;
  } finally {
    releaseRunLease_("espn");
  }
}

// One ESPN pass per trigger run (the old 3-pass/40s-sleep loop burned most of the
// consumer account's 90 min/day trigger runtime). When nothing is live, the next real
// poll is deferred: every 30 min normally, every minute from 15 min before a kickoff.
var ESPN_IDLE_POLL_MS = 30 * 60 * 1000;
var ESPN_PREGAME_WINDOW_MS = 15 * 60 * 1000;

function pollEspnLiveGamesLocked_() {
  var props = PropertiesService.getScriptProperties();
  var nextAt = parseInt(props.getProperty("ESPN_NEXT_POLL_AT") || "0", 10);
  var nowMs = Date.now();
  if (nextAt > nowMs) {
    return { ok: true, passesRun: 0, idle: true, nextPollAt: new Date(nextAt).toISOString() };
  }
  var res = syncEspnLiveStateToFirestore(false);
  var next = 0;
  if (res && res.ok && res.inProgressCount === 0) {
    next = nowMs + ESPN_IDLE_POLL_MS;
    if (res.nextKickoffMs) next = Math.min(next, res.nextKickoffMs - ESPN_PREGAME_WINDOW_MS);
  } else if (res && res.skippedReason === "ESPN unavailable") {
    // ESPN refuses requests from Apps Script servers (HTTP 403); retrying every
    // minute only burns the daily trigger-runtime quota.
    next = nowMs + ESPN_IDLE_POLL_MS;
  }
  if (next > nowMs) props.setProperty("ESPN_NEXT_POLL_AT", String(next));
  else props.deleteProperty("ESPN_NEXT_POLL_AT");
  return { ok: true, passesRun: 1, latest: res };
}

function syncEspnLiveStateToFirestore(forceWrite, gamesOverride, weekNumOverride) {
  var scriptProps = PropertiesService.getScriptProperties();
  var activeGames = (gamesOverride && gamesOverride.length) ? gamesOverride : null;
  var curWeek = parseInt(weekNumOverride, 10) || 0;
  var seasonType = 2;
  var slateFromCloud = !activeGames;

  // Single source of truth: the active week and slate always come from shared_state.
  // No cached copy, no hardcoded Week 7/8 fallback: if we can't read it, we don't write.
  if (!activeGames || !curWeek) {
    var cloudState = fetchFirebaseNode("");
    if (!cloudState) {
      return { ok: false, skippedReason: "could not read shared_state", inProgressCount: 0, gamesMap: {} };
    }
    if (!activeGames) activeGames = (cloudState.customGames && cloudState.customGames.length) ? cloudState.customGames : null;
    if (!curWeek) curWeek = parseInt(cloudState.currentWeek, 10) || 0;
    if (parseInt(cloudState.seasonType, 10) === 3) seasonType = 3;
  }
  if (!activeGames || !curWeek) {
    recordBotError_("ESPN sync skipped: shared_state has no customGames/currentWeek");
    return { ok: false, skippedReason: "no active slate/week", inProgressCount: 0, gamesMap: {} };
  }

  // Fetch ESPN College Football Scoreboard (FBS group 80 + all groups + active week + rolling dates)
  var events = [];
  var seenEventIds = {};
  var nowDt = new Date();
  var dateStrToday = Utilities.formatDate(nowDt, "America/Chicago", "yyyyMMdd");

  // groups=80 (FBS) includes every game with an FBS team. The week query covers the whole
  // slate; today's date covers live games if ESPN's week number differs from the pool's.
  // (ESPN answers a YYYYMMDD-YYYYMMDD date range with HTTP 400 when combined with groups.)
  var urls = [
    // Bowls and the playoff are all in ESPN's postseason week 1, whatever the pool calls the week.
    ESPN_SB_BASE_URL + "?groups=80&limit=300&seasontype=" + seasonType + "&week=" + (seasonType === 3 ? 1 : curWeek),
    ESPN_SB_BASE_URL + "?groups=80&limit=300&dates=" + dateStrToday
  ];
  var scoreboardOkCount = 0;
  var scoreboardFailures = [];
  try {
    var sbResps = UrlFetchApp.fetchAll(urls.map(function(u) { return { url: u, muteHttpExceptions: true }; }));
    for (var r = 0; r < sbResps.length; r++) {
      if (sbResps[r].getResponseCode() !== 200) {
        scoreboardFailures.push("HTTP " + sbResps[r].getResponseCode() + " " + urls[r].split("?")[1]);
        continue;
      }
      scoreboardOkCount++;
      var data = JSON.parse(sbResps[r].getContentText() || "{}");
      var evs = data.events || [];
      for (var e = 0; e < evs.length; e++) {
        var ev = evs[e];
        if (!ev || !ev.id || seenEventIds[ev.id]) continue;
        var comp = ev.competitions && ev.competitions[0];
        if (!comp || !comp.competitors) continue;
        var awayC = null, homeC = null;
        for (var c = 0; c < comp.competitors.length; c++) {
          if (comp.competitors[c].homeAway === "away") awayC = comp.competitors[c];
          if (comp.competitors[c].homeAway === "home") homeC = comp.competitors[c];
        }
        if (!awayC || !homeC) continue;
        seenEventIds[ev.id] = true;
        events.push({ ev: ev, comp: comp, away: awayC, home: homeC });
      }
    }
  } catch (eFetch) {
    scoreboardFailures.push("threw: " + eFetch.message);
  }
  if (scoreboardOkCount === 0) {
    // ESPN outage: keep the last good live state in Firestore untouched.
    recordBotError_("ESPN scoreboard unavailable (" + scoreboardFailures.join("; ").slice(0, 220) + "); live state left unchanged");
    return { ok: false, week: curWeek, skippedReason: "ESPN unavailable", inProgressCount: 0, gamesMap: {} };
  }

  var gamesMap = {};
  var summaryQueue = [];
  var inProgressCount = 0;
  var completedCount = 0;
  var nextKickoffMs = 0;

  for (var i = 0; i < activeGames.length; i++) {
    var g = activeGames[i];
    var bestMatch = null;
    if (g.bracketOpen) continue;
    for (var j = 0; j < events.length; j++) {
      var item = events[j];
      // Same two teams more than 3 days from this game's kickoff is another meeting (a rematch).
      if (g.kickoffIso && item.ev.date && Math.abs(new Date(item.ev.date).getTime() - new Date(g.kickoffIso).getTime()) > 3 * 86400000) continue;
      var mScore = scoreBotGameAgainstEvent(g, item.away, item.home);
      if (mScore.score >= 9 && (!bestMatch || mScore.score > bestMatch.score)) {
        bestMatch = { item: item, flipped: mScore.flipped, score: mScore.score };
      }
    }
    if (!bestMatch) continue;

    var matched = bestMatch.item;
    var compObj = matched.comp;
    var stType = (compObj.status && compObj.status.type) ? compObj.status.type : {};
    var shAway = bestMatch.flipped ? matched.home : matched.away;
    var shHome = bestMatch.flipped ? matched.away : matched.home;

    var awayScore = parseInt((shAway.score && (shAway.score.value || shAway.score)) || "0", 10) || 0;
    var homeScore = parseInt((shHome.score && (shHome.score.value || shHome.score)) || "0", 10) || 0;
    var awayTeamId = (shAway.team && shAway.team.id) ? String(shAway.team.id) : "";
    var homeTeamId = (shHome.team && shHome.team.id) ? String(shHome.team.id) : "";
    var awayAbbr = (shAway.team && shAway.team.abbreviation) || g.awayCode || "AWAY";
    var homeAbbr = (shHome.team && shHome.team.abbreviation) || g.homeCode || "HOME";

    var sit = compObj.situation || {};
    var possId = sit.possession ? String(sit.possession) : "";
    var possSide = null;
    if (possId && possId === awayTeamId) possSide = "away";
    else if (possId && possId === homeTeamId) possSide = "home";

    var ddText = sit.downDistanceText || sit.shortDownDistanceText || "";
    var downNum = (typeof sit.down === "number" && sit.down > 0) ? sit.down : null;
    var distNum = (typeof sit.distance === "number" && sit.distance >= 0) ? sit.distance : null;
    if (!downNum && ddText) {
      var md = ddText.match(/([1-4])(?:st|nd|rd|th)/i);
      if (md) downNum = parseInt(md[1], 10);
    }
    if (distNum === null && ddText) {
      var mdist = ddText.match(/&\s*(\d+|goal)/i);
      if (mdist) distNum = mdist[1].toLowerCase() === "goal" ? "Goal" : parseInt(mdist[1], 10);
    }

    var possText = sit.possessionText || "";
    var ylRaw = typeof sit.yardLine === "number" ? sit.yardLine : 50;
    var yl100 = parseBotSpotTextToYl100(possText, g, awayAbbr, homeAbbr, possSide, ylRaw);
    if (yl100 === null) yl100 = ylRaw;

    // Cancelled / postponed / suspended games are voided: never final, so never graded as a loss.
    var isVoid = /CANCEL|POSTPON|SUSPEND|FORFEIT/i.test(String(stType.name || ""));
    var isInProg = (stType.state === "in") && !isVoid;
    var isComp = (stType.completed === true) && !isVoid;
    if (isInProg) inProgressCount++;
    if (isComp) completedCount++;
    if (!isInProg && !isComp && matched.ev.date) {
      var kickMs = new Date(matched.ev.date).getTime();
      if (kickMs && (!nextKickoffMs || kickMs < nextKickoffMs)) nextKickoffMs = kickMs;
    }

    var qtr = (compObj.status && compObj.status.period) ? compObj.status.period : 0;
    var clk = stType.shortDetail || (isComp ? "Final" : "Scheduled");
    var lastPlayStr = (sit.lastPlay && sit.lastPlay.text) ? sit.lastPlay.text : "";

    var gidKey = String(g.id);
    gamesMap[gidKey] = {
      gameId: g.id,
      matchupKey: normalizeBotTeamKey(g.away) + "@" + normalizeBotTeamKey(g.home),
      score: { away: awayScore, home: homeScore, display: awayScore + "-" + homeScore },
      awayScore: awayScore,
      homeScore: homeScore,
      awayAbbr: awayAbbr,
      homeAbbr: homeAbbr,
      quarter: qtr,
      period: qtr,
      clock: clk,
      detail: clk,
      possession: possSide,
      possessionSide: possSide,
      possessionText: possText || formatBotYl100ToSpot(yl100, g),
      yardLine: ylRaw,
      yardLine100: yl100,
      prevYl100: yl100,
      down: downNum,
      distance: distNum,
      downDistanceText: ddText,
      isRedZone: sit.isRedZone === true,
      lastPlay: lastPlayStr,
      lastPlayText: lastPlayStr,
      inProgress: isInProg,
      completed: isComp,
      voided: isVoid,
      statusName: stType.name || "",
      eventId: matched.ev.id,
      finalDrive: null,
      lastScoringDrive: null
    };

    // Play-by-play summaries: live games every pass; finished games only on a forced
    // sync (week rollover archive), not every minute for the rest of the weekend.
    if (isInProg || (isComp && forceWrite)) {
      summaryQueue.push({
        gidKey: gidKey,
        game: g,
        eventId: matched.ev.id,
        awayTeamId: awayTeamId,
        homeTeamId: homeTeamId,
        awayAbbr: awayAbbr,
        homeAbbr: homeAbbr
      });
    }
  }

  // Parallel-fetch ESPN Game Summary Play-by-Play Drives for all live/completed games
  if (summaryQueue.length > 0) {
    try {
      var sumReqs = summaryQueue.map(function(sq) {
        return { url: ESPN_SUMMARY_BASE_URL + sq.eventId, muteHttpExceptions: true };
      });
      var sumResps = UrlFetchApp.fetchAll(sumReqs);
      for (var s = 0; s < sumResps.length; s++) {
        if (sumResps[s].getResponseCode() !== 200) continue;
        var sqItem = summaryQueue[s];
        var sumData = JSON.parse(sumResps[s].getContentText() || "{}");
        if (!sumData || !sumData.drives) continue;

        var rawDrives = [];
        if (Array.isArray(sumData.drives.previous)) rawDrives = sumData.drives.previous.slice();
        if (sumData.drives.current) rawDrives.push(sumData.drives.current);
        if (rawDrives.length === 0) continue;

        var finalDrv = parseBotSingleDrive(rawDrives[rawDrives.length - 1], sqItem.game, sqItem.awayTeamId, sqItem.homeTeamId, sqItem.awayAbbr, sqItem.homeAbbr, rawDrives.length);
        var lastScoringDrv = null;
        for (var dIdx = rawDrives.length - 1; dIdx >= 0; dIdx--) {
          var candDrv = parseBotSingleDrive(rawDrives[dIdx], sqItem.game, sqItem.awayTeamId, sqItem.homeTeamId, sqItem.awayAbbr, sqItem.homeAbbr, dIdx + 1);
          if (candDrv && candDrv.isScoringDrive) {
            lastScoringDrv = candDrv;
            break;
          }
        }

        var gEntry = gamesMap[sqItem.gidKey];
        if (gEntry && finalDrv) {
          gEntry.finalDrive = finalDrv;
          gEntry.lastScoringDrive = lastScoringDrv || finalDrv;
          if (gEntry.inProgress) {
            if (!gEntry.possessionSide && finalDrv.possessionSide) {
              gEntry.possession = finalDrv.possessionSide;
              gEntry.possessionSide = finalDrv.possessionSide;
            }
            if (typeof finalDrv.yl100 === "number") {
              gEntry.yardLine100 = finalDrv.yl100;
              gEntry.prevYl100 = typeof finalDrv.prevYl100 === "number" ? finalDrv.prevYl100 : finalDrv.yl100;
              gEntry.possessionText = finalDrv.endSpotText || gEntry.possessionText;
            }
            if (!gEntry.downDistanceText && finalDrv.downDistanceText) {
              gEntry.downDistanceText = finalDrv.downDistanceText;
            }
            if (!gEntry.lastPlay && finalDrv.lastPlays && finalDrv.lastPlays[0]) {
              gEntry.lastPlay = finalDrv.lastPlays[0].text;
              gEntry.lastPlayText = finalDrv.lastPlays[0].text;
            }
          }
        }
      }
    } catch (eSum) {
      botLog_("ESPN summary play-by-play fetch warning: " + eSum.message);
    }
  }

  // Playoff games take their teams from finished earlier games; the slate is saved when that changes.
  if (slateFromCloud) {
    var settled = settleBracketGames_(activeGames, gamesMap);
    if (settled) {
      patchFirebaseNode("", { customGames: settled });
      botLog_("✓ Playoff bracket: filled in teams from finished games");
    }
  }

  // Delta-check so we only write to `live_games/week_state` when a score, clock, spot, or play actually changes
  var digestParts = [];
  var sortedKeys = Object.keys(gamesMap).sort();
  for (var k = 0; k < sortedKeys.length; k++) {
    var gm = gamesMap[sortedKeys[k]];
    digestParts.push([
      gm.gameId,
      gm.awayScore,
      gm.homeScore,
      gm.clock,
      gm.possessionSide || "",
      gm.yardLine100,
      gm.downDistanceText || "",
      (gm.lastPlay || "").slice(0, 60)
    ].join(":"));
  }
  var newHash = curWeek + "__" + digestParts.join("||");
  var prevHash = scriptProps.getProperty("LAST_LIVE_STATE_HASH") || "";

  // Guards: never overwrite good scores with an empty map, and never move
  // live_games/week_state to an older week than it already shows.
  var highestWeek = parseInt(scriptProps.getProperty("LIVE_STATE_HIGHEST_WEEK") || "0", 10);
  var skippedReason = null;
  if (sortedKeys.length === 0) {
    skippedReason = "no slate games matched ESPN events";
  } else if (curWeek < highestWeek && !weekNumOverride) {
    skippedReason = "refusing to move week_state back from Week " + highestWeek + " to Week " + curWeek;
    recordBotError_(skippedReason);
  }

  var wroteToFirestore = false;
  if (!skippedReason && (forceWrite || newHash !== prevHash)) {
    var liveDocPayload = {
      currentWeek: curWeek,
      weekLabel: "Week " + curWeek,
      games: gamesMap,
      updatedAt: new Date().toISOString()
    };
    if (curWeek < highestWeek) {
      // Rollover archive pass for the outgoing week: keep week_state's week as-is.
      delete liveDocPayload.currentWeek;
      delete liveDocPayload.weekLabel;
    }
    wroteToFirestore = patchFirestoreDocUrl(FIRESTORE_LIVE_STATE_URL, liveDocPayload);
    if (wroteToFirestore) {
      scriptProps.setProperty("LAST_LIVE_STATE_HASH", newHash);
      if (curWeek > highestWeek) scriptProps.setProperty("LIVE_STATE_HIGHEST_WEEK", String(curWeek));
      botLog_("✓ Pushed live_games/week_state (" + sortedKeys.length + " games, " + inProgressCount + " live, " + completedCount + " final)");
    }
  }

  return {
    ok: true,
    skippedReason: skippedReason,
    nextKickoffMs: nextKickoffMs,
    week: curWeek,
    matchedGames: sortedKeys.length,
    inProgressCount: inProgressCount,
    completedCount: completedCount,
    wroteToFirestore: wroteToFirestore,
    gamesMap: gamesMap,
    updatedAt: new Date().toISOString()
  };
}

// Fills each bracket slot whose feeder game is final with its winner. Returns the new slate, or
// null when nothing changed. A game stays bracketOpen until both sides are known.
function settleBracketGames_(games, scores) {
  var byId = {};
  var changed = false;
  var out = games.map(function(g) {
    if (g && g.slots && g.bracketOpen) {
      var sides = g.slots.map(function(sl) {
        if (!sl.feed) return { team: sl.team, code: sl.code };
        var f = byId[String(sl.feed)];
        var ls = f && !f.bracketOpen && scores[String(f.id)];
        if (!ls || !ls.completed || Number(ls.awayScore) === Number(ls.homeScore)) return null;
        var awayWon = Number(ls.awayScore) > Number(ls.homeScore);
        return { team: awayWon ? f.away : f.home, code: awayWon ? f.awayCode : f.homeCode };
      });
      var ng = JSON.parse(JSON.stringify(g));
      if (sides[0]) { ng.away = sides[0].team; ng.awayCode = sides[0].code || ng.awayCode; }
      if (sides[1]) { ng.home = sides[1].team; ng.homeCode = sides[1].code || ng.homeCode; }
      if (sides[0] && sides[1]) delete ng.bracketOpen;
      if (ng.away !== g.away || ng.home !== g.home || !!ng.bracketOpen !== !!g.bracketOpen) { changed = true; g = ng; }
    }
    byId[String(g.id)] = g;
    return g;
  });
  return changed ? out : null;
}

// Firestore calls are made as the script owner (OAuth token with the datastore scope from
// appsscript.json). Owner/IAM-authenticated REST calls are not subject to security rules,
// so the bot keeps working when the rules stop accepting anonymous writes.
function firestoreAuthHeaders_() {
  return { Authorization: "Bearer " + ScriptApp.getOAuthToken() };
}

// Every Firestore write goes through here. Returns true only on HTTP 2xx; failures are
// logged and collected so they show up in live_games/bot_status instead of vanishing.
// Every player's app picks for `week` ({ profileKey: { picks, tiebreaker, displayName } }), read
// before the rollover so Past weeks can show them. Docs still on another week are left out.
function weekUserPicks_(week) {
  var out = {};
  try {
    var res = UrlFetchApp.fetch(FIRESTORE_USERS_URL + "?pageSize=300", { headers: firestoreAuthHeaders_(), muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) { recordBotError_("Past weeks: reading players' picks -> HTTP " + res.getResponseCode()); return out; }
    (JSON.parse(res.getContentText()).documents || []).forEach(function(d) {
      var u = fromFirestoreValue({ mapValue: { fields: d.fields || {} } }) || {};
      if (parseInt(u.currentWeek, 10) !== week || !u.picks || !Object.keys(u.picks).length) return;
      out[d.name.split("/").pop()] = { picks: u.picks, tiebreaker: u.tiebreaker || "", displayName: u.displayName || "" };
    });
  } catch (e) {
    recordBotError_("Past weeks: reading players' picks threw: " + e.message);
  }
  return out;
}

// New season: copies every finished week (shared_state's and pickem_v14_archives' week_N docs)
// to "s<season>_week_N" and deletes the week_N docs, so next season's weeks don't overwrite them.
function archiveSeason_(season, sharedArchives) {
  var base = FIRESTORE_BASE_URL + "/pickem_v14_archives/";
  var prefix = "s" + season + "_";
  var ok = Object.keys(sharedArchives || {}).every(function(k) {
    return !/^week_\d+$/.test(k) || patchFirestoreDocUrl(base + prefix + k, sharedArchives[k]);
  });
  var res = UrlFetchApp.fetch(base.slice(0, -1) + "?pageSize=300", { headers: firestoreAuthHeaders_(), muteHttpExceptions: true });
  if (!ok || res.getResponseCode() !== 200) {
    recordBotError_("New season: saving the " + season + " season history failed; will retry");
    return false;
  }
  return (JSON.parse(res.getContentText()).documents || []).every(function(d) {
    var id = d.name.split("/").pop();
    if (!/^week_\d+$/.test(id)) return true;
    var put = UrlFetchApp.fetch(base + prefix + id, { method: "patch", contentType: "application/json", payload: JSON.stringify({ fields: d.fields }), headers: firestoreAuthHeaders_(), muteHttpExceptions: true });
    if (put.getResponseCode() >= 300) { recordBotError_("New season: copying " + id + " failed; will retry"); return false; }
    UrlFetchApp.fetch(base + id, { method: "delete", headers: firestoreAuthHeaders_(), muteHttpExceptions: true });
    return true;
  });
}

function patchFirestoreDocUrl(docUrl, dataObj) {
  if (!docUrl || !dataObj) return false;
  var topKeys = Object.keys(dataObj);
  if (topKeys.length === 0) return false;
  var maskParams = topKeys.map(function(k) {
    return "updateMask.fieldPaths=" + encodeURIComponent(k);
  }).join("&");
  var fsDoc = toFirestoreValue(dataObj).mapValue;
  var docName = docUrl.split("/documents/")[1] || docUrl;
  try {
    var res = UrlFetchApp.fetch(docUrl + "?" + maskParams, {
      method: "patch",
      contentType: "application/json",
      payload: JSON.stringify(fsDoc),
      headers: firestoreAuthHeaders_(),
      muteHttpExceptions: true
    });
    var code = res.getResponseCode();
    if (code >= 200 && code < 300) return true;
    recordBotError_("PATCH " + docName + " [" + topKeys.join(",") + "] -> HTTP " + code + ": " + String(res.getContentText()).slice(0, 200));
  } catch (e) {
    recordBotError_("PATCH " + docName + " threw: " + e.message);
  }
  return false;
}

// ============================================================================
// RUN GUARDS & BOT STATUS
// ============================================================================
var BOT_RUN_ERRORS = [];

function recordBotError_(msg) {
  botLog_("❌ " + msg);
  BOT_RUN_ERRORS.push(String(msg).slice(0, 300));
}

// Every Logger.log line of this run, saved to bot_status so commissioners can read it in the app.
var BOT_RUN_LOG = [];
function botLog_(m) {
  BOT_RUN_LOG.push(new Date().toISOString().slice(11, 19) + " " + String(m).slice(0, 300));
  Logger.log(m);
}

// One run at a time per job. Triggers can overlap (a 1-minute trigger whose run takes
// longer than a minute, or a web-app call during a trigger run). The lease expires on
// its own after ttlSec so a run killed by the 6-minute limit can't block forever.
function acquireRunLease_(name, ttlSec) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return false;
  try {
    var props = PropertiesService.getScriptProperties();
    var key = "RUN_LEASE_" + name;
    var until = parseInt(props.getProperty(key) || "0", 10);
    if (until > Date.now()) return false;
    props.setProperty(key, String(Date.now() + ttlSec * 1000));
    return true;
  } finally {
    lock.releaseLock();
  }
}

function releaseRunLease_(name) {
  PropertiesService.getScriptProperties().deleteProperty("RUN_LEASE_" + name);
}

// Writes live_games/bot_status.<job> = { lastRunAt, lastSuccessAt, ok, errors, summary }.
// lastSuccessAt only moves forward on runs with no failed reads/writes.
function writeBotStatus_(job, summary) {
  var nowIso = new Date().toISOString();
  var props = PropertiesService.getScriptProperties();
  var ok = BOT_RUN_ERRORS.length === 0;
  if (ok) props.setProperty("LAST_SUCCESS_AT_" + job, nowIso);
  var entry = {
    lastRunAt: nowIso,
    lastSuccessAt: props.getProperty("LAST_SUCCESS_AT_" + job) || null,
    ok: ok,
    errors: BOT_RUN_ERRORS.slice(0, 10),
    log: BOT_RUN_LOG.slice(-60),
    summary: summary || {}
  };
  var payload = {};
  payload[job] = entry;
  var errorsBefore = BOT_RUN_ERRORS.length;
  patchFirestoreDocUrl(FIRESTORE_BASE_URL + "/live_games/bot_status", payload);
  BOT_RUN_ERRORS.length = errorsBefore;
}

// Spread -> win chance estimate. Same model as public/js/win-prob.js (spreadWinProbEstimate);
// used only when ESPN's predictor isn't available.
function spreadWinProbEstimate_(spread) {
  var s = Math.abs(parseFloat(spread) || 0);
  var fav = Math.min(0.92, 0.50 + s * 0.0235);
  return { fav: +fav.toFixed(2), dog: +(1 - fav).toFixed(2) };
}
