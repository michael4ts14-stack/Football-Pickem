// ============================================================================
// PICKS SCREEN UI: page head, clean pick cards, Quick picks / options menus,
// search toggle and the game detail sheet.
// Visual layer only. Picking still goes through pickSide(); saving, grading and
// sync are untouched.
// ============================================================================
var DETAIL_SHEET_GAME_ID = null;
var _detailSheetReturnFocus = null;

// ---------- Small helpers ----------
function parseKickParts(kick) {
  var str = String(kick || "").trim();
  if (!str) return { day: "", time: "", net: "" };

  // 1. Extract time: e.g. "11:00 AM", "2:30 PM"
  var timeMatch = str.match(/\b(\d{1,2}:\d{2}\s*[AP]M)\b/i);
  var time = timeMatch ? timeMatch[1].toUpperCase() : "";
  if (!timeMatch) {
    // Week 13+ forms write "Friday, 11/27 - 11:00 CBS" with no AM/PM: kickoffs at 11 are morning
    // games, 12 through 10 afternoon or night.
    timeMatch = str.match(/\b(\d{1,2}):(\d{2})\b(?!\s*[AP]M)/i);
    if (timeMatch) time = parseInt(timeMatch[1], 10) + ":" + timeMatch[2] + (parseInt(timeMatch[1], 10) === 11 ? " AM" : " PM");
  }

  // 2. Extract day of week: e.g. "Sat", "Saturday", "Fri"
  var dayMatch = str.match(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i);
  var day = dayMatch ? (dayMatch[1].charAt(0).toUpperCase() + dayMatch[1].slice(1, 3).toLowerCase()) : "";

  // 3. Extract network (everything after time, minus time zones, bullets, dashes)
  var net = "";
  if (timeMatch) {
    var afterTime = str.slice(timeMatch.index + timeMatch[0].length);
    net = afterTime.replace(/\b(CST|CDT|CT|EST|EDT|ET)\b/gi, "")
                   .replace(/^[•\s\-\:\/]+/, "")
                   .replace(/[•\s\-\:\/]+$/, "")
                   .trim();
  } else if (!day && str) {
    time = str;
  }

  return { day: day, time: time || str, net: net };
}

