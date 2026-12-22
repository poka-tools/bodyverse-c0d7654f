/* ══════════════════════════════════════════════════════════════════════
   トレカル AI連携ブリッジ（menu-ai-bridge-core.js）
   ----------------------------------------------------------------------
   各自が持つAI（ChatGPT・Claude等）に“コピペ”でメニュー案を作らせるための純粋ロジック。
   ① buildPrompt  : 匿名化した履歴＋書式つきの指示文を作る（顧客名・体組成・メモは含めない）
   ② parseResponse: AIの返答(JSON)を検証し、メニュー案ファイル形式へ変換（登録は取り込み経路が担う）
   AIの返答は“信用しない”＝存在しない枠・知らない種目・重量の急上昇は除外する。
   ・ブラウザ: window.TMenuAI / Node: require。設計書 §4 §5.2 §9
   ══════════════════════════════════════════════════════════════════════ */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) { module.exports = api; return; }
  root.TMenuAI = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var HORIZON_DAYS = 14;
  var HISTORY_SESSIONS = 6;
  var MAX_RESPONSE = 200000;
  var JUMP = 1.1;            // 前回トップセット重量の +10% 以内

  function num(x) { return typeof x === 'number' && isFinite(x); }
  function addDays(iso, n) { return new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10); }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function openSlots(slots, today, horizon) {
    var until = addDays(today, horizon || HORIZON_DAYS);
    return (slots || []).filter(function (s) {
      return s && s.id && s.client && s.date >= today && s.date <= until && (!s.exercises || !s.exercises.length);
    }).sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
  }

  function setsText(sets) {
    return (sets || []).filter(function (s) { return s && num(s.r); })
      .map(function (s) { return (num(s.w) && s.w > 0 ? s.w + 'kg×' : '') + s.r; }).join(',');
  }

  /* in: {today, slots, sessionsByClient, exerciseNames:[...]} → {text, slotCount, clientCount}
     顧客名は C01.. に置換。枠は slotId で特定する（返答の突き合わせはslotIdだけで行う）。 */
  function buildPrompt(o) {
    var slots = openSlots(o.slots, o.today);
    var names = []; slots.forEach(function (s) { if (names.indexOf(s.client) < 0) names.push(s.client); });
    names.sort();
    var label = {}; names.forEach(function (n, i) { label[n] = 'C' + pad2(i + 1); });

    var lines = [];
    lines.push('あなたはパーソナルトレーナーのアシスタントです。以下の各予約枠について、次回のトレーニングメニュー案を作ってください。');
    lines.push('');
    lines.push('【ルール】');
    lines.push('・伸びている種目は、重量か回数を小さく上げる。停滞が続く種目は、重量を下げて回数を調整するか種目を入れ替える。');
    lines.push('・前回から14日超空いている人は、重量を据え置きか軽めにする。');
    lines.push('・直近の実施と部位が偏らないようにする。枠に部位の指定があれば、それを優先する。');
    lines.push('・重量は、その種目の前回の最大重量の +10% 以内。履歴のない種目は重量を 0 にする。');
    lines.push('・1メニューは最大8種目、1種目は最大6セット。');
    lines.push('・種目名は、下の「使える種目名」か各人の履歴にある名前から、一字一句そのまま選ぶ。');
    lines.push('・memo に、その案にした理由を1行で書く。');
    lines.push('');
    lines.push('【出力形式】JSONだけを出力してください（前後の説明文は不要）。');
    lines.push('{"items":[{"slotId":"枠ID","template":"メニュー名","part":"部位","exercises":[{"name":"種目名","sets":[{"w":重量kg(数値),"r":回数(数値)}]}],"memo":"理由1行"}]}');
    lines.push('');
    lines.push('【予約枠】（枠ID | 人 | 日付 | 指定部位）');
    slots.forEach(function (s) {
      lines.push(s.id + ' | ' + label[s.client] + ' | ' + s.date + ' | ' + (s.part || '指定なし'));
    });
    lines.push('');
    lines.push('【各人の直近の記録】（新しい順。重量kg×回数）');
    names.forEach(function (n) {
      var ss = ((o.sessionsByClient && o.sessionsByClient[n]) || []).slice(0, HISTORY_SESSIONS);
      lines.push(label[n] + ':' + (ss.length ? '' : ' 記録なし'));
      ss.forEach(function (s) {
        var ex = (s.exercises || []).map(function (e) { return e.name + ' ' + setsText(e.sets) + (e.unit === '秒' ? '秒' : ''); }).join(' / ');
        lines.push('  ' + s.date + ' ' + (s.template || '') + ': ' + ex);
      });
    });
    lines.push('');
    lines.push('【使える種目名】');
    lines.push((o.exerciseNames || []).join('、'));
    return { text: lines.join('\n'), slotCount: slots.length, clientCount: names.length };
  }

  function extractJson(text) {
    var t = String(text || '');
    if (t.length > MAX_RESPONSE) throw new Error('返答が長すぎます');
    t = t.replace(/```(?:json)?/gi, '');
    var a = t.indexOf('{'), a2 = t.indexOf('[');
    var useArr = a2 >= 0 && (a < 0 || a2 < a);          // 先に現れる括弧の種類で切り出す
    var s0 = useArr ? a2 : a, e0 = useArr ? t.lastIndexOf(']') : t.lastIndexOf('}');
    var cand = (s0 >= 0 && e0 > s0) ? t.slice(s0, e0 + 1) : '';
    if (!cand) throw new Error('JSONが見つかりません');
    return JSON.parse(cand);
  }

  /* in: text, ctx={today, slots, allowedNames:[...], topWeights:{顧客名:{種目名:前回最大重量}}, batchId}
     out: {file, rejected:{reason:n}} ／ 形式不正は例外 */
  function parseResponse(text, ctx) {
    var data = extractJson(text);
    var arr = Array.isArray(data) ? data : (data && Array.isArray(data.items) ? data.items : null);
    if (!arr) throw new Error('items がありません');
    var slots = openSlots(ctx.slots, ctx.today);
    var bySlot = {}; slots.forEach(function (s) { bySlot[s.id] = s; });
    var allowed = {}; (ctx.allowedNames || []).forEach(function (n) { allowed[n] = 1; });
    var rejected = {}, seen = {}, items = [];
    function rej(r) { rejected[r] = (rejected[r] || 0) + 1; }

    arr.forEach(function (it) {
      if (!it || typeof it !== 'object') { rej('invalid'); return; }
      var slot = bySlot[it.slotId];
      if (!slot) { rej('no_slot'); return; }
      if (seen[slot.id]) { rej('duplicate'); return; }
      var exs = Array.isArray(it.exercises) ? it.exercises : null;
      if (!exs) { rej('invalid'); return; }
      var tops = (ctx.topWeights && ctx.topWeights[slot.client]) || {};
      for (var i = 0; i < exs.length; i++) {
        var e = exs[i];
        if (!e || typeof e.name !== 'string') { rej('invalid'); return; }
        var name = e.name.trim();
        var hasHist = Object.prototype.hasOwnProperty.call(tops, name);
        if (!allowed[name] && !hasHist) { rej('unknown_exercise'); return; }
        var sets = Array.isArray(e.sets) ? e.sets : [];
        for (var j = 0; j < sets.length; j++) {
          var w = sets[j] && sets[j].w;
          if (hasHist && num(w) && num(tops[name]) && tops[name] > 0 && w > tops[name] * JUMP + 0.001) { rej('weight_jump'); return; }
        }
      }
      seen[slot.id] = 1;
      items.push({
        slotId: slot.id, client: slot.client, date: slot.date,
        template: typeof it.template === 'string' ? it.template : '',
        part: typeof it.part === 'string' ? it.part : '',
        memo: typeof it.memo === 'string' ? it.memo : '',
        exercises: exs
      });
    });
    return {
      file: { app: 'torecal', kind: 'menu-proposals', version: 1, batchId: ctx.batchId,
        createdAt: new Date().toISOString(), items: items },
      rejected: rejected
    };
  }

  return { buildPrompt: buildPrompt, parseResponse: parseResponse, openSlots: openSlots, extractJson: extractJson };
});
