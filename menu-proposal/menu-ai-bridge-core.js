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


  /* ── スマホ連携: 匿名pack（Workerに一時的に預ける） ──
     顧客名は C01.. に置換。含めるのは 予約枠(ID・日付・部位) と 直近の種目別履歴(日付・種目・重量・回数) だけ。
     体組成・メモ・カルテ・連絡先・実名は含めない。sanitizePack は受け取り側（Worker）でも同じものを通す＝余計な項目は落とす。 */
  var PACK_MAX_CLIENTS = 99, PACK_MAX_SESSIONS = 8, PACK_MAX_SLOTS = 300, PACK_MAX_EX = 12, PACK_MAX_SETS = 8, PACK_STR = 60;
  var LABEL_RE = /^C\d{2}$/, DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  function clip(x) { return typeof x === 'string' ? x.slice(0, PACK_STR) : ''; }

  function buildPack(o) {
    var slots = openSlots(o.slots, o.today);
    var names = []; slots.forEach(function (s) { if (names.indexOf(s.client) < 0) names.push(s.client); });
    names.sort();
    if (names.length > PACK_MAX_CLIENTS) throw new Error('対象の顧客が多すぎます（' + PACK_MAX_CLIENTS + '名まで）');
    var label = {}; names.forEach(function (n, i) { label[n] = 'C' + pad2(i + 1); });
    var sessions = {};
    names.forEach(function (n) {
      sessions[label[n]] = ((o.sessionsByClient && o.sessionsByClient[n]) || []).slice(0, PACK_MAX_SESSIONS).map(function (s) {
        return { date: s.date, template: s.template || '', part: s.part || '',
          exercises: (s.exercises || []).map(function (e) {
            return { name: e.name, part: e.part || '', unit: e.unit === '秒' ? '秒' : '回',
              sets: (e.sets || []).filter(function (x) { return x && num(x.r); }).map(function (x) { return { w: num(x.w) ? x.w : 0, r: x.r }; }) };
          }) };
      });
    });
    return sanitizePack({
      v: 1, createdAt: new Date().toISOString(), today: o.today,
      schedule: slots.map(function (s) { return { id: s.id, client: label[s.client], date: s.date, part: s.part || '', exercises: [] }; }),
      sessions: sessions
    });
  }

  // 形が不正なら例外。許可した項目だけで作り直して返す（名前などが紛れ込んでも落とす）。
  function sanitizePack(p) {
    if (!p || typeof p !== 'object' || p.v !== 1) throw new Error('packの形式が不正です');
    if (!Array.isArray(p.schedule) || p.schedule.length > PACK_MAX_SLOTS) throw new Error('予約枠の数が不正です');
    if (!p.sessions || typeof p.sessions !== 'object' || Array.isArray(p.sessions)) throw new Error('履歴の形式が不正です');
    var labels = Object.keys(p.sessions);
    if (labels.length > PACK_MAX_CLIENTS) throw new Error('顧客が多すぎます');
    var out = { v: 1, createdAt: clip(p.createdAt), today: DATE_RE.test(p.today) ? p.today : '', schedule: [], sessions: {} };
    p.schedule.forEach(function (s) {
      if (!s || typeof s.id !== 'string' || !s.id || s.id.length > 40 || !LABEL_RE.test(s.client) || !DATE_RE.test(s.date)) throw new Error('予約枠の内容が不正です');
      out.schedule.push({ id: s.id, client: s.client, date: s.date, part: clip(s.part), exercises: [] });
    });
    labels.forEach(function (lb) {
      if (!LABEL_RE.test(lb) || !Array.isArray(p.sessions[lb])) throw new Error('履歴の内容が不正です');
      out.sessions[lb] = p.sessions[lb].slice(0, PACK_MAX_SESSIONS).map(function (s) {
        if (!s || !DATE_RE.test(s.date)) throw new Error('履歴の日付が不正です');
        return { date: s.date, template: clip(s.template), part: clip(s.part),
          exercises: (Array.isArray(s.exercises) ? s.exercises : []).slice(0, PACK_MAX_EX).map(function (e) {
            return { name: clip(e && e.name), part: clip(e && e.part), unit: e && e.unit === '秒' ? '秒' : '回',
              sets: (Array.isArray(e && e.sets) ? e.sets : []).slice(0, PACK_MAX_SETS).filter(function (x) { return x && num(x.r); })
                .map(function (x) { return { w: num(x.w) ? x.w : 0, r: x.r }; }) };
          }) };
      });
    });
    return out;
  }


  // スマホのClaudeアプリ（コネクタ経由）に送る依頼文。ツールの使い方・案の作り方を1通で伝える。
  function connectorPrompt() {
    return [
      'トレカルのコネクタを使って、メニュー未設定の予約枠に次回メニュー案を作って保存してください。',
      '',
      '手順：',
      '1. list_open_slots で予約枠を取得（枠が無ければ、その旨を伝えて終了）。',
      '2. 枠がある人ごとに get_progression_hints と get_client_history（weeks=8）を呼ぶ。',
      '3. 枠ごとに案を作り、save_proposals を1回だけ呼んで保存する。',
      '4. 保存した件数と、除外された件数・理由を3行以内で教えてください。',
      '',
      '案の作り方：',
      '・get_progression_hints の suggestion を根拠にする。伸びている種目は重量か回数を小さく上げ、停滞が続く種目は重量を下げて回数を調整するか種目を入れ替える。',
      '・前回から14日超空いている人は重量を据え置きか軽めに。直近の実施と部位が偏らないように。枠に part の指定があればそれを優先。',
      '・重量は前回の最大重量の+10%以内。履歴のない種目は重量0。1メニューは最大8種目、1種目は最大6セット。',
      '・種目名は履歴にある名前か標準の種目名を、一字一句そのまま使う。',
      '・memo に理由を1行で書く。',
      'save_proposals の items は {slotId, template, part, exercises:[{name, sets:[{w, r}]}], memo} の配列です。'
    ].join('\n');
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

  return { buildPrompt: buildPrompt, parseResponse: parseResponse, openSlots: openSlots, extractJson: extractJson,
    buildPack: buildPack, sanitizePack: sanitizePack, connectorPrompt: connectorPrompt };
});