function parseTeamRecord(rec) {
  // "#22 • 6-1" -> { rank: "22", record: "6-1" }
  var str = String(rec || "");
  var rank = (str.match(/#\s*(\d+)/) || [])[1] || "";
  var record = (str.match(/(\d+-\d+)/) || [])[1] || "";
  return { rank: rank, record: record };
}

function spreadForTeam(g, teamName) {
  // Returns "−3.5" for the favorite, "" for the underdog (as in the design), from the locked Monday line.
  var line = String(g.mondayPoolLine || g.poolLine || "");
  var m = line.match(/^(.*?)\s*([-+]?\d+(?:\.\d+)?)\s*$/);
  if (!m) return "";
  var favName = m[1].trim();
  var num = Math.abs(parseFloat(m[2]));
  if (!favName || isNaN(num) || num === 0) return num === 0 ? "PK" : "";
  return isSameTeamPick(favName, teamName, g) ? ("−" + num) : "";
}

function teamShortCode(g, isAway, espnId) {
  var info = espnId && ESPN_TEAM_INFO[espnId];
  if (info && info.abbr) return info.abbr;
  var code = isAway ? (g.awayCode || g.away) : (g.homeCode || g.home);
  return String(code || "").replace(/[^A-Za-z&]/g, "").slice(0, 4).toUpperCase();
}

function teamLogoHtml(g, isAway) {
  var name = isAway ? g.away : g.home;
  var espnId = null;
  try { espnId = lookupEspnTeamId(name, g, isAway); } catch (e) {}
  var info = espnId && ESPN_TEAM_INFO[espnId];
  var code = escapeShellHtml(teamShortCode(g, isAway, espnId));
  var bg = (info && info.color) ? (' style="--team-color:' + info.color + ';"') : '';
  var img = "";
  if (espnId) {
    var variant = getAppTheme() === "light" ? "500" : "500-dark";
    img = '<img src="https://a.espncdn.com/i/teamlogos/ncaa/' + variant + '/' + espnId + '.png" alt="" loading="lazy" onerror="this.remove()" />';
  }
  return '<span class="team-logo' + (info && info.color ? ' has-color' : '') + '"' + bg + ' aria-hidden="true"><span class="team-logo-code">' + code + '</span>' + img + '</span>';
}

function getMyPicksMap() {
  return (state[activeProfile] && state[activeProfile].picks) ? state[activeProfile].picks : {};
}

function initialsFromName(name) {
  var parts = String(name || "").replace(/[^A-Za-z0-9 ]/g, " ").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function gameStatusHtml(g) {
  var ls = LIVE_SCORES[g.id];
  if (ls && ls.completed) {
    return '<span class="game-status">Final · ' + ls.awayScore + '–' + ls.homeScore + '</span>';
  }
  if (ls && ls.inProgress) {
    return '<span class="game-status is-live"><span class="live-dot" aria-hidden="true"></span>' + escapeShellHtml(ls.detail || "Live") + ' · ' + ls.awayScore + '–' + ls.homeScore + '</span>';
  }
  var k = parseKickParts(g.kick);
  return '<span class="game-status">' + escapeShellHtml((k.day ? k.day + " " : "") + k.time) + '</span>';
}

// "Leading" / "Trailing" / "Won" / "Lost" for your pick, from getGameSituation.
var PICK_STATUS_WORDS = { leading: ["Leading", "is-win"], trailing: ["Trailing", "is-loss"], tied: ["Tied", ""], won: ["Won", "is-win"], lost: ["Lost", "is-loss"] };
function pickStatusWordHtml(sit) {
  var w = sit && PICK_STATUS_WORDS[sit.myPickStatus];
  return w ? '<span class="pick-status ' + w[1] + '">' + w[0] + '</span>' : '';
}

// ---------- Pick cards ----------
function teamPickButtonHtml(g, isAway, pickedName, isLocked, ownInfo) {
  var name = isAway ? g.away : g.home;
  var pts = isAway ? (g.mondayAwayPts || g.awayPts || 1) : (g.mondayHomePts || g.homePts || 1);
  var prob = isAway ? getTeamWinProb(g, "away") : getTeamWinProb(g, "home");
  var rec = parseTeamRecord(isAway ? g.awayRec : g.homeRec);
  var spread = spreadForTeam(g, name);
  var subParts = [];
  if (rec.rank) subParts.push("#" + rec.rank);
  if (rec.record) subParts.push(rec.record);
  if (spread) subParts.push(spread);

  // Stats line: the multiplier for everyone (win % lives only in the ESPN bar under the game);
  // EV and leverage in Advanced mode, marked "est." when ESPN has no predictor yet.
  var stats = [];
  if (!SIMPLE_UI_MODE) {
    var estimated = isWinProbEstimated(g);
    var estTip = estimated ? ' title="Estimated from the spread; ESPN data not available yet."' : '';
    stats.push('<span' + estTip + '>EV ' + (prob * pts).toFixed(2) + (estimated ? ' est.' : '') + '</span>');
    var lev = ownInfo ? (isAway ? ownInfo.awayLev : ownInfo.homeLev) : 0;
    if (lev >= 10) stats.push('<span' + estTip + '>+' + lev + '% lev' + (estimated ? ' est.' : '') + '</span>');
  }

  var picked = !!pickedName && isSameTeamPick(pickedName, name, g);
  var inj = countTeamInjuries(isAway ? g.awayInj : g.homeInj);
  var injText = [inj.out ? inj.out + " out" : "", inj.q ? inj.q + " questionable" : ""].filter(Boolean).join(", ");
  var injIcon = injText
    ? '<span class="inj-icon' + (inj.out ? ' is-out' : '') + '" title="Injuries: ' + injText + '"><i data-lucide="bandage"></i></span>'
    : '';
  var label = (picked ? "Picked: " : "Pick ") + name + ", " + pts + "x" + (injText ? ", injuries: " + injText : "");
  return '<button type="button" class="team-pick ' + (isAway ? 'is-away' : 'is-home') + (picked ? ' is-picked' : '') + (isLocked ? ' is-locked' : '') + '"' +
      ' aria-pressed="' + picked + '" aria-label="' + escapeShellHtml(label) + '" onclick="pickSide(' + g.id + ', ' + (isAway ? 1 : 2) + ')">' +
    teamLogoHtml(g, isAway) +
    '<span class="team-pick-text">' +
      '<span class="team-pick-name-row"><span class="team-pick-name">' + escapeShellHtml(name) + '</span>' + injIcon + '</span>' +
      '<span class="team-pick-sub">' + escapeShellHtml(subParts.join(" · ")) + '</span>' +
      '<span class="team-pick-stats"><span class="mult-badge mult-' + pts + '">' + pts + 'x</span>' + stats.join("") + '</span>' +
    '</span>' +
  '</button>';
}

// Bowl Season playoff game: one spot per bracket slot, laid out like a regular card (first slot
// left, second right). A slot holds the team your bracket sends there, or, while its feeder game
// has no pick, a disabled spot naming that game with the teams that could arrive.
function bracketPickButtonsHtml(g, pickedName, isLocked) {
  var picksMap = getMyPicksMap() || {};
  var opts = bracketOptionsFor(g, picksMap);
  var pts = g.mult || g.mondayAwayPts || g.awayPts || 1;
  var slots = g.slots || opts.map(function(t) { return { team: t }; });
  var html = slots.map(function(sl, si) {
    var side = si === 0 ? " is-away" : " is-home";
    var f = sl.feed ? findGameById(sl.feed) : null;
    var team = f ? getResolvedPickForGame(picksMap, f, false) : sl.team;
    team = team ? choicePickTeam(team, g) : null;
    if (!team || opts.indexOf(team) === -1) {
      var label = f ? (f.choices ? (f.bowl || "the earlier playoff game") : (f.away + " vs " + f.home)) : "the earlier playoff games";
      var could = f ? bracketWinners(f).slice(0, 4).map(function(x) { return x.team + " " + Math.round(x.p * 100) + "%"; }).join(" · ") : "";
      return '<button type="button" class="team-pick is-waiting' + side + '" disabled aria-disabled="true">' +
        '<span class="team-pick-text">' +
          '<span class="team-pick-name-row"><span class="team-pick-name">' + escapeShellHtml(f && f.choices && f.bowl ? f.bowl + " winner" : "Winner") + '</span></span>' +
          '<span class="team-pick-sub">Pick ' + escapeShellHtml(label) + ' first</span>' +
          (could ? '<span class="team-pick-stats" title="Chance each team gets here (later rounds est. 50/50)">' + escapeShellHtml(could) + '</span>' : '') +
        '</span></button>';
    }
    var picked = !!pickedName && isSameTeamPick(pickedName, team, g);
    var idx = -1;
    for (var i = 0; i < g.choices.length; i++) if (g.choices[i].team === team) idx = i;
    var src = bracketTeamSource(team);
    var rec = src ? parseTeamRecord(src.isAway ? src.g.awayRec : src.g.homeRec) : {};
    var sub = [rec.rank ? "#" + rec.rank : "", /^\d{1,2}-\d{1,2}$/.test(rec.record || "") ? rec.record : ""].filter(Boolean).join(" · ");
    var reach = bracketReachProb(team, g);
    var stats = '<span class="mult-badge mult-' + Math.min(pts, 4) + '">' + pts + 'x</span>';
    if (!SIMPLE_UI_MODE) {
      var tip = ' title="No line until this matchup is set: chance to get here from your earlier games, times an even 50% to win it."';
      stats += (reach < 1 ? '<span' + tip + '>Reach ' + Math.round(reach * 100) + '%</span>' : '') +
        '<span' + tip + '>EV ' + (pts * reach * 0.5).toFixed(2) + ' est.</span>';
    }
    return '<button type="button" class="team-pick' + side + (picked ? ' is-picked' : '') + (isLocked ? ' is-locked' : '') + '"' +
        ' aria-pressed="' + picked + '" aria-label="' + escapeShellHtml((picked ? "Picked: " : "Pick ") + team + ", " + pts + "x") + '" onclick="pickBracketTeam(' + g.id + ', ' + idx + ')">' +
      (src ? teamLogoHtml(src.g, src.isAway) : '') +
      '<span class="team-pick-text">' +
        '<span class="team-pick-name-row"><span class="team-pick-name">' + escapeShellHtml(team) + '</span></span>' +
        '<span class="team-pick-sub">' + escapeShellHtml(sub) + '</span>' +
        '<span class="team-pick-stats">' + stats + '</span>' +
      '</span>' +
    '</button>';
  }).join("");
  return html || '<p class="bracket-note">Pick the earlier playoff games first.</p>';
}

function countTeamInjuries(list) {
  var out = 0, q = 0;
  (list || []).forEach(function(it) {
    if (!it) return;
    if (it.st === "OUT") out++;
    else if (it.st === "QUESTIONABLE") q++;
  });
  return { out: out, q: q };
}

function countInjuryFlags(g) {
  var out = 0, q = 0;
  [g.awayInj, g.homeInj].forEach(function(list) {
    (list || []).forEach(function(it) {
      if (!it) return;
      if (it.st === "OUT") out++;
      else if (it.st === "QUESTIONABLE") q++;
    });
  });
  return { out: out, q: q };
}

// Head-to-head target's pick for one game: { name, text } (respects their privacy settings).
function h2hPickForGame(cmp, g) {
  if (!cmp) return null;
  var hiddenForGame = cmp.isHiddenForGame ? cmp.isHiddenForGame(g.id) : false;
  if (hiddenForGame) return { name: cmp.shortName || cmp.name, text: "Hidden", pick: null };
  var pick = cmp.hasPicks ? getResolvedPickForGame(cmp.picks, g, !cmp.isPoolMember) : null;
  return { name: cmp.shortName || cmp.name, text: pick || "No pick yet", pick: pick };
}

// Same rules as the original research-card filters, plus Missing.
function gamePassesPicksFilter(g, myPick, q, ownInfo, h2h) {
  var aPts = g.mondayAwayPts || g.awayPts || 1;
  var hPts = g.mondayHomePts || g.homePts || 1;
  var maxPts = Math.max(aPts, hPts);
  if (currentFilter === "missing" && myPick) return false;
  if (currentFilter === "2x" && maxPts !== 2) return false;
  if (currentFilter === "3x" && maxPts !== 3) return false;
  if (currentFilter === "inj") {
    var flags = countInjuryFlags(g);
    if (!(g.keyInjHeader || computeKeyInjHeaderFromLists(g)) && flags.out === 0 && flags.q === 0) return false;
  }
  if (currentFilter === "plusev" || currentFilter === "ev") {
    var awayEV = getTeamWinProb(g, "away") * g.awayPts, homeEV = getTeamWinProb(g, "home") * g.homePts;
    var plusEvDog = (g.awayPts > 1 && awayEV >= 0.65) || (g.homePts > 1 && homeEV >= 0.65);
    var tier = String(g.tier || "");
    if (!(plusEvDog || tier.indexOf("Multiplier") !== -1 || tier.indexOf("Sharp") !== -1 || tier.indexOf("Contrarian") !== -1)) return false;
  }
  if (currentFilter === "leverage" && !(ownInfo && ownInfo.isHighLeverage)) return false;
  if (currentFilter === "sway" && !g.sway && !g.cliffTrap) return false;
  if (currentFilter === "diffs") {
    if (!myPick || !h2h || !h2h.pick || isSameTeamPick(myPick, h2h.pick, g)) return false;
  }
  if (q) {
    var l5Opps = getTeamLog(g.away).l5.concat(getTeamLog(g.home).l5).map(function(x) { return x.opp; }).join(" ");
    var hay = (g.away + " " + g.home + " " + g.awayCode + " " + g.homeCode + " " + (g.mondayPoolLine || g.poolLine || "") + " " + l5Opps + " " + (g.rationale || "") + " " +
      (g.awayInj || []).map(function(x) { return (x.p || "") + " " + (x.note || ""); }).join(" ") + " " +
      (g.homeInj || []).map(function(x) { return (x.p || "") + " " + (x.note || ""); }).join(" ")).toLowerCase();
    if (hay.indexOf(q) === -1) return false;
  }
  return true;
}

var PICK_SHEET_HEADS = ["Bowl games", "First round", "Quarterfinals · 2x", "Semifinals · 3x", "National Championship · 4x"];

function renderPickCardsHtml() {
  if (isAwaitingFirstSlate()) {
    return CLOUD_LOAD_TIMED_OUT
      ? '<p class="empty-note">Can\'t reach the pool right now. Picks open once this week\'s games load.</p>'
      : '<p class="empty-note">Loading this week\'s games…</p>';
  }
  ensureMondayLockedOddsOnGames();
  var qEl = document.getElementById("team-search");
  var q = (qEl ? qEl.value : "").trim().toLowerCase();
  var picks = getMyPicksMap();
  var hidden = isProfileHiddenFromViewer(activeProfile, null);
  var userLocked = isCurrentProfileManuallyLocked();
  var cmp = null;
  try { cmp = resolveCompareTargetDescriptor(); } catch (e) {}
  var openPanels = (SIMPLE_CARD_LAYOUT_STYLE === "detailed");
  var html = "";

  var order = pickSheetOrder();
  var hasBracket = order.length && bracketRound(order[0]) >= 0;
  var lastHead = null;
  if (hasBracket) html += '<h2 class="pick-section-title">College Football Playoff</h2>' + bracketTreeHtml(hidden ? {} : picks, null, true);
  for (var i = 0; i < order.length; i++) {
    var g = order[i];
    if (hasBracket && bracketRound(g) >= 0) continue; // picked in the bracket above
    var myPick = hidden ? null : getResolvedPickForGame(picks, g, false);
    var ownInfo = null;
    try { ownInfo = getGamePoolOwnership(g); } catch (e1) {}
    var h2h = h2hPickForGame(cmp, g);
    if (!gamePassesPicksFilter(g, myPick, q, ownInfo, h2h)) continue;

    var commishLocked = isGameLockedByCommissioner(g.id);
    var locked = commishLocked || userLocked;
    var k = parseKickParts(g.kick);
    var matchup = g.away + " at " + g.home;
    var commonMap = getCommonOpponentsMap(g.away, g.home);
    var commonCount = Object.keys(commonMap).length;
    var ls = LIVE_SCORES[g.id];

    // Pool split + head-to-head, always visible.
    var infoParts = [];
    // Pool split stays hidden until the game locks (Friday 9 PM CT by default).
    var showPoolSplit = commishLocked && ownInfo && ownInfo.total;
    if (showPoolSplit) {
      infoParts.push('<span class="card-info-item"><span class="card-info-label">Pool</span> ' +
        escapeShellHtml(g.awayCode) + ' ' + ownInfo.awayPct + '% · ' + escapeShellHtml(g.homeCode) + ' ' + ownInfo.homePct + '%</span>');
    }
    // Head-to-head is an Advanced feature, and only with a chosen target (h2h is null without one).
    if (h2h && !SIMPLE_UI_MODE) {
      var isDiff = !!(myPick && h2h.pick && !isSameTeamPick(myPick, h2h.pick, g));
      infoParts.push('<span class="card-info-item"><span class="card-info-label">' + escapeShellHtml(h2h.name) + '</span> ' + escapeShellHtml(h2h.text) +
        (isDiff ? ' <span class="diff-tag">Diff</span>' : '') + '</span>');
    }
    var poolBar = showPoolSplit
      ? '<div class="pool-bar" aria-hidden="true"><span style="width:' + ownInfo.awayPct + '%"></span></div>'
      : '';

    // Advanced-only flags on the meta row.
    var advFlags = "";
    if (!SIMPLE_UI_MODE) {
      if (g.sway) advFlags += '<span class="card-flag">Sway</span>';
      if (g.cliffTrap) advFlags += '<span class="card-flag">Trap</span>';
      if (ownInfo && ownInfo.isHighLeverage) advFlags += '<span class="card-flag">Leverage ' + escapeShellHtml(ownInfo.bestLevCode) + '</span>';
    }

    var fieldHtml = "";
    if (!SIMPLE_UI_MODE && ((ls && (ls.inProgress || ls.completed)) || DEMO_FIELD_PREVIEW)) {
      try { fieldHtml = '<div class="card-field">' + renderInteractiveFieldTrackerHtml(g, ls || null) + '</div>'; } catch (e2) {}
    }

    var alert = liveAlertForGame(g);
    if (hasBracket) { // Bowl Season: the playoff first, by round, then the other bowls
      var head = PICK_SHEET_HEADS[bracketRound(g) + 1];
      if (head !== lastHead) {
        html += bracketRound(g) < 0 ? '<h2 class="pick-section-title">Bowl games</h2>' : '<h3 class="pick-round-title">' + head + '</h3>';
        lastHead = head;
      }
    }
    html +=
      '<article class="pick-card' + (myPick ? '' : ' is-missing') + liveAlertClass(alert) + '" id="game-card-' + g.id + '" aria-label="' + escapeShellHtml(matchup) + '" onclick="onPickCardClick(event, ' + g.id + ')">' +
        liveAlertBadgesHtml(alert) +
        '<button type="button" class="pick-card-meta" onclick="openGameDetail(' + g.id + ')" aria-label="Details for ' + escapeShellHtml(matchup) + '">' +
          gameStatusHtml(g) +
          pickStatusWordHtml(getGameSituation(ls, g, myPick ? picks : null)) +
          '<span class="pick-card-net">' +
            (typeof upsetAlertFor === "function" && upsetAlertFor(g, ownInfo) ? '<span class="card-flag is-alert">Upset alert</span>' : '') +
            advFlags +
            (commishLocked ? '<span class="lock-flag"><i data-lucide="lock"></i>Locked</span>' : '') +
            escapeShellHtml(k.net) + '<i data-lucide="chevron-right"></i>' +
          '</span>' +
        '</button>' +
        (g.choices
          ? '<p class="bracket-note">' + escapeShellHtml((g.bowl ? g.bowl + " · " : "") + (g.mult || 1) + "x points · follows your bracket") +
              (myPick && g.choices && !isSameTeamPick(myPick, g.away, g) && !isSameTeamPick(myPick, g.home, g) && !g.bracketOpen ? ' · <strong>Your pick ' + escapeShellHtml(myPick) + ' is out</strong>' : '') + '</p>' +
            '<div class="pick-card-teams is-bracket">' + bracketPickButtonsHtml(g, myPick, locked) + '</div>'
          : (typeof feedsBracketGame === "function" && feedsBracketGame(g)
              ? '<p class="bracket-note">' + escapeShellHtml((g.bowl ? g.bowl + " · " : "") + "your winner moves on in your bracket") + '</p>' : '') +
            '<div class="pick-card-teams">' +
              teamPickButtonHtml(g, true, myPick, locked, ownInfo) +
              teamPickButtonHtml(g, false, myPick, locked, ownInfo) +
            '</div>') +
        (typeof matchupCardLineHtml === "function" && !g.bracketOpen ? matchupCardLineHtml(g) : '') +
        poolBar +
        (infoParts.length ? '<div class="card-info">' + infoParts.join("") + '</div>' : '') +
        '<div class="pick-card-extras">' +
          '<button type="button" class="link-btn" onclick="toggleCardIdx(' + g.id + ', 2)">Last 5' + (commonCount ? ' · ' + commonCount + ' common' : '') + '</button>' +
          (!SIMPLE_UI_MODE ? '<button type="button" class="link-btn" onclick="toggleCardIdx(' + g.id + ', 1)">Insights</button>' : '') +
        '</div>' +
        '<div id="l5-' + g.id + '" class="dual-panel ' + ((showAllL5 || openPanels) ? '' : 'hidden') + '">' + renderL5Column(g.away, g.awayRec, commonMap) + renderL5Column(g.home, g.homeRec, commonMap) + '</div>' +
        (!SIMPLE_UI_MODE ? renderInsightsPanel(g) : '') +
        fieldHtml +
      '</article>';
  }
  if (!html) {
    html = (currentFilter === "diffs" && !cmp)
      ? compareChooserHtml("Pick someone to see where your picks differ")
      : '<p class="empty-note">' + (currentFilter === "missing" ? "Every game has a pick." : "No games match that filter.") + '</p>';
  }
  return html;
}

// ---------- Page head ----------
function updatePicksHead() {
  var picks = getMyPicksMap();
  var total = GAMES.length;
  var done = countMatchingPicksForSlate(picks, GAMES).matched;
  var complete = total > 0 && done >= total;

  var txt = document.getElementById("picks-progress-text");
  if (txt) txt.innerHTML = '<strong>' + done + '</strong> of ' + total + ' picked';
  var bar = document.getElementById("picks-progress-bar");
  if (bar) bar.style.width = (total ? Math.round(done / total * 100) : 0) + "%";
  var wrap = document.getElementById("picks-progress-bar-wrap");
  if (wrap) { wrap.setAttribute("aria-valuemax", total); wrap.setAttribute("aria-valuenow", done); }

  // One main button: "Lock picks" until you lock them, then "Send picks" (opens the official form).
  var sendMode = typeof primaryPicksActionIsSend === "function" && primaryPicksActionIsSend();
  var pastWeek = typeof VIEWING_ARCHIVE_KEY !== "undefined" && VIEWING_ARCHIVE_KEY;
  var subLabel = pastWeek ? "Back to Week " + liveWeekNum() : (sendMode ? "Send picks" : "Lock picks");
  ["btn-submit-desk", "btn-submit-picks"].forEach(function(id) {
    var b = document.getElementById(id);
    if (!b) return;
    b.textContent = subLabel;
    b.classList.toggle("is-ready", !pastWeek && (sendMode || complete));
    b.title = sendMode ? "Open the official Separated at Turf form with your picks filled in" : (complete ? "Lock your picks and get a receipt" : done + " of " + total + " picked");
  });

  var lockText = document.getElementById("simple-lock-deadline-pill");
  var eyeLock = document.getElementById("picks-eyebrow-lock");
  if (eyeLock && lockText) eyeLock.textContent = lockText.textContent;
  var eyePhone = document.getElementById("picks-eyebrow");
  if (eyePhone) eyePhone.textContent = (typeof VIEWING_ARCHIVE_KEY !== "undefined" && VIEWING_ARCHIVE_KEY) ? "Past week" : "Separated at Turf";

  var nameEl = document.getElementById("top-profile-name");
  var ini = document.getElementById("top-profile-initials");
  var av = document.getElementById("top-profile-pill");
  var signedIn = isSignedInUser();
  if (ini) {
    if (signedIn && nameEl) ini.textContent = initialsFromName(nameEl.textContent);
    else ini.innerHTML = '<i data-lucide="user-round"></i>';
  }
  if (av) {
    av.classList.toggle("is-guest", !signedIn);
    av.setAttribute("aria-label", signedIn && nameEl ? ("Account: " + nameEl.textContent) : "Guest: sign in or create an account");
  }

  var tbTitle = document.getElementById("tb-card-matchup");
  if (tbTitle) {
    var tbGame = null;
    try { tbGame = resolveTiebreakerGame(); } catch (e) {}
    tbTitle.textContent = tbGame
      ? (tbGame.away + " at " + tbGame.home + " · total points, highest score first (e.g. 28-24)")
      : "Total points, highest score first (e.g. 28-24)";
  }

  var sb = document.getElementById("sandbox-note");
  if (sb) {
    if (activeProfile === "test" && AUTH_SESSION) {
      sb.hidden = false;
      sb.innerHTML = '<span>Sandbox: these picks are only a what-if and are never submitted.</span>' +
        '<button type="button" class="link-btn" onclick="switchProfile(getMyInstanceProfileKey())">Back to my picks</button>';
    } else {
      sb.hidden = true;
      sb.innerHTML = "";
    }
  }

  var lockLbl = document.getElementById("menu-lock-label");
  if (lockLbl) lockLbl.textContent = isCurrentProfileManuallyLocked() ? "Unlock picks" : "Lock picks";

  var weekLbl = state.weekLabel || ("Week " + (state.currentWeek || ""));
  var eyes = document.querySelectorAll(".week-eyebrow");
  for (var e = 0; e < eyes.length; e++) eyes[e].textContent = weekLbl;
}

// ---------- Menus ----------
function closeMenus() {
  var menus = document.querySelectorAll(".menu");
  for (var i = 0; i < menus.length; i++) menus[i].hidden = true;
  var triggers = document.querySelectorAll('[aria-haspopup="true"]');
  for (var j = 0; j < triggers.length; j++) triggers[j].setAttribute("aria-expanded", "false");
}

function toggleMenu(menuId, trigger) {
  var menu = document.getElementById(menuId);
  if (!menu) return;
  var willOpen = menu.hidden;
  closeMenus();
  if (willOpen) {
    menu.hidden = false;
    if (trigger) trigger.setAttribute("aria-expanded", "true");
    var first = menu.querySelector("button");
    if (first) first.focus();
  }
}

document.addEventListener("click", function(ev) {
  if (!ev.target.closest || ev.target.closest(".menu-wrap")) return;
  closeMenus();
});

function togglePicksSearch(force) {
  var row = document.getElementById("picks-search-row");
  var btn = document.getElementById("btn-picks-search");
  if (!row) return;
  var open = (typeof force === "boolean") ? force : row.classList.contains("hidden");
  row.classList.toggle("hidden", !open);
  if (btn) btn.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) {
    var inp = document.getElementById("team-search");
    if (inp) inp.focus();
  }
}

// ---------- Game detail sheet ----------
// A click anywhere on a game card opens its details, except on the card's own controls
// (team pick buttons, links, the Last 5 / Insights panels and the live field).
function onPickCardClick(e, gameId) {
  var t = e && e.target;
  if (t && t.closest && t.closest("button, a, input, select, textarea, label, .dual-panel, .insights-grid, .card-field")) return;
  if (window.getSelection && String(window.getSelection())) return; // selecting text, not clicking
  openGameDetail(gameId);
}

function openGameDetail(gameId) {
  var g = findGameById(gameId);
  var bd = document.getElementById("detail-sheet-backdrop");
  if (!g || !bd) return;
  DETAIL_SHEET_GAME_ID = g.id;
  if (typeof loadInjuryReports === "function") loadInjuryReports(false);
  enrichGameInjuries(g);
  _detailSheetReturnFocus = document.activeElement;
  renderGameDetailSheet();
  // The body is reused for every game: start at the top, not where the last game was scrolled.
  var body = document.getElementById("detail-sheet-body");
  if (body) body.scrollTop = 0;
  bd.hidden = false;
  var closeBtn = document.getElementById("detail-sheet-close");
  if (closeBtn) closeBtn.focus();
}

// "Source: RotoWire · updated 2h ago" under a game's injuries, when there's a report for either team.
function injurySourceHtml(g) {
  var a = injuryReportFor(g.away), h = injuryReportFor(g.home);
  var at = [a && a.updatedAt, h && h.updatedAt].filter(Boolean).sort().pop();
  if (!at) return "";
  return '<p class="sheet-meta" style="margin-top:6px;">Source: ' + escapeShellHtml((INJURY_REPORTS && INJURY_REPORTS.source) || "injury report") + ' · updated ' + escapeShellHtml(formatAgo(at)) + '. Teams post reports through the week; a team with none listed has nothing reported yet.</p>';
}

// Commissioners: add or remove a player who opted out (portal, draft) or is out. Bowl opt-outs
// are in no feed, so this is how they reach every player's game sheet.
var AVAIL_STATUSES = [["OPTED OUT", "Opted out"], ["OPTED OUT|Transfer portal", "Transfer portal"], ["OPTED OUT|NFL Draft", "NFL Draft"], ["OUT", "Out (injury)"], ["QUESTIONABLE", "Questionable"]];
function availabilityEditorHtml(g) {
  if (typeof isVerifiedCommissioner !== "function" || !isVerifiedCommissioner()) return "";
  var rows = "";
  [g.away, g.home].forEach(function(team) {
    manualAvailabilityFor(team).forEach(function(it, i) {
      rows += '<li>' + escapeShellHtml(team + ": " + it.p + " · " + it.st + (it.note ? " · " + it.note : "")) +
        ' <button type="button" class="link-btn" onclick="removeAvailabilityNote(' + g.id + ',' + (team === g.away ? 1 : 2) + ',' + i + ')">Remove</button></li>';
    });
  });
  return '<details class="avail-editor"' + (rows ? ' open' : '') + '><summary>Commissioner: add an opt-out or out</summary>' +
    (rows ? '<ul class="avail-list">' + rows + '</ul>' : '') +
    '<div class="avail-form">' +
      '<select id="avail-team" aria-label="Team"><option value="1">' + escapeShellHtml(g.away) + '</option><option value="2">' + escapeShellHtml(g.home) + '</option></select>' +
      '<input type="text" id="avail-player" class="search-input" placeholder="Player name" aria-label="Player name" />' +
      '<input type="text" id="avail-pos" class="search-input" placeholder="Pos (QB)" aria-label="Position" maxlength="5" />' +
      '<select id="avail-status" aria-label="Status">' + AVAIL_STATUSES.map(function(s) { return '<option value="' + s[0] + '">' + s[1] + '</option>'; }).join('') + '</select>' +
      '<input type="text" id="avail-note" class="search-input" placeholder="Note (optional)" aria-label="Note" />' +
      '<button type="button" class="btn-sm" onclick="addAvailabilityNote(' + g.id + ')">Add</button>' +
    '</div></details>';
}
function availabilityChanged_() {
  saveCommissionerConfigToCloud();
  GAMES.forEach(function(x) { enrichGameInjuries(x); });
  if (typeof renderGameDetailSheet === "function") renderGameDetailSheet();
  if (typeof renderGames === "function") renderGames();
}
function addAvailabilityNote(gameId) {
  var g = findGameById(gameId), v = function(id) { var el = document.getElementById(id); return el ? String(el.value || "").trim() : ""; };
  if (!g) return;
  var p = v("avail-player");
  if (!p) { showAppToast("Enter the player's name."); return; }
  var team = v("avail-team") === "2" ? g.home : g.away;
  var st = v("avail-status").split("|"), note = [st[1], v("avail-note")].filter(Boolean).join(" · ");
  var cfg = ensureCommissionerConfig();
  if (!cfg.availabilityNotes) cfg.availabilityNotes = {};
  var list = (cfg.availabilityNotes[team] || []).filter(function(it) { return String(it.p).toLowerCase() !== p.toLowerCase(); });
  list.push({ p: p.slice(0, 60), pos: v("avail-pos").toUpperCase().slice(0, 5), st: st[0], note: note.slice(0, 120), addedAt: new Date().toISOString() });
  cfg.availabilityNotes[team] = list;
  availabilityChanged_();
  showAppToast("Added " + p + " (" + team + ") for everyone.");
}
function removeAvailabilityNote(gameId, side, idx) {
  var g = findGameById(gameId), cfg = ensureCommissionerConfig();
  if (!g || !cfg.availabilityNotes) return;
  var team = side === 2 ? g.home : g.away;
  var hit = manualAvailabilityFor(team)[idx];
  if (!hit) return;
  Object.keys(cfg.availabilityNotes).forEach(function(t) {
    if (injuryTeamKey(t) === injuryTeamKey(team)) cfg.availabilityNotes[t] = cfg.availabilityNotes[t].filter(function(it) { return it.p !== hit.p; });
  });
  availabilityChanged_();
}

function closeGameDetail() {
  var bd = document.getElementById("detail-sheet-backdrop");
  if (bd) bd.hidden = true;
  DETAIL_SHEET_GAME_ID = null;
  if (_detailSheetReturnFocus && _detailSheetReturnFocus.focus) _detailSheetReturnFocus.focus();
  _detailSheetReturnFocus = null;
}

function renderGameDetailSheet() {
  if (DETAIL_SHEET_GAME_ID === null) return;
  var g = findGameById(DETAIL_SHEET_GAME_ID);
  var body = document.getElementById("detail-sheet-body");
  var title = document.getElementById("detail-sheet-title");
  if (!g || !body) return;
  var k = parseKickParts(g.kick);
  var picks = getMyPicksMap();
  var hidden = isProfileHiddenFromViewer(activeProfile, null);
  var myPick = hidden ? null : getResolvedPickForGame(picks, g, false);
  var locked = isGameLockedByCommissioner(g.id) || isCurrentProfileManuallyLocked();
  var ls = LIVE_SCORES[g.id];
  var commonMap = getCommonOpponentsMap(g.away, g.home);

  if (title) title.textContent = g.away + " at " + g.home;

  // Head-to-head: your compare target's pick on this game (respects their privacy settings).
  var h2hHtml = "";
  try {
    var cmp = SIMPLE_UI_MODE ? null : resolveCompareTargetDescriptor();
    if (cmp) {
      var cmpHidden = cmp.isHiddenForGame ? cmp.isHiddenForGame(g.id) : false;
      var cmpPick = (!cmpHidden && cmp.hasPicks) ? getResolvedPickForGame(cmp.picks, g, !cmp.isPoolMember) : null;
      h2hHtml = '<div class="kv"><span>' + escapeShellHtml(cmp.name || "Compare target") + '</span><strong>' +
        (cmpHidden ? "Hidden until kickoff" : escapeShellHtml(cmpPick || "No pick yet")) + '</strong></div>';
    }
  } catch (e) {}
  var ownHtml = "";
  if (g.choices) {
    // no away/home split in a bracket game
  } else if (isGameLockedByCommissioner(g.id)) {
    try {
      var own = getGamePoolOwnership(g);
      ownHtml = '<div class="kv"><span>Pool split (' + escapeShellHtml(own.sourceLabel) + ')</span><strong>' +
        escapeShellHtml(g.awayCode) + ' ' + own.awayPct + '% · ' + escapeShellHtml(g.homeCode) + ' ' + own.homePct + '%</strong></div>';
    } catch (e2) {}
  } else {
    ownHtml = '<p class="muted-note">Pool split shows once picks lock.</p>';
  }

  var gamecastHtml = (ls && (ls.inProgress || ls.completed)) || DEMO_FIELD_PREVIEW
    ? fieldMountHtml(g, "sheet") + (ls && ls.inProgress ? fieldMiniTextLineHtml(g, ls) : '') +
      '<button type="button" class="tool-btn" onclick="closeGameDetail(); openFieldTheaterModal(' + g.id + ')"><i data-lucide="radio"></i><span>Drives and plays</span></button>'
    : '<p class="muted-note">GameCast opens at kickoff.</p>';

  var sheetOwn = null;
  try { sheetOwn = getGamePoolOwnership(g); } catch (e3) {}
  var gameInfoHtml = (typeof matchupGameInfoHtml === "function") ? matchupGameInfoHtml(g) : "";
  var upset = (typeof upsetAlertFor === "function") ? upsetAlertFor(g, sheetOwn) : null;
  var upsetHtml = upset ? '<div class="kv"><span>Upset alert</span><strong>' + Math.round(upset.poolPct) + '% of the pool on ' + escapeShellHtml(upset.team) + ', ESPN gives them ' + Math.round(upset.winPct) + '%</strong></div>' : '';
  var recordHtml = "";
  if (typeof mySeasonRecordPicking === "function") {
    [g.away, g.home].forEach(function(team) {
      var r = mySeasonRecordPicking(team);
      if (r) recordHtml += '<div class="kv"><span>You picking ' + escapeShellHtml(team) + ' this season</span><strong>' + r.w + '–' + r.l + '</strong></div>';
    });
  }
  var insightsHtml = "";
  if (!SIMPLE_UI_MODE) {
    var recLine = [];
    if (g.rec) recLine.push('<div class="kv"><span>Recommended (Gemini)</span><strong>' + escapeShellHtml(g.rec) + '</strong></div>');
    if (g.grokPick || g.rec) recLine.push('<div class="kv"><span>Recommended (Grok)</span><strong>' + escapeShellHtml(g.grokPick || g.rec) + '</strong></div>');
    insightsHtml = (g.sway || g.cliffTrap
        ? '<section class="sheet-section"><h3 class="sheet-h">Sway alert</h3>' +
            (g.sway ? '<p><strong>' + escapeShellHtml(g.sway.title || "") + '</strong> ' + escapeShellHtml(g.sway.detail || "") + '</p>' : '') +
            (g.cliffTrap ? '<p class="sheet-note">' + escapeShellHtml(g.cliffTrap) + '</p>' : '') +
          '</section>'
        : '') +
      '<section class="sheet-section"><h3 class="sheet-h">Picks to consider</h3>' + recLine.join("") + '</section>' +
      '<section class="sheet-section"><h3 class="sheet-h">Insights</h3>' +
      renderInsightsPanel(g).replace(/\sid="ins-\d+"/, "").replace(/\bhidden\b/, "") +
      (g.rationale ? '<p class="sheet-note">' + g.rationale + '</p>' : '') +
    '</section>';
  }

  body.innerHTML =
    '<p class="sheet-meta">' + escapeShellHtml([(k.day ? k.day + " " : "") + k.time, k.net, g.choices ? "" : (g.mondayPoolLine || g.poolLine)].filter(Boolean).join(" · ")) + '</p>' +
    (g.choices
      ? '<div class="pick-card-teams sheet-teams is-bracket">' + bracketPickButtonsHtml(g, myPick, locked) + '</div>'
      : '<div class="pick-card-teams sheet-teams">' + teamPickButtonHtml(g, true, myPick, locked, sheetOwn) + teamPickButtonHtml(g, false, myPick, locked, sheetOwn) + '</div>') +
    (ls && ls.inProgress ? '<section class="sheet-section"><h3 class="sheet-h">Live</h3>' + gamecastHtml + '</section>' : '') +
    (typeof matchupSheetSectionsHtml === "function" ? matchupSheetSectionsHtml(g) : '') +
    '<section class="sheet-section"><h3 class="sheet-h">Injuries and opt-outs</h3><div class="dual-panel">' + renderInjColumn(g.away, g.awayInj) + renderInjColumn(g.home, g.homeInj) + '</div>' + injurySourceHtml(g) + availabilityEditorHtml(g) + '</section>' +
    '<section class="sheet-section"><h3 class="sheet-h">Last 5</h3>' + ((typeof matchupLastFiveHtml === "function" && matchupLastFiveHtml(g)) || ('<div class="dual-panel">' + renderL5Column(g.away, g.awayRec, commonMap) + renderL5Column(g.home, g.homeRec, commonMap) + '</div>')) + '</section>' +
    (gameInfoHtml ? '<section class="sheet-section"><h3 class="sheet-h">Game info</h3>' + gameInfoHtml + '</section>' : '') +
    '<section class="sheet-section"><h3 class="sheet-h">Pool</h3>' + (h2hHtml || '') + ownHtml + upsetHtml + recordHtml + '</section>' +
    insightsHtml +
    (ls && ls.inProgress ? '' : '<section class="sheet-section"><h3 class="sheet-h">GameCast</h3>' + gamecastHtml + '</section>');
}

document.addEventListener("keydown", function(ev) {
  if (ev.key !== "Escape") return;
  closeMenus();
  if (DETAIL_SHEET_GAME_ID !== null) closeGameDetail();
});

// ---------- Hook into the existing render flow ----------
var _picksUiPrevRenderGames = renderGames; // kept for reference; both modes now use the cards below
renderGames = function() {
  ensureWatchlistDefaults();
  ensureMondayLockedOddsOnGames();
  syncSubpanelToggleButtons();
  syncManualLockButtonUI();
  renderMultiBuyInEntryStrip();
  renderCommishActiveEditBar();
  var container = document.getElementById("games-container");
  if (container) container.innerHTML = renderPickCardsHtml();
  var bCond = document.getElementById("btn-simple-style-condensed");
  var bDet = document.getElementById("btn-simple-style-detailed");
  if (bCond) bCond.setAttribute("aria-checked", SIMPLE_CARD_LAYOUT_STYLE === "condensed" ? "true" : "false");
  if (bDet) bDet.setAttribute("aria-checked", SIMPLE_CARD_LAYOUT_STYLE === "detailed" ? "true" : "false");
  updatePicksHead();
  renderGameDetailSheet();
};

updateSingleGameCardPickUI = function(g) {
  renderGames();
  return true;
};

var _picksUiPrevSyncLock = syncManualLockButtonUI;
syncManualLockButtonUI = function() {
  _picksUiPrevSyncLock.apply(this, arguments);
  updatePicksHead();
};

// ---------- Signed-out visitors start as guests ----------
// They pick in the local sandbox ("test"), which is never written to the cloud.
function enterGuestModeIfSignedOut() {
  if (AUTH_SESSION) return;
  GUEST_BROWSING_MODE = true;
  if (!state.test) state.test = { picks: {}, tiebreaker: "28-24", target: 20, linkedMemberName: "" };
  if (!state.test.picks) state.test.picks = {};
  activeProfile = "test";
  syncActiveProfileControlsUI();
}

var _guestPrevSignOut = signOutAccountInstance;
signOutAccountInstance = function() {
  var r = _guestPrevSignOut.apply(this, arguments);
  enterGuestModeIfSignedOut();
  renderAll();
  return r;
};

// Remember which games this guest session picked (only those carry into a new account).
// Kept on the device for this week, because phone sign-in leaves the page for Google
// and comes back, which would forget a list held only in memory.
var GUEST_PICKS_TOUCHED_KEY = "sat_guest_picks_touched_week_v1";
function guestTouchedGameIds() {
  var week = parseInt(state.currentWeek, 10) || 0;
  try {
    var saved = JSON.parse(safeGetStorage(GUEST_PICKS_TOUCHED_KEY) || "null");
    if (saved && saved.week === week && Array.isArray(saved.ids)) return saved.ids.map(String);
  } catch (e) {}
  return [];
}
function markGuestPicksTouched(gameIds) {
  if (AUTH_SESSION || activeProfile !== "test") return;
  var ids = guestTouchedGameIds();
  for (var i = 0; i < gameIds.length; i++) {
    if (ids.indexOf(String(gameIds[i])) === -1) ids.push(String(gameIds[i]));
  }
  safeSetStorage(GUEST_PICKS_TOUCHED_KEY, JSON.stringify({ week: parseInt(state.currentWeek, 10) || 0, ids: ids }));
}
var _guestPrevPickSide = pickSide;
pickSide = function(gameId) {
  markGuestPicksTouched([gameId]);
  return _guestPrevPickSide.apply(this, arguments);
};
var _guestPrevApplyPreset = applyPreset;
applyPreset = function() {
  markGuestPicksTouched(GAMES.map(function(g) { return g.id; }));
  return _guestPrevApplyPreset.apply(this, arguments);
};

// ---------- Pick progress status + "Next unpicked" ----------
// "14 / 23 picked · Max 31 pts · Tiebreaker set", in the phone submit bar and the desktop
// tie-breaker card, with a jump to the next game that still needs a pick.
function myPickSummary() {
  var picks = getMyPicksMap();
  var out = { done: 0, total: GAMES.length, maxPts: 0, x1: 0, x2: 0, x3: 0, playoff: 0, missing: [], lines: [] };
  var order = pickSheetOrder();
  for (var i = 0; i < order.length; i++) {
    var g = order[i];
    var pick = getResolvedPickForGame(picks, g, false);
    if (!pick) { out.missing.push(g); out.lines.push(g.id + ". " + g.away + " at " + g.home + ": no pick"); continue; }
    var isAway = isSameTeamPick(pick, g.away, g);
    var pts = getGamePickPts(g, isAway);
    out.done++;
    out.maxPts += pts;
    if (g.choices) { // playoff bracket pick: its round's multiplier, not an underdog
      out.playoff++;
      out.lines.push(g.id + ". " + pick + " (" + pts + "x) in the " + (g.bowl || "playoff"));
      continue;
    }
    if (pts >= 3) out.x3++; else if (pts === 2) out.x2++; else out.x1++;
    out.lines.push(g.id + ". " + pick + " (" + pts + "x) over " + (isAway ? g.home : g.away));
  }
  var preview = typeof PLAYER_PREVIEW !== "undefined" && PLAYER_PREVIEW;
  var tb = preview ? preview.tiebreaker : ((state[activeProfile] && state[activeProfile].tiebreaker) || "");
  out.tiebreaker = /^\d{1,3}\s*-\s*\d{1,3}$/.test(String(tb).trim()) ? String(tb).trim() : "";
  return out;
}

function renderPickStatusLines() {
  var s = myPickSummary();
  var html = '<span><strong>' + s.done + '</strong> / ' + s.total + ' picked</span>' +
    '<span>Max ' + s.maxPts + ' pts</span>' +
    '<span class="' + (s.tiebreaker ? '' : 'is-missing') + '">Tiebreaker ' + (s.tiebreaker ? 'set' : 'missing') + '</span>' +
    (s.missing.length ? '<button type="button" class="link-btn" onclick="jumpToNextUnpicked()">Next unpicked</button>' : '');
  var els = document.querySelectorAll(".pick-status-line");
  for (var i = 0; i < els.length; i++) els[i].innerHTML = html;
}

function jumpToNextUnpicked() {
  var s = myPickSummary();
  if (!s.missing.length) return;
  // First unpicked game you can pick now (a playoff game waits for its earlier games).
  var picks = getMyPicksMap() || {};
  var g = s.missing.filter(function(x) { return !x.choices || bracketOptionsFor(x, picks).length; })[0] || s.missing[0];
  var card = document.getElementById("game-card-" + g.id);
  if (!card) {
    // A filter or search is hiding it: show every game first.
    var q = document.getElementById("team-search");
    if (q) q.value = "";
    setFilter("all");
    card = document.getElementById("game-card-" + g.id);
  }
  if (!card) return;
  card.scrollIntoView({ behavior: "smooth", block: "center" });
  card.classList.remove("is-flash");
  void card.offsetWidth; // restart the highlight
  card.classList.add("is-flash");
  setTimeout(function() { card.classList.remove("is-flash"); }, 1600);
  var btn = card.querySelector(".team-pick");
  if (btn) btn.focus({ preventScroll: true });
}

var _pickStatusPrevHead = updatePicksHead;
updatePicksHead = function() {
  var res = _pickStatusPrevHead.apply(this, arguments);
  renderPickStatusLines();
  return res;
};

// ---------- Review before locking + copyable summary ----------
function myPicksSummaryText() {
  var s = myPickSummary();
  var name = getProfileDisplayMeta(activeProfile).name;
  return "Separated at Turf " + (state.weekLabel || ("Week " + state.currentWeek)) + " picks: " + name + "\n" +
    s.done + "/" + s.total + " picked · " + s.x1 + " favorites (1x) · " + s.x2 + " 2x dogs · " + s.x3 + " 3x dogs · " + (s.playoff ? s.playoff + " playoff · " : "") + "max " + s.maxPts + " pts\n" +
    "Tiebreaker: " + (s.tiebreaker || "not set") + "\n\n" + s.lines.join("\n");
}

function copyMyPicksSummary() {
  return copyTextWithToast(myPicksSummaryText(), "Copied your picks summary.");
}

// Copies through a hidden textarea; true when the browser reports success. The focused field
// and its selection are put back afterwards, so copying never moves the user's cursor.
function fallbackCopyText(txt) {
  if (!document.body) return false;
  var prevActive = document.activeElement;
  var prevStart = null, prevEnd = null;
  try { if (prevActive && typeof prevActive.selectionStart === "number") { prevStart = prevActive.selectionStart; prevEnd = prevActive.selectionEnd; } } catch (e) {}
  var sel = window.getSelection ? window.getSelection() : null;
  var prevRanges = [];
  if (sel) for (var i = 0; i < sel.rangeCount; i++) prevRanges.push(sel.getRangeAt(i));
  var ta = document.createElement("textarea");
  ta.value = txt;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.top = "0";
  ta.style.left = "0";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  ta.setSelectionRange(0, ta.value.length);
  var ok = false;
  try { ok = document.execCommand("copy"); } catch (e) {}
  document.body.removeChild(ta);
  try {
    if (prevActive && prevActive !== document.body && typeof prevActive.focus === "function") prevActive.focus();
    if (prevStart !== null && prevActive.setSelectionRange) prevActive.setSelectionRange(prevStart, prevEnd);
    else if (sel && prevRanges.length) { sel.removeAllRanges(); prevRanges.forEach(function(r) { sel.addRange(r); }); }
  } catch (e) {}
  return !!ok;
}

function openPicksReviewSheet() {
  var bd = document.getElementById("panel-sheet-backdrop");
  var body = document.getElementById("panel-sheet-body");
  if (!bd || !body) return;
  closePanelSheet();
  var s = myPickSummary();
  document.getElementById("panel-sheet-title").textContent = "Review your picks";
  body.innerHTML =
    '<div class="review-stats">' +
      '<div><span class="review-num">' + s.done + '/' + s.total + '</span><span>picked</span></div>' +
      '<div><span class="review-num">' + s.x1 + '</span><span>favorites (1x)</span></div>' +
      '<div><span class="review-num">' + (s.x2 + s.x3) + '</span><span>underdogs (' + s.x2 + ' at 2x, ' + s.x3 + ' at 3x)</span></div>' +
      (s.playoff ? '<div><span class="review-num">' + s.playoff + '</span><span>playoff picks</span></div>' : '') +
      '<div><span class="review-num">' + s.maxPts + '</span><span>max points</span></div>' +
    '</div>' +
    '<p class="sheet-meta">Tiebreaker: <strong>' + escapeShellHtml(s.tiebreaker || "not set") + '</strong></p>' +
    (s.missing.length
      ? '<p class="review-warn">No pick yet: ' + s.missing.map(function(g) { return escapeShellHtml(g.choices ? (g.bowl || "Playoff game") : g.awayCode + " at " + g.homeCode); }).join(", ") + '</p>'
      : '') +
    '<div class="review-actions">' +
      '<button type="button" class="btn-submit is-ready" onclick="closePanelSheet(); lockAndSavePicks();">' + (s.missing.length ? 'Lock anyway' : 'Lock picks') + '</button>' +
      '<button type="button" class="btn-sm" onclick="copyMyPicksSummary()">Copy my picks summary</button>' +
      '<button type="button" class="btn-sm" onclick="closePanelSheet()">Keep editing</button>' +
    '</div>';
  bd.hidden = false;
}

// ---------- Playoff bracket tree ----------
// One person's playoff path, first round to champion. isHidden(gameId) masks picks not yet
// public; clickable (your own sheet) makes it the pick sheet for the playoff: tap a team to pick it.
var BRACKET_TREE_HEADS = ["First round", "Quarters 2x", "Semis 3x", "Title 4x"];
function bracketEliminated() {
  var out = [];
  GAMES.forEach(function(g) {
    var ls = LIVE_SCORES[g.id];
    if (!ls || !ls.completed || ls.awayScore === ls.homeScore || (bracketRound(g) < 0)) return;
    out.push(ls.awayScore > ls.homeScore ? g.home : g.away);
  });
  return out;
}
function bracketTreeHtml(picks, isHidden, clickable) {
  picks = picks || {};
  isHidden = isHidden || function() { return false; };
  var root = null;
  GAMES.forEach(function(g) { if (g.choices && !feedsBracketGame(g) && (!root || bracketRound(g) > bracketRound(root))) root = g; });
  if (!root) return "";
  var cells = [], row = 2, maxR = 0, out = bracketEliminated();
  var isOut = function(t) { return out.some(function(x) { return isSameTeamPick(t, x); }); };
  var pickOf = function(g) { return g && !isHidden(g.id) ? getResolvedPickForGame(picks, g, false) : null; };
  (function place(g) { // a game spans the rows of the games feeding it
    var r = Math.max(0, bracketRound(g)), start = row;
    maxR = Math.max(maxR, r);
    (g.slots || []).forEach(function(sl) { var f = sl.feed && findGameById(sl.feed); if (f) place(f); });
    if (row === start) row++;
    cells.push({ g: g, col: r + 1, row: start, span: row - start });
  })(root);
  var userLocked = clickable && typeof isCurrentProfileManuallyLocked === "function" && isCurrentProfileManuallyLocked();
  var pickAction = function(g, team) { // onclick that picks team in g, or "" when it can't be picked now
    if (!clickable || userLocked || !team || (typeof isGameLockedByCommissioner === "function" && isGameLockedByCommissioner(g.id))) return "";
    if (!g.choices) return "pickSide(" + g.id + "," + (isSameTeamPick(team, g.away, g) ? 1 : 2) + ")";
    for (var i = 0; i < g.choices.length; i++) if (isSameTeamPick(team, g.choices[i].team, g)) return "pickBracketTeam(" + g.id + "," + i + ")";
    return "";
  };
  var teamLine = function(g, team, pick, sit, act) {
    if (!team) return '<span class="bt-team is-tbd">' + (team === null ? '?' : 'TBD') + '</span>';
    var picked = pick && isSameTeamPick(team, pick, g);
    var w = picked && sit ? PICK_STATUS_WORDS[sit.myPickStatus] : null;
    var cls = picked ? ' is-picked' + (w ? ' ' + w[1] : (isOut(team) ? ' is-out' : '')) : '';
    var src = bracketTeamSource(team);
    var inner = (src ? teamLogoHtml(src.g, src.isAway) : '') +
      '<span class="bt-name">' + escapeShellHtml(src ? (src.isAway ? src.g.awayCode : src.g.homeCode) || team : team) + '</span>';
    return act
      ? '<button type="button" class="bt-team' + cls + '" onclick="' + act + '" aria-pressed="' + !!picked + '" aria-label="Pick ' + escapeShellHtml(team) + ' in the ' + escapeShellHtml(g.bowl || (g.away + ' at ' + g.home)) + '">' + inner + '</button>'
      : '<span class="bt-team' + cls + '">' + inner + '</span>';
  };
  var html = "";
  for (var c = 0; c <= maxR; c++) html += '<div class="bt-head" style="grid-column:' + (c + 1) + '">' + BRACKET_TREE_HEADS[c] + '</div>';
  html += '<div class="bt-head" style="grid-column:' + (maxR + 2) + '">Champion</div>';
  cells.forEach(function(x) {
    var g = x.g, pick = pickOf(g);
    var sides = g.slots
      ? g.slots.map(function(sl) { if (!sl.feed) return sl.team; var f = findGameById(sl.feed); return isHidden(sl.feed) ? null : (pickOf(f) || ""); })
      : [g.away, g.home];
    var sit = pick ? getGameSituation(LIVE_SCORES[g.id], g, picks) : null;
    var label = escapeShellHtml(g.bowl || (g.away + ' at ' + g.home));
    html += '<div class="bt-match' + (g === root ? ' is-root' : '') + (clickable && !pick ? ' is-missing' : '') + '"' + (clickable ? ' id="game-card-' + g.id + '"' : '') +
      ' style="grid-column:' + x.col + ';grid-row:' + x.row + ' / span ' + x.span + '">' +
      (clickable ? '<button type="button" class="bt-bowl" onclick="openGameDetail(' + g.id + ')" aria-label="Details for ' + label + '">' + label + '</button>'
                 : '<span class="bt-bowl">' + label + '</span>') +
      sides.map(function(t) { return teamLine(g, t, pick, sit, pickAction(g, t)); }).join('') +
      '</div>';
  });
  var champ = pickOf(root);
  html += '<div class="bt-champ" style="grid-column:' + (maxR + 2) + ';grid-row:2 / span ' + (row - 2) + '">' +
    (champ ? teamLine(root, champ, champ, getGameSituation(LIVE_SCORES[root.id], root, picks)) : '<span class="bt-team is-tbd">' + (isHidden(root.id) ? '?' : 'No pick') + '</span>') + '</div>';
  return '<div class="bracket-tree-wrap"><div class="bracket-tree" style="grid-template-columns:repeat(' + (maxR + 2) + ',minmax(96px,1fr));grid-template-rows:auto repeat(' + (row - 2) + ',minmax(64px,auto))">' + html + '</div></div>';
}
