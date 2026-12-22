/* ══════════════════════════════════════════════════════════════════════
   トレカル メニュー案コア（menu-proposal-core.js）
   ----------------------------------------------------------------------
   「メニュー案ファイル」の取り込み・取り消しの“純粋ロジック”を m.html から分離。
   DOM・IndexedDB・グローバル状態を一切触らない（入力 → 新しい配列 → レポート）。
   入力の SCHED / MDB 配列は変更しない（deep clone して返す）＝単体テスト可能。

   ・ブラウザ: <script src> で window.TMenuProposal に公開 / Node: require。
   設計書: docs/specs/2026-12-09-menu-autogen-design.md（§6 形式 §7 登録 §8 取消）
   ⚠ 復号・ファイル選択・プレビュー・スナップショット・書込は m.html 側の薄いラッパが担う。
   ══════════════════════════════════════════════════════════════════════ */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) { module.exports = api; return; }
  root.TMenuProposal = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var APP_ID = 'torecal';
  var KIND = 'menu-proposals';
  var VERSION = 1;
  var MAX_ITEMS = 500;
  var MAX_EXERCISES = 8;
  var MAX_SETS = 6;
  var MAX_NAME = 60;
  var MAX_MEMO = 300;
  var MAX_PART = 30;
  var MAX_VALUE = 1000;
  var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  function isObj(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }
  function clone(x) { return JSON.parse(JSON.stringify(x)); }
  function str(x) { return typeof x === 'string' ? x : ''; }
  function num(x) { return typeof x === 'number' && isFinite(x) && x >= 0 && x <= MAX_VALUE; }

  // 予約の「メニュー未設定」判定（取り込み前にトレーナーが入力していないこと）
  function isSlotEmpty(slot) {
    return !slot || !Array.isArray(slot.exercises) || slot.exercises.length === 0;
  }

  // 1件の案を検証して正規化。不正は {ok:false, reason}。
  function normalizeItem(it) {
    if (!isObj(it)) return { ok: false, reason: 'invalid' };
    var slotId = str(it.slotId), client = str(it.client), date = str(it.date);
    if (!slotId || !client || !DATE_RE.test(date)) return { ok: false, reason: 'invalid' };
    if (!Array.isArray(it.exercises) || it.exercises.length < 1 || it.exercises.length > MAX_EXERCISES) {
      return { ok: false, reason: 'invalid' };
    }
    var exs = [];
    for (var i = 0; i < it.exercises.length; i++) {
      var e = it.exercises[i];
      if (!isObj(e)) return { ok: false, reason: 'invalid' };
      var name = str(e.name).trim();
      if (!name || name.length > MAX_NAME) return { ok: false, reason: 'invalid' };
      if (!Array.isArray(e.sets) || e.sets.length < 1 || e.sets.length > MAX_SETS) return { ok: false, reason: 'invalid' };
      var sets = [];
      for (var j = 0; j < e.sets.length; j++) {
        var s = e.sets[j];
        if (!isObj(s) || !num(s.w) || !num(s.r)) return { ok: false, reason: 'invalid' };
        sets.push({ w: s.w > 0 ? String(s.w) : '', r: String(s.r), done: false });   // 0kg＝重量未設定は空欄（アプリの新規セットと同じ）
      }
      var ex = { name: name, part: str(e.part).slice(0, MAX_PART), sets: sets };
      if (e.unit === '秒') ex.unit = '秒';
      exs.push(ex);
    }
    return {
      ok: true,
      item: {
        slotId: slotId, client: client, date: date,
        template: str(it.template).slice(0, MAX_NAME), part: str(it.part).slice(0, MAX_PART),
        memo: str(it.memo).slice(0, MAX_MEMO), exercises: exs
      }
    };
  }

  // ファイル全体の形式検証（復号後のオブジェクト）。件数だけ返せばプレビューに足りる。
  function validateFile(obj) {
    if (!isObj(obj)) return { ok: false, error: 'メニュー案ファイルの形式が不正です' };
    if (obj.app !== APP_ID || obj.kind !== KIND) return { ok: false, error: 'メニュー案ファイルではありません' };
    if (obj.version !== VERSION) return { ok: false, error: '未対応のバージョンです（v' + obj.version + '）' };
    var batchId = str(obj.batchId);
    if (!batchId) return { ok: false, error: 'batchId がありません' };
    if (!Array.isArray(obj.items)) return { ok: false, error: '案の一覧がありません' };
    if (obj.items.length > MAX_ITEMS) return { ok: false, error: '案が多すぎます（上限' + MAX_ITEMS + '件）' };
    return { ok: true, batchId: batchId, createdAt: str(obj.createdAt), count: obj.items.length };
  }

  // 顧客専用メニュー名（日付入りで既存メニューと衝突させない）
  function autoMenuName(item) {
    return (item.template || item.part || 'メニュー') + '（自動 ' + item.date.slice(5) + '）';
  }

  function menuSig(m) {
    return JSON.stringify([m.name, m.part, m.client, m.exercises]);
  }

  function menuFromItem(item, id, today) {
    return {
      id: id, name: autoMenuName(item), purpose: '', level: '', part: item.part || '全身',
      exercises: item.exercises.map(function (e) {
        return { name: e.name, sets: e.sets.length, reps: e.sets[0].r, rest: 60, unit: e.unit === '秒' ? '秒' : '回' };
      }),
      client: item.client, createdAt: today
    };
  }

  /* 取り込み計画。ctx = { today:'YYYY-MM-DD', stamp:number, newId:function():string }
     戻り値 { sched, menus, report:{ applied, skipped:{reason:n}, total } } ＝入力は不変。 */
  function planImport(file, sched, menus, ctx) {
    var v = validateFile(file);
    if (!v.ok) throw new Error(v.error);
    var outS = clone(Array.isArray(sched) ? sched : []);
    var outM = clone(Array.isArray(menus) ? menus : []);
    var skipped = {};
    var applied = 0;
    function skip(r) { skipped[r] = (skipped[r] || 0) + 1; }

    file.items.forEach(function (raw) {
      var n = normalizeItem(raw);
      if (!n.ok) { skip(n.reason); return; }
      var item = n.item;
      var slot = null;
      for (var i = 0; i < outS.length; i++) { if (outS[i].id === item.slotId) { slot = outS[i]; break; } }
      if (!slot) { skip('no_slot'); return; }
      if (slot.client !== item.client || slot.date !== item.date) { skip('mismatch'); return; }
      if (item.date < ctx.today) { skip('past'); return; }
      if (!isSlotEmpty(slot)) {
        skip(slot.autoGen && slot.autoGen.batchId === v.batchId ? 'already_set' : 'not_empty');
        return;
      }
      var prev = { template: slot.template || '', part: slot.part || '', memo: slot.memo || '' };
      slot.template = slot.template || item.template;
      slot.part = slot.part || item.part;       // 枠に既に部位があればそれを優先（§9）
      slot.memo = item.memo;
      slot.exercises = item.exercises;
      slot.autoGen = { batchId: v.batchId, stamp: ctx.stamp, prev: prev };
      slot.updatedAt = ctx.stamp;

      var name = autoMenuName(item);
      var clash = outM.some(function (m) { return m.client === item.client && m.name === name; });
      if (!clash) {
        var menu = menuFromItem(item, ctx.newId(), ctx.today);
        menu.autoGen = { batchId: v.batchId, stamp: ctx.stamp, sig: menuSig(menu) };
        outM.unshift(menu);
      }
      applied++;
    });
    return { sched: outS, menus: outM, report: { applied: applied, skipped: skipped, total: file.items.length, batchId: v.batchId } };
  }

  /* 取り消し計画（§8）。編集していないものだけ戻す。
     予約: updatedAt が autoGen.stamp のまま ＝未編集 → 枠を残して exercises を空に戻す。
     メニュー: 内容署名(sig)が一致 ＝未編集 → 削除。 */
  function planUndo(batchId, sched, menus) {
    var outS = clone(Array.isArray(sched) ? sched : []);
    var outM = clone(Array.isArray(menus) ? menus : []);
    var reverted = 0, kept = 0, menusRemoved = 0, menusKept = 0;
    outS.forEach(function (s) {
      if (!s.autoGen || s.autoGen.batchId !== batchId) return;
      if (s.updatedAt !== s.autoGen.stamp) { kept++; return; }
      var p = s.autoGen.prev || {};
      s.exercises = [];
      s.template = p.template || '';
      s.part = p.part || '';
      s.memo = p.memo || '';
      delete s.autoGen;
      reverted++;
    });
    outM = outM.filter(function (m) {
      if (!m.autoGen || m.autoGen.batchId !== batchId) return true;
      if (menuSig(m) !== m.autoGen.sig) { menusKept++; return true; }
      menusRemoved++;
      return false;
    });
    return { sched: outS, menus: outM, report: { reverted: reverted, kept: kept, menusRemoved: menusRemoved, menusKept: menusKept } };
  }

  // 直近の自動作成バッチ（stamp 最大）を探す。取消ボタンの対象決定用。
  function latestBatch(sched, menus) {
    var best = null;
    (sched || []).concat(menus || []).forEach(function (x) {
      if (x && x.autoGen && x.autoGen.batchId && (!best || x.autoGen.stamp > best.stamp)) {
        best = { batchId: x.autoGen.batchId, stamp: x.autoGen.stamp };
      }
    });
    return best ? best.batchId : null;
  }

  return {
    APP_ID: APP_ID, KIND: KIND, VERSION: VERSION,
    MAX_EXERCISES: MAX_EXERCISES, MAX_SETS: MAX_SETS,
    isSlotEmpty: isSlotEmpty, normalizeItem: normalizeItem, validateFile: validateFile,
    planImport: planImport, planUndo: planUndo, latestBatch: latestBatch,
    autoMenuName: autoMenuName
  };
});
