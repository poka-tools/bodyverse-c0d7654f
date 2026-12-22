/* ══════════════════════════════════════════════════════════════════════
   トレカル メニュー自動作成コア（menu-generator-core.js）
   ----------------------------------------------------------------------
   過去セッションから「次回メニュー案」をルールで作る純粋ロジック（AIなし・外部送信なし）。
   出力は menu-proposal-core.js の「メニュー案ファイル」形式そのもの＝取り込み・検証・取り消しを共用。
   ・ブラウザ: window.TMenuGen / Node: require。
   設計書: docs/specs/2026-12-09-menu-autogen-design.md §9
   ══════════════════════════════════════════════════════════════════════ */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) { module.exports = api; return; }
  root.TMenuGen = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var UPPER = 12;          // この回数を全セットで達成したら重量を上げる
  var GAP_DAYS = 14;       // これを超えて空いたら重量は据え置き
  var MAX_EX = 8;
  var DEFAULT_SETS = 3;
  var DEFAULT_REPS = 10;
  var HORIZON_DAYS = 14;   // 今日からこの日数先までの空き枠を対象にする

  function num(x) { return typeof x === 'number' && isFinite(x); }
  function round25(w) { return Math.round(w / 2.5) * 2.5; }
  function dayDiff(a, b) { return Math.round((Date.parse(b) - Date.parse(a)) / 86400000); }
  function addDays(iso, n) { return new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10); }

  function topSet(sets) {
    var best = null;
    (sets || []).forEach(function (s) {
      if (!s || !num(s.r)) return;
      var w = num(s.w) ? s.w : 0;
      if (!best || w > best.w || (w === best.w && s.r > best.r)) best = { w: w, r: s.r };
    });
    return best;
  }
  function workSets(sets) { return (sets || []).filter(function (s) { return s && num(s.r); }); }
  function score(top) { return top.w * 100 + top.r; }

  // 種目ごとの直近の実施履歴（新しい順・最大4回）。sessions は新しい順。
  function appearances(sessions, name) {
    var out = [];
    for (var i = 0; i < sessions.length && out.length < 4; i++) {
      var ex = (sessions[i].exercises || []).filter(function (e) { return e && e.name === name; })[0];
      if (!ex) continue;
      var top = topSet(ex.sets);
      if (top) out.push({ date: sessions[i].date, sets: workSets(ex.sets), top: top, unit: ex.unit });
    }
    return out;
  }

  /* 1種目の次回案を決める（決定論）。戻り値 {sets:[{w,r}], note} */
  function decide(apps, daysSince) {
    if (!apps.length) {
      var f = []; for (var i = 0; i < DEFAULT_SETS; i++) f.push({ w: 0, r: DEFAULT_REPS });
      return { sets: f, note: '初回（重量は様子を見て）' };
    }
    var last = apps[0], top = last.top;
    var n = Math.min(Math.max(last.sets.length, 1), 6);
    var unitSec = last.unit === '秒';
    var w = top.w, r = top.r, note;
    var stagnant = apps.length >= 3 && !(score(apps[0].top) > score(apps[1].top)) && !(score(apps[1].top) > score(apps[2].top));
    if (daysSince != null && daysSince > GAP_DAYS) {
      note = 'ブランクあり据え置き';
    } else if (stagnant) {
      if (unitSec) { r = Math.max(top.r - 5, 5); }
      else if (w > 0) { w = round25(w * 0.9); r = Math.min(top.r + 2, 15); }
      else { r = Math.max(top.r - 2, 5); }
      note = '停滞のため軽くして回数を調整';
    } else if (unitSec) {
      r = top.r + 5; note = '秒数+5';
    } else if (last.sets.length && last.sets.every(function (s) { return s.r >= UPPER; })) {
      if (w > 0) {
        var step = w >= 60 ? 5 : 2.5;
        w = Math.min(round25(w * 1.1), w + step); r = 8; note = '重量アップ';
      } else { r = top.r + 2; note = '回数+2'; }
    } else if (top.r < UPPER) {
      r = top.r + 1; note = '回数+1';
    } else { note = '据え置き'; }
    var sets = []; for (var k = 0; k < n; k++) sets.push({ w: w, r: r });
    return { sets: sets, note: note };
  }

  // 使うテンプレを選ぶ。枠に部位があれば同部位を優先、無ければ最近使っていないものを回す。
  function pickTemplate(slot, templates, sessions, rotation) {
    if (!templates.length) return null;
    var recent = rotation.concat(sessions.map(function (s) { return s.template; })).filter(Boolean); // 新しい順
    var pool = templates;
    if (slot.template) {
      var t = templates.filter(function (x) { return x.name === slot.template; })[0];
      if (t) return t;
    }
    if (slot.part) {
      var same = templates.filter(function (x) { return x.part === slot.part; });
      if (same.length) pool = same;
    }
    var best = null, bestAge = -1;
    pool.forEach(function (t) {
      var idx = recent.indexOf(t.name);
      var age = idx < 0 ? 9999 : idx;      // 未使用 > 古い > 新しい
      if (age > bestAge) { best = t; bestAge = age; }
    });
    return best;
  }

  function exerciseNames(tpl, sessions) {
    var prev = sessions.filter(function (s) { return s.template === tpl.name && (s.exercises || []).length; })[0];
    var names = prev ? prev.exercises.map(function (e) { return e.name; }) : tpl.ex.slice();
    var seen = {}, out = [];
    names.forEach(function (n) { if (n && !seen[n]) { seen[n] = 1; out.push(n); } });
    return out.slice(0, MAX_EX);
  }

  /* 公開API: メニュー案ファイルを作る。
     in: { today, slots:[SCHED要素], sessionsByClient:{名前:[新しい順]}, templates:[{name,part,ex:[]}], batchId, partOf?:fn(name) }
     out: メニュー案ファイル（空き枠が無ければ items は空） */
  function buildProposalFile(o) {
    var today = o.today, until = addDays(today, o.horizonDays || HORIZON_DAYS);
    var slots = (o.slots || []).filter(function (s) {
      return s && s.id && s.client && s.date >= today && s.date <= until && (!s.exercises || !s.exercises.length);
    }).sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
    var rot = {}, items = [];
    slots.forEach(function (slot) {
      var sessions = (o.sessionsByClient && o.sessionsByClient[slot.client]) || [];
      var r = rot[slot.client] || (rot[slot.client] = []);
      var tpl = pickTemplate(slot, o.templates || [], sessions, r);
      if (!tpl) return;
      r.unshift(tpl.name);
      var lastDate = sessions.length ? sessions[0].date : null;
      var gap = lastDate ? dayDiff(lastDate, slot.date) : null;
      var notes = [], exs = [];
      exerciseNames(tpl, sessions).forEach(function (name) {
        var apps = appearances(sessions, name);
        var d = decide(apps, gap);
        var part = (o.partOf && o.partOf(name)) || '';
        var ex = { name: name, part: part, sets: d.sets };
        if (apps.length && apps[0].unit === '秒') ex.unit = '秒';
        exs.push(ex);
        if (apps.length && notes.length < 4) notes.push(name + ' ' + d.note);
      });
      if (!exs.length) return;
      items.push({
        slotId: slot.id, client: slot.client, date: slot.date, template: tpl.name,
        part: slot.part || tpl.part, exercises: exs,
        memo: (notes.length ? notes.join(' / ') : '履歴なし（初回）')
      });
    });
    return { app: 'torecal', kind: 'menu-proposals', version: 1, batchId: o.batchId,
      createdAt: o.createdAt || new Date().toISOString(), items: items };
  }

  return { buildProposalFile: buildProposalFile, decide: decide, topSet: topSet, appearances: appearances,
    pickTemplate: pickTemplate, UPPER: UPPER, GAP_DAYS: GAP_DAYS };
});
