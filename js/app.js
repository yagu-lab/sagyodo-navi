/*
 * 作業道NAVI メイン（画面操作・描画・Worker との連携）
 *  - 左パネルはタブで「1 地形・エリア」（DEM・事業エリア・対象エリア・回避エリア・既設路網）と「2 ルート設計」を切り替える
 *  - 「2 ルート設計」は ① 探索（幹線／支線／支線（自動）を選んで点を置く）→ ② 探索結果（種類ごとの路線一覧）
 *    → ③ 探索条件 の順に並ぶ。選んだ路線の評価は画面下のドック（評価表＋縦断面図）に出す
 *  - 路線の色は種類ごとに統一（幹線＝黒・太め、支線＝青、支線（自動）＝紫）。縦断勾配の色分けは「縦断勾配で色分け」がオンのときだけ
 *    （選択中の路線も同じ。選択は太い縁取りで強調する）
 *  - 計画路線どうしは分岐点を除いて交差しない（探索で横切れない）。既設路網を横切るかは探索条件で選ぶ
 *    （例外は起点・終点で接続する相手の道の出入り口だけ。支線（自動）は交差する形しか見つからなければ作らない）
 *  - 点の置き方は全種類で共通：起点を置くと「終点」待ちへ進む。幹線が1本もないときは最初から「起点」待ち。
 *    支線（手動）は任意（「＋ 支線を追加」で作る）。地図上の路線・点はクリックで選択、「選択解除」（Esc）で選択なしに戻る
 *  - 「元に戻す」（Ctrl+Z / ⌘Z・最大30手）、プロジェクトの「新規・開く・保存」、種類ごとの表示／非表示・まとめて削除
 *  - 既設路網（読込・推定）・設計済み路線へ点をスナップできる
 *  - 事業エリア（必須）は作業道を検討する範囲の上限で、路線は境界から決めた距離（siteBuf）だけ内側を通る。対象エリア（任意）は目安ライン・
 *    支線（自動）・路網密度の範囲（なければ事業エリア全体）、回避エリアは探索で通行禁止（重なりは回避が優先）
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  // 文字の書体（CSS の --font）。地図の canvas の文字と印刷の文書に使う
  const FONT = getComputedStyle(document.documentElement).getPropertyValue('--font').trim() || 'sans-serif';
  /** ラジオボタンの組（name）で選ばれている値（なければ null） */
  const radioValue = (name) => { const el = document.querySelector(`input[name="${name}"]:checked`); return el ? el.value : null; };
  const E = window.SDEngine;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const fmt = (v, d = 0) => (v == null || v !== v ? '-' : Number(v).toLocaleString('ja-JP', { minimumFractionDigits: d, maximumFractionDigits: d }));
  const PARAM_KEY = 'sagyodo-navi.params.v1';
  const SNAP_PX = 14;      // スナップの吸着距離（画面ピクセル）
  const MIN_LEN = 1;       // これ未満の延長（m）は評価の警告に数えない（計算上の端数）
  // エリアの種類（左パネルの並び順）
  const CAT = {
    site: { label: '事業エリア', short: '事業', Cap: 'Site', fill: 'transparent', stroke: '#e03131', layer: 'lySite' },
    target: { label: '対象エリア', short: '対象', Cap: 'Target', fill: 'rgba(47, 158, 68, .2)', stroke: '#2b8a3e', layer: 'lyTarget' },
    avoid: { label: '回避エリア', short: '回避', Cap: 'Avoid', fill: 'rgba(240, 101, 149, .32)', stroke: '#c2255c', layer: 'lyAvoid' },
  };
  const CATS = Object.keys(CAT);
  const SITE_BUF = 5, SITE_BUF_MAX = 50;   // 事業エリアの境界から離す距離の初期値・上限 m
  const DESIGN_MODES = ['start', 'via', 'goal'];
  // 路線の種類（① 探索のタブ・② 探索結果のグループ）。地図の線の色は種類ごとに統一（幹線＝黒・太め、支線＝青、支線（自動）＝紫）
  const KIND = {
    main: { label: '幹線', newLabel: '＋ 新しい幹線', color: '#1f2328', width: 4.5 },
    branch: { label: '支線', newLabel: '＋ 支線を追加', color: '#1c64d6', width: 3.5 },
    auto: { label: '支線（自動）', newLabel: '', color: '#7b3fe4', width: 3.5 },
  };
  const KINDS = ['main', 'branch', 'auto'];
  const colorOf = (r) => KIND[r.kind].color;
  // 種類ごとの表示／非表示（「表示・凡例」のチェック。データは消さない＝見え消し）。
  // 隠すときは選択中の路線も隠す（選択は外す）。路線を作る・選ぶときに隠れていれば表示に戻す（Ver.1.32）
  const KIND_LAYER = { main: 'lyMain', branch: 'lyBranch', auto: 'lyAuto' };
  const kindShown = (k) => $(KIND_LAYER[k]).checked;
  const shown = (r) => kindShown(r.kind);
  /** エリアを描くモード（'site-poly' 等）なら、その種類（そうでなければ null） */
  const drawCatOf = (m) => (m && m.endsWith('-poly') ? m.slice(0, -5) : null);

  /* ------------------------------------------------------------------ *
   * Worker 呼び出し
   * ------------------------------------------------------------------ */
  let worker = null, seq = 0;
  const pending = new Map();
  function startWorker() {
    worker = new Worker('js/worker.js');
    worker.onmessage = (e) => {
      const m = e.data, p = pending.get(m.id);
      if (!p) return;
      if (m.type === 'progress') { p.onProgress && p.onProgress(m.text, m.ratio); return; }
      pending.delete(m.id);
      if (m.type === 'result') p.resolve(m.value); else p.reject(new Error(m.message));
    };
    worker.onerror = (e) => {
      const err = new Error('解析処理でエラーが発生しました: ' + (e.message || '不明なエラー'));
      for (const p of pending.values()) p.reject(err);
      pending.clear();
    };
  }
  // 地形の解析・事業エリアを使う処理は、事業エリアを Worker に伝え、細かい解析（広いDEMのとき）が済んでから行う
  const NEEDS_SITE = new Set(['route', 'guides', 'coverage', 'branchPlan', 'evaluate', 'query', 'mesh', 'planLines', 'offSite']);
  function call(type, payload, onProgress, transfer) {
    if (NEEDS_SITE.has(type)) return ensureSite(onProgress).then(() => post(type, payload, onProgress, transfer));
    return post(type, payload, onProgress, transfer);
  }
  function post(type, payload, onProgress, transfer) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject, onProgress });
      worker.postMessage(Object.assign({ id, type }, payload), transfer || []);
    });
  }

  /* ------------------------------------------------------------------ *
   * 状態
   * ------------------------------------------------------------------ */
  const S = {
    meta: null,
    epsg: null,
    img: { shade: null, slope: null, stream: null, roads: null }, // {bmp, x0, y0, w, h, res}
    roads: null,            // 既設路網（推定） {mask, w, h, res, x0, y0, count, length}
    contour: null,          // {minor: Path2D, major: Path2D, x0, y0}
    networks: [],           // 既設路網（読込） {id, name, lines:[{pts, name}], length}
    cover: null,            // 道から遠い場所 {sig, far, thr, regions:[{x,y,ha,reason}], planned, img}
    autoFails: null,        // 支線（自動）にできなかった目安ラインの区切りと理由 {gid, list:[{pts, why}], stopped（「中止」で打ち切った。Ver.1.42）}（「つなげず」の内訳）
    guides: null,           // 支線の目安ライン {spacing, lines:[{level, z, pts, length}], base: 基線として使った道 [{k:'net'|'main'|'branch', id, li}], total, areaHa, sig, roadsSig, stamp}
    baseHover: false,       // 目安ライン枠の「基線」の文字にマウスを重ねている間（地図で基線の道を強調する。Ver.1.45）
    areas: [],              // エリア {id, cat:'site'|'target'|'avoid', rings, name, dem: 事業エリアの「DEMデータの範囲」なら true}
    siteBuf: SITE_BUF,      // 事業エリアの境界から離す距離 m
    routes: [],             // 路線 {id, kind:'main'|'branch'|'auto', name, color, parent, pts:{start, vias, goal}, result, partial, fail, xsExtra: 手で足した横断の測点の距離 [m…]}
    sel: null,              // 選択中の路線 id（null＝選択なし）
    kind: 'main',           // ① 探索で選んでいる路線の種類
    hover: null,            // マウスを重ねている路線 {id, map}（map: 地図上でのホバー＝クリックで選択できる）
    tab: 'data',
    mode: null,             // 'start' | 'via' | 'goal' | 'site-poly' | 'target-poly' | 'avoid-poly' | null
    draft: null,            // 描画中のエリア {cat, pts}
    snap: null,             // カーソル位置のスナップ候補 {p, kind, routeId, label}
    cursor: null,           // カーソルの world 座標
    closing: false,         // 多角形の描画中、カーソルが始点に重なっている（クリックで閉じる）
    hoverIdx: -1,
    busy: false,
    unit: 'deg',            // 傾斜の単位の表示・入力（'deg' | 'pct'。計算と保存はいつも °。Ver.1.50）
    lowGoal: { type: 'even', v: 100 },   // 横断・土量の「路面を下げる目安」の条件（GOAL の種類と、余らせたい土量 m³〔地山〕。変えるたびに新しい物にする。Ver.1.49）
    paramsSet: null,        // 今の路線を探索した探索条件（JSON。条件の変更の確認・「元に戻す」・保存に使う）
    focusSaved: null,       // 「路網だけ表示」を押す前の表示の状態（押していなければ null）
  };
  let nextId = 1;

  /* ---------- 元に戻す（操作の直前の状態を最大 30 手まで記録） ---------- */
  const HISTORY_MAX = 30;
  let history = [];
  /** 今の状態の写し。路線は点（pts）を複製し、探索結果・エリア・既設路網・目安ラインは作り直す時に差し替わるだけなので共有する */
  function snapshot(label) {
    return {
      label, sel: S.sel, kind: S.kind, guides: S.guides, autoFails: S.autoFails, areas: S.areas.slice(), siteBuf: S.siteBuf, networks: S.networks.slice(),
      params: S.paramsSet,   // 路線を探索したときの探索条件（「元に戻す」で条件も一緒に戻す）
      routes: S.routes.map((r) => Object.assign({}, r, { pts: { start: r.pts.start, vias: r.pts.vias.slice(), goal: r.pts.goal } })),
    };
  }
  /** 操作の直前に呼ぶ（label: 「元に戻す」で何が戻るか） */
  function remember(label) {
    markDirty();
    history.push(snapshot(label));
    if (history.length > HISTORY_MAX) history.shift();
    updateUndo();
  }
  function clearHistory() { history = []; updateUndo(); }
  function updateUndo() {
    const b = $('btnUndo'), h = history[history.length - 1];
    b.disabled = !h;
    b.title = h ? `1つ前の操作「${h.label}」を取り消します（Ctrl+Z / ⌘Z）` : '元に戻せる操作はありません';
  }
  function undo() {
    if (S.draft) { undoPolyVertex(); return; }   // 多角形の描画中は頂点を1つ戻す
    if (!history.length) return;
    if (S.busy || routeQueue.size) { toast('探索中は元に戻せません。終わってからもう一度押してください。', true); return; }
    const h = history.pop();
    Object.assign(S, { routes: h.routes, areas: h.areas, siteBuf: h.siteBuf, networks: h.networks, guides: h.guides, autoFails: h.autoFails, kind: h.kind });
    if (h.params && h.params !== S.paramsSet) { writeParams(JSON.parse(h.params)); syncSbParams(); S.paramsSet = h.params; saveParams(); }
    S.sel = h.routes.some((r) => r.id === h.sel) ? h.sel : null;
    if (selRoute()) showKind(selRoute().kind);
    S.hover = null; S.hoverIdx = -1; S.draft = null;
    setMode(null);
    renderDataPanel();
    renderRoutePanel();
    if (!hasSite()) setTab('data');
    view.requestRender();
    updateUndo();
    toast(`元に戻しました（${h.label}）。`);
  }

  const view = new MapView($('map'));
  const tiles = new TileLayer(view);
  const chart = new ProfileChart($('profileCanvas'));

  const selRoute = () => S.routes.find((r) => r.id === S.sel) || null;
  const routeById = (id) => S.routes.find((r) => r.id === id) || null;
  const areasOf = (cat) => S.areas.filter((a) => a.cat === cat);
  const hasVectors = () => S.networks.length > 0 || S.areas.length > 0;
  // 事業エリア：作業道を検討する範囲の上限（必須）。「DEMデータの範囲」（dem: true）か、多角形（複数可）のどちらか
  const sites = () => areasOf('site');
  const hasSite = () => S.areas.some((a) => a.cat === 'site');
  const siteDem = () => sites().find((a) => a.dem) || null;

  /* ------------------------------------------------------------------ *
   * 傾斜の単位（° と ％。「表示・凡例」の一番上で切り替える。Ver.1.50）
   *  計算・保存・「元に戻す」の記録・Worker とのやり取りは、いつも °。画面に出すときと、入力欄が書き換えられたときだけ直す。
   *  切り替わるのは縦断勾配と地盤傾斜だけ（カーブの交角＝°、のり面の勾配＝1:n、横断溝の間隔の基準＝％ はそのまま）。
   * ------------------------------------------------------------------ */
  const UNIT_KEY = 'sagyodo-navi.slopeUnit';   // 使う人の好みなので、「新規」でも消さず、プロジェクトの保存ファイルにも入れない
  const isPct = () => S.unit === 'pct';
  const toPct = (deg) => (deg == null ? NaN : Math.tan(deg * Math.PI / 180) * 100);
  /** 傾斜（°）を、選んだ単位の文字に */
  const slopeText = (deg, d = 0) => (isPct() ? `${fmt(toPct(deg), d)}%` : `${fmt(deg, d)}°`);
  /** 縦断勾配（°・符号つき）を、選んだ単位の文字に。もう一方の単位もかっこ書きで添える */
  const gradeText = (deg) => (deg >= 0 ? '+' : '') + slopeText(deg, 1) + (isPct() ? `（${fmt(deg, 1)}°）` : `（${fmt(toPct(deg))}%）`);
  /**
   * 文の中の「35°」「30〜35°」を、選んだ単位に書き直す。％ のときは「70%（35°）」のように元の ° も添える（指針の基準値は ° のため）。
   * bare：° を添えない（凡例・探索条件の欄の名前・評価表の行の名前）。inner：文の全体がかっこの中にある（〔〕で添える）
   */
  function unitText(text, { bare = false, inner = false } = {}) {
    if (!isPct()) return text;
    const pct = (v) => { const q = toPct(+v); return fmt(q, q < 10 ? 1 : 0); };
    return text.replace(/(\d+(?:\.\d+)?)(?:〜(\d+(?:\.\d+)?))?°/g, (deg, a, b, at) => {
      const t = `${pct(a)}${b ? `〜${pct(b)}` : ''}%`, before = text.slice(0, at);
      if (bare) return t;
      return t + (inner || before.split('（').length > before.split('）').length ? `〔${deg}〕` : `（${deg}）`);
    });
  }
  /** 傾斜の入力欄（③ 探索条件）。値は °（deg）で覚え、欄には選んだ単位の数字を出す。digits：％ のときの小数の桁数 */
  const SLOPE_IN = {};
  for (const [id, key, digits] of [['pGradeStd', 'gradeStd', 1], ['pGradeMax', 'gradeMax', 1], ['pSbSlope', 'sbSlope', 0]]) {
    const el = $(id);
    SLOPE_IN[key] = { el, digits, min: +el.min, max: +el.max, step: el.step, deg: E.DEFAULT_PARAMS[key], def: E.DEFAULT_PARAMS[key] };
  }
  const slopeInNum = (q, v) => +Number(v).toFixed(isPct() ? q.digits : 1);   // 欄に出す桁数にそろえた数字
  const slopeInOf = (q, deg) => slopeInNum(q, isPct() ? toPct(deg) : deg);
  /** 欄の数字・範囲・矢印の1段（％ は 1% ずつ）を、選んだ単位で出す */
  function showSlopeIn(q) {
    const pct = isPct();
    q.el.min = pct ? Math.ceil(toPct(q.min)) : q.min;
    q.el.max = pct ? Math.floor(toPct(q.max)) : q.max;
    q.el.step = pct ? 1 : q.step;
    q.el.value = slopeInOf(q, q.deg);
  }
  function setSlopeIn(q, deg) {
    q.deg = deg == null || !isFinite(deg) ? q.def : +deg;
    showSlopeIn(q);
  }
  /** 欄が書き換えられたときだけ ° に直す（丸めた数字を読み戻して値がずれないように、同じ数字なら触らない）。空欄は初期値、範囲の外は端の値にする */
  function takeSlopeIn(q) {
    const v = slopeInNum(q, parseFloat(q.el.value));
    if (v === slopeInOf(q, q.deg)) { showSlopeIn(q); return; }
    let deg = v;
    if (isPct()) {
      deg = Math.atan(v / 100) * 180 / Math.PI;
      const near = Math.round(deg * 2) / 2;   // 0.5° 刻みのきりのよい値と同じ数字なら、その値にする（17.6% → 10°、70% → 35°）
      deg = slopeInOf(q, near) === v ? near : Math.round(deg * 1e4) / 1e4;
    }
    setSlopeIn(q, clamp(deg, q.min, q.max));   // 空欄（NaN）は setSlopeIn が初期値にする
  }
  /** 単位を選ぶ：入力欄・説明の文（data-u・data-unit）・凡例・評価・縦断面図・走行視点の値を書き直す */
  function setSlopeUnit(unit) {
    S.unit = unit === 'pct' ? 'pct' : 'deg';
    document.querySelectorAll('input[name="slopeUnit"]').forEach((el) => (el.checked = el.value === S.unit));
    Object.values(SLOPE_IN).forEach(showSlopeIn);
    document.querySelectorAll('[data-unit]').forEach((el) => (el.textContent = isPct() ? '%' : '°'));
    document.querySelectorAll('[data-u]').forEach((el) => {
      const prop = el.classList.contains('info-dot') ? 'title' : 'textContent';
      if (el.degText == null) el.degText = el[prop];   // ° で書いた元の文
      el[prop] = unitText(el.degText, { bare: el.dataset.u === 'bare', inner: el.dataset.u === 'in' });
    });
    buildSlopeLegend();
    renderRoutePanel();
    if (V3D.drive) renderReadout();
  }
  chart.gradeText = gradeText; chart.slopeText = slopeText;

  /* ------------------------------------------------------------------ *
   * 幾何ユーティリティ
   * ------------------------------------------------------------------ */
  /** 折れ線の長さ */
  const polyLen = (l) => l.reduce((t, p, i) => (i ? t + Math.hypot(p[0] - l[i - 1][0], p[1] - l[i - 1][1]) : 0), 0);
  /** 折れ線上の最近傍点 → {p, d} */
  function nearestOnLine(pts, x, y) {
    let best = null;
    for (let i = 0; i + 1 < pts.length; i++) {
      const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
      const t = L2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L2)) : 0;
      const px = ax + t * dx, py = ay + t * dy, d = Math.hypot(x - px, y - py);
      if (!best || d < best.d) best = { p: [px, py], d };
    }
    return best;
  }
  function pointInRings(rings, x, y) {
    let inside = false;
    for (const ring of rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [ax, ay] = ring[j], [bx, by] = ring[i];
        if ((ay > y) !== (by > y) && x < ax + (y - ay) * (bx - ax) / (by - ay)) inside = !inside;
      }
    }
    return inside;
  }
  const areaBBox = (a) => a.bbox || (a.bbox = bboxOf(a.rings));
  /** 外枠の一覧をまとめた外枠 */
  const unionBox = (boxes) => boxes.reduce((a, c) => [Math.min(a[0], c[0]), Math.min(a[1], c[1]), Math.max(a[2], c[2]), Math.max(a[3], c[3])]);
  /*
   * 事業エリアを Worker に伝える（変わったときだけ。同時に呼ばれても1回）。
   *  range：通れる範囲（境界から siteBuf m 内側）。境界から離した線 lines と、通れる所がないか empty が返る
   *  focus：広いDEM（全体の解析が粗い）では、事業エリアとそのまわりを、広さに応じた細かさ（約400haまで 1m）で解析し直す。
   *         路線の探索・評価・目安ライン・沢筋の表示・3D は、その範囲では細かい結果を使う
   */
  const range = { key: '', promise: null, info: null }, focus = { key: '', promise: null, info: null, busy: false };
  const needsFocus = () => !!S.meta && S.meta.fineRes > 0 && S.meta.analysisRes > S.meta.fineRes * 1.05;
  const rangeKey = () => (S.meta && hasSite() ? `${sites().map(oid).join(',')}|${S.siteBuf}` : '');
  const focusKey = () => (needsFocus() && !siteDem() ? sites().map((a) => areaBBox(a).map(Math.round).join(',')).join(';') : '');
  function resetSite() {
    Object.assign(range, { key: '', promise: null, info: null });
    Object.assign(focus, { key: '', promise: null, info: null, busy: false });
    if (S.img) S.img.streamFine = null;
  }
  const ensureSite = (onProgress) => Promise.all([ensureRange(), ensureFocus(onProgress)]);
  function ensureRange() {
    const key = rangeKey();
    if (key === range.key) return range.promise || Promise.resolve();
    Object.assign(range, { key, info: null });
    const p = post('site', key ? { areas: siteDem() ? null : sites().map(areaMsg), buffer: S.siteBuf } : { none: true }).then((v) => {
      if (range.promise !== p) return;
      range.info = key ? v : null;
      renderSiteInfo();
      view.requestRender();
    });
    range.promise = p;
    return p;
  }
  function ensureFocus(onProgress) {
    const key = focusKey();
    if (key === focus.key) return focus.promise || Promise.resolve();
    focus.key = key;
    focus.busy = !!key;
    if (S.img) S.img.streamFine = null;
    const p = post('focus', { boxes: key ? sites().map(areaBBox) : [] }, onProgress).then(async (v) => {
      if (focus.promise !== p) return;
      const st = v && v.stream;
      const img = st ? { bmp: await toBitmap(st.img, st.w, st.h), x0: st.x0, y0: st.y0, w: st.w, h: st.h, res: st.res } : null;
      if (focus.promise !== p) return;
      Object.assign(focus, { info: v, busy: false });
      S.img.streamFine = img;
      renderSiteInfo();
      view.requestRender();
    }, (e) => {
      if (focus.promise !== p) return;
      Object.assign(focus, { info: null, busy: false });
      renderSiteInfo();
      toast('事業エリアを細かく解析できませんでした（' + e.message + '）。全体の解析のまま使います。', true);
    });
    focus.promise = p;
    renderSiteInfo();
    return p;
  }
  function pointInArea(a, x, y) {
    const [x0, y0, x1, y1] = areaBBox(a);
    return x >= x0 && x <= x1 && y >= y0 && y <= y1 && pointInRings(a.rings, x, y);
  }
  /** 事業エリアの中か（境界のすぐ外 E.SITE_TOL m までは、境界沿いの林道などへつなげるよう中とみなす） */
  function nearSite(x, y) {
    const T = E.SITE_TOL;
    return sites().some((a) => {
      const [x0, y0, x1, y1] = areaBBox(a);
      return x >= x0 - T && x <= x1 + T && y >= y0 - T && y <= y1 + T &&
        (pointInRings(a.rings, x, y) || a.rings.some((r) => nearestOnLine(r.concat([r[0]]), x, y).d <= T));
    });
  }
  /** 1つのエリアの面積（「DEMデータの範囲」は、標高データのある部分） */
  function areaSize(a) {
    if (a.dem && S.meta) return S.meta.validArea;
    let A = 0;
    for (const ring of a.rings) {
      let s = 0;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) s += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
      A += s / 2;
    }
    return Math.abs(A);
  }
  const fmtArea = (m2) => (m2 >= 10000 ? `${fmt(m2 / 10000, 2)} ha` : `${fmt(m2)} m²`);
  const lineOf = (r) => (r.result ? r.result.line : null);
  function lineHitsArea(line, a) {
    return !!line && line.some(([x, y]) => pointInArea(a, x, y));
  }
  function insideDem(x, y) {
    const m = S.meta;
    return m && x >= m.x0 && x <= m.x1 && y <= m.y0 && y >= m.y1;
  }
  function overlapsDem(ptsList) {
    return ptsList.some((pts) => pts.some(([x, y]) => insideDem(x, y)));
  }
  /** r の子孫（r 自身を含む）の id 集合 */
  function descendants(r) {
    const set = new Set([r.id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const c of S.routes) if (c.parent != null && set.has(c.parent) && !set.has(c.id)) { set.add(c.id); grew = true; }
    }
    return set;
  }

  /* ---------- エリアの面積（重なりを除く）と路網密度 ---------- */
  /** 横線 y が、エリアの一覧のどれかの中を通る区間 [x0, x1] の一覧（重なりは1つにまとめる） */
  function spansAt(list, y) {
    const iv = [];
    for (const a of list) {
      const b = areaBBox(a), xs = [];
      if (y < b[1] || y > b[3]) continue;
      for (const ring of a.rings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const [ax, ay] = ring[j], [bx, by] = ring[i];
          if ((ay > y) !== (by > y)) xs.push(ax + (y - ay) * (bx - ax) / (by - ay));
        }
      }
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) iv.push([xs[k], xs[k + 1]]);
    }
    iv.sort((p, q) => p[0] - q[0]);
    const out = [];
    for (const [a, b] of iv) { const l = out[out.length - 1]; if (l && a <= l[1]) l[1] = Math.max(l[1], b); else out.push([a, b]); }
    return out;
  }
  /** エリアの一覧 list のうち、clips（一覧の一覧）のどれにも入っている部分の面積 m²。重なりは1回だけ数える（横線 2,000 本で測る） */
  function areaWithin(list, clips) {
    if (!list.length) return 0;
    const [, y0, , y1] = unionBox(list.map(areaBBox)), n = 2000, dy = (y1 - y0) / n;
    let A = 0;
    for (let i = 0; i < n; i++) {
      const y = y0 + (i + 0.5) * dy;
      let iv = spansAt(list, y);
      for (const c of clips) {
        if (!iv.length) break;
        const other = spansAt(c, y);
        iv = iv.flatMap(([a, b]) => other.map(([p, q]) => [Math.max(a, p), Math.min(b, q)]).filter(([p, q]) => q > p));
      }
      for (const [a, b] of iv) A += b - a;
    }
    return A * dy;
  }
  /** 「DEMデータの範囲」の四角（事業エリアの選択肢と、面積を DEM の中に限るとき） */
  const demArea = () => { const m = S.meta; return { cat: 'site', dem: true, name: 'DEMデータの範囲', rings: [[[m.x0, m.y0], [m.x1, m.y0], [m.x1, m.y1], [m.x0, m.y1]]] }; };
  const areaMemo = { key: '', site: 0, target: 0 };
  /** 事業エリアの面積 site と、そのうち対象エリアの部分 target（m²。DEM の外は除く。対象エリアがなければ target は 0） */
  function areaSums() {
    const key = S.meta ? [oid(S.meta), ...S.areas.filter((a) => a.cat !== 'avoid').map(oid)].join(',') : '';
    if (key === areaMemo.key) return areaMemo;
    const D = S.meta ? [demArea()] : [], s = sites();
    return Object.assign(areaMemo, { key, site: !key ? 0 : siteDem() ? S.meta.validArea : areaWithin(s, [D]), target: key && s.length ? areaWithin(areasOf('target'), [s, D]) : 0 });
  }
  /** 目安ライン・支線（自動）・路網密度の対象：対象エリア、なければ事業エリア全体 */
  const effTargets = () => (areasOf('target').length ? areasOf('target') : sites());
  /** 対象の面積 m²（事業エリアの中だけ）と呼び方 */
  const effArea = () => (areasOf('target').length ? areaSums().target : areaSums().site);
  const effLabel = () => (areasOf('target').length ? '対象エリア' : '事業エリア');
  /** 対象エリアを指定せずに支線（自動）を作るとき、対象エリアで絞ることを勧める広さ ha（作成の時間は広さの2乗に近い割合で延びる。160ha で約12分） */
  const AUTO_WIDE_HA = 160;
  /** 対象（事業エリアの中の対象エリア。なければ事業エリア全体）を通る路線の延長（m） */
  function lengthInTargets(routes) {
    const T = effTargets(), s = sites(), hit = (list, x, y) => list.some((a) => pointInArea(a, x, y));
    const inside = (x, y) => hit(T, x, y) && (T[0].cat === 'site' || hit(s, x, y));
    let L = 0;
    if (!T.length) return 0;
    for (const r of routes) {
      const p = r.result.profile;
      for (let i = 1; i < p.x.length; i++) {
        const mx = (p.x[i] + p.x[i - 1]) / 2, my = (p.y[i] + p.y[i - 1]) / 2;
        if (inside(mx, my)) L += Math.hypot(p.x[i] - p.x[i - 1], p.y[i] - p.y[i - 1]);
      }
      // スイッチバックの踊り場（突っ込み）も作設する道なので含める（中点で内外を判定）
      for (const b of r.result.switchbacks || []) {
        if (inside((b.at[0] + b.end[0]) / 2, (b.at[1] + b.end[1]) / 2)) L += b.len;
      }
    }
    return L;
  }

  /* ------------------------------------------------------------------ *
   * スナップ（設計済み路線 → 既設路網（読込） → 既設路網（推定）の順に優先。事業エリアの外の道には吸い付かない）
   * ------------------------------------------------------------------ */
  /** mpp：画面 1px に当たる長さ m（2D は 1/縮尺、3D はカーソルの所の値） */
  function findSnap(x, y, exclude, mpp = 1 / view.scale) {
    const tol = SNAP_PX * mpp, ok = (n, best) => n && n.d <= tol && (!best || n.d < best.d) && nearSite(...n.p);
    let best = null;
    for (const r of S.routes) {
      const line = lineOf(r);
      if (!line || !shown(r) || (exclude && exclude.has(r.id))) continue;
      const n = nearestOnLine(line, x, y);
      if (ok(n, best)) best = { p: n.p, d: n.d, kind: 'route', routeId: r.id, label: `${r.name}から分岐` };
    }
    if (best) return best;
    if ($('lyNetwork').checked) {
      for (const net of S.networks) for (const l of net.lines) {
        const n = nearestOnLine(l.pts, x, y);
        if (ok(n, best)) best = { p: n.p, d: n.d, kind: 'network', label: l.name ? `既設路網（${l.name}）に接続` : '既設路網に接続' };
      }
      if (best) return best;
    }
    const R = S.roads;
    if (R && R.count && $('lyRoads').checked) {
      const ci = Math.floor((x - R.x0) / R.res), cj = Math.floor((R.y0 - y) / R.res);
      const rad = Math.min(200, Math.ceil(tol / R.res));
      let bd = Infinity, bi = -1, bj = -1;
      for (let j = Math.max(0, cj - rad); j <= Math.min(R.h - 1, cj + rad); j++) {
        for (let i = Math.max(0, ci - rad); i <= Math.min(R.w - 1, ci + rad); i++) {
          if (!R.mask[j * R.w + i]) continue;
          const d = (i - ci) * (i - ci) + (j - cj) * (j - cj);
          if (d < bd) { bd = d; bi = i; bj = j; }
        }
      }
      if (bi >= 0) {
        const p = [R.x0 + (bi + 0.5) * R.res, R.y0 - (bj + 0.5) * R.res];
        const d = Math.hypot(p[0] - x, p[1] - y);
        if (ok({ p, d })) return { p, d, kind: 'cand', label: '既設路網（推定）に接続' };
      }
    }
    return null;
  }

  /* ------------------------------------------------------------------ *
   * 描画レイヤ
   * ------------------------------------------------------------------ */
  const opac = (id) => $(id).value / 100;
  function drawRaster(ctx, v, im, alpha, smooth) {
    if (!im || alpha <= 0) return;
    const [sx, sy] = v.toScreen(im.x0, im.y0);
    ctx.globalAlpha = alpha;
    ctx.imageSmoothingEnabled = smooth || im.res * v.scale < 3;
    ctx.drawImage(im.bmp, sx, sy, im.w * im.res * v.scale, im.h * im.res * v.scale);
  }
  /** 沢筋・水みち：事業エリアを細かく解析し直した範囲は、その結果に置き換えて描く */
  function drawStream(ctx, v) {
    if (!$('lyStream').checked) return;
    const a = opac('opDem') * opac('opStream'), F = S.img.streamFine;
    if (!F) { drawRaster(ctx, v, S.img.stream, a, false); return; }
    const [fx, fy] = v.toScreen(F.x0, F.y0), fw = F.w * F.res * v.scale, fh = F.h * F.res * v.scale;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.rect(fx, fy, fw, fh);
    ctx.clip('evenodd');
    drawRaster(ctx, v, S.img.stream, a, false);
    ctx.restore();
    drawRaster(ctx, v, F, a, false);
  }
  /** 角の丸い四角（roundRect のない古いブラウザでは四角） */
  const roundRect = (ctx, x, y, w, h, r) => (ctx.roundRect ? ctx.roundRect(x, y, w, h, r) : ctx.rect(x, y, w, h));
  function pathOf(ctx, v, pts, close) {
    ctx.beginPath();
    pts.forEach(([x, y], i) => { const [sx, sy] = v.toScreen(x, y); i ? ctx.lineTo(sx, sy) : ctx.moveTo(sx, sy); });
    if (close) ctx.closePath();
  }

  /** データの物の番号（同じ物なら同じ番号）。描いた時と変わったかを見分ける印に使う（地図の地形の層・3D） */
  const oids = new WeakMap();
  let oidN = 0;
  const oid = (o) => (o ? oids.get(o) || (oids.set(o, ++oidN), oidN) : 0);
  // DEM 由来の表示は「DEMデータ」の濃さ（opDem）を掛ける。路網・エリア・路線には掛けない
  // 地形の層（背景地図・DEM の絵・既設路網（推定））：見え方の印（terrainKey）が変わらない間は、地図は描いた絵を使い回す
  // （viewer の cacheLayers。Ver.1.42：広い DEM の等高線は描くのに1回 0.5秒以上かかり、路線にマウスを重ねる・支線（自動）を作る間に地図が固まっていた）
  const TERRAIN_LAYERS = [
    (ctx, v) => tiles.draw(ctx, v),
    (ctx, v) => { if ($('lyShade').checked) drawRaster(ctx, v, S.img.shade, opac('opDem') * opac('opShade') * (tiles.source ? 0.5 : 1), true); },
    (ctx, v) => { if ($('lySlope').checked) drawRaster(ctx, v, S.img.slope, opac('opDem') * opac('opSlope'), false); },
    drawStream,
    drawContours,
    (ctx, v) => { if ($('lyRoads').checked) drawRaster(ctx, v, S.img.roads, opac('opRoads'), false); },
  ];
  const terrainKey = () => [tiles.source, tiles.epsg, tiles.version,
    ...['lyShade', 'lySlope', 'lyStream', 'lyContour', 'lyRoads'].map((id) => +$(id).checked),
    ...['opDem', 'opShade', 'opSlope', 'opStream', 'opContour', 'opRoads'].map((id) => $(id).value),
    ...[S.img.shade, S.img.slope, S.img.stream, S.img.streamFine, S.img.roads, S.contour].map(oid)].join(',');
  // 地面に描く層（3D表示では、この層を1枚の絵に描いて地形に貼る）。路線・点・札・描画中の線は、その上に描く
  const GROUND_LAYERS = [...TERRAIN_LAYERS, drawNetworks, drawAreas, drawGaps, drawGuides];
  view.layers.push(...GROUND_LAYERS, drawRoutes, drawBaseHover, drawMarkers, drawGapLabels, drawOverlay, sync3D);   // sync3D：3D表示中は、変わった所を3Dにも写す
  view.cacheLayers = TERRAIN_LAYERS.length;
  view.cacheKey = terrainKey;

  function drawContours(ctx, v) {
    const c = S.contour;
    const a = opac('opDem') * opac('opContour');
    if (!c || !$('lyContour').checked || a <= 0) return;
    ctx.globalAlpha = a;
    v.setWorldTransform(ctx, c.x0, c.y0);
    const px = 1 / v.scale;
    // 3D の模様（v.drape）では少し太く濃く：見渡すと絵が縮み、細い線は薄れるため
    const [a1, w1, a2, w2] = v.drape ? [0.8, 1, 1, 1.8] : [0.55, 0.7, 0.85, 1.4];
    ctx.strokeStyle = `rgba(70, 55, 35, ${a1})`;
    ctx.lineWidth = w1 * px;
    ctx.stroke(c.minor);
    ctx.strokeStyle = `rgba(70, 55, 35, ${a2})`;
    ctx.lineWidth = w2 * px;
    ctx.stroke(c.major);
  }

  function drawNetworks(ctx, v) {
    if (!S.networks.length || !$('lyNetwork').checked || opac('opNetwork') <= 0) return;
    ctx.globalAlpha = opac('opNetwork');
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    for (const [w, col] of [[6, 'rgba(255,255,255,.95)'], [3, XSView.COL.net]]) {   // 濃い茶色（黒は幹線と紛らわしいため）。路線と同じく線の幅＋3px の白い縁取り
      ctx.lineWidth = w; ctx.strokeStyle = col;
      for (const net of S.networks) for (const l of net.lines) { pathOf(ctx, v, l.pts); ctx.stroke(); }
    }
  }

  /** 点の列を道筋 p に足す。画面で 1px より細かい頂点は省く（頂点の多い区画が並ぶと、そのままでは1回の描き直しに 0.3秒以上かかる） */
  function tracePath(p, v, pts) {
    let lx = Infinity, ly = Infinity, n = 0;
    for (const [x, y] of pts) {
      const [sx, sy] = v.toScreen(x, y);
      if (Math.abs(sx - lx) + Math.abs(sy - ly) < 1) continue;
      if (n++) p.lineTo(sx, sy); else p.moveTo(sx, sy);
      lx = sx; ly = sy;
    }
  }
  /** エリアの一覧の道筋（塗り・線で使い回す）。画面に入らないエリアは除く（M：枠の線の太さを見込む幅 px） */
  function areaPaths(v, list) {
    const out = [], M = 12;
    for (const a of list) {
      const [x0, y0, x1, y1] = areaBBox(a), [l, t] = v.toScreen(x0, y1), [r, b] = v.toScreen(x1, y0);
      if (r < -M || l > v.w + M || b < -M || t > v.h + M) continue;
      const p = new Path2D();
      for (const ring of a.rings) { tracePath(p, v, ring); p.closePath(); }
      out.push(p);
    }
    return out;
  }
  /** 回避エリアの斜線模様（色の見分けに頼らず、対象エリアと区別できるように） */
  let hatchTile = null;
  function hatch(ctx) {
    if (!hatchTile) {
      hatchTile = document.createElement('canvas');
      hatchTile.width = hatchTile.height = 20;
      const c = hatchTile.getContext('2d');
      c.strokeStyle = 'rgba(194, 37, 92, .5)'; c.lineWidth = 2; c.lineCap = 'square';
      for (const d of [-20, 0, 20]) { c.moveTo(d, 20); c.lineTo(d + 20, 0); }
      c.stroke();
    }
    const p = ctx.createPattern(hatchTile, 'repeat');
    if (p.setTransform) p.setTransform(new DOMMatrix().scale(0.5));   // 2倍の細かさで描いた絵を縮めて使う
    return p;
  }
  /** 対象エリア → 回避エリア（斜線入り）→ 事業エリアの枠 の順（下から上へ） */
  function drawAreas(ctx, v) {
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    for (const cat of ['target', 'avoid']) {
      const st = CAT[cat];
      if (!$(st.layer).checked) continue;
      for (const p of areaPaths(v, areasOf(cat))) {
        for (const fill of cat === 'avoid' ? [st.fill, hatch(ctx)] : [st.fill]) { ctx.fillStyle = fill; ctx.fill(p, 'evenodd'); }
        ctx.strokeStyle = st.stroke; ctx.lineWidth = 2; ctx.stroke(p);
      }
    }
    if ($(CAT.site.layer).checked && hasSite()) drawSite(ctx, v);
  }
  /**
   * 事業エリア：外側を薄く暗くし、赤い太線（外に白い縁）で囲む。中は塗らない。境界から離した線（路線を通せる範囲の縁）は赤い点線。
   * 隣り合う区画の境目の線は出さず、全体の外周だけを見せる：別の絵に、外側の幕・線を描いてから、区画の中を消して重ねる。
   * 地図の位置・縮尺と事業エリアが変わらない間（マウスの移動・路線の作成中など）は、描いた絵（siteCanvas）を使い回す
   */
  let siteCanvas = null, siteKey = '';
  function drawSite(ctx, v) {
    const c = siteCanvas || (siteCanvas = document.createElement('canvas')), { width, height } = ctx.canvas;
    const key = [width, height, v.cx, v.cy, v.scale, rangeKey(), oid(range.info)].join('|');
    if (key !== siteKey) { siteKey = key; paintSite(c, width, height, v); }
    ctx.drawImage(c, 0, 0, v.w, v.h);
  }
  function paintSite(c, width, height, v) {
    c.width = width; c.height = height;   // 大きさを入れると、中身は消える
    const ctx = c.getContext('2d'), paths = areaPaths(v, sites());
    ctx.setTransform(v.dpr, 0, 0, v.dpr, 0, 0);
    if (!siteDem()) { ctx.fillStyle = 'rgba(24, 33, 28, .24)'; ctx.fillRect(0, 0, v.w, v.h); }
    ctx.lineJoin = 'round';
    for (const [w, col] of [[10, 'rgba(255, 255, 255, .92)'], [7, CAT.site.stroke]]) { ctx.lineWidth = w; ctx.strokeStyle = col; for (const p of paths) ctx.stroke(p); }
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = '#000';
    for (const p of paths) ctx.fill(p, 'evenodd');
    ctx.globalCompositeOperation = 'source-over';
    if (!range.info) return;
    for (const [w, col, dash] of [[3.5, 'rgba(255, 255, 255, .75)', []], [2, CAT.site.stroke, [3, 3]]]) {
      ctx.lineWidth = w; ctx.strokeStyle = col; ctx.setLineDash(dash);
      for (const l of range.info.lines) { ctx.beginPath(); tracePath(ctx, v, l); ctx.stroke(); }
    }
  }

  const GUIDE_COLOR = '#0b7285', GUIDE_NEAR_COLOR = '#e8590c';
  /** 支線の目安ライン（青緑の破線）。基線の道は、目安ライン枠の「基線」の文字にマウスを重ねている間だけ強調する（drawBaseHover） */
  function drawGuides(ctx, v) {
    const G = S.guides;
    if (!G || !$('lyGuide').checked) return;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    for (const l of G.lines) {
      pathOf(ctx, v, l.pts);
      ctx.strokeStyle = 'rgba(255,255,255,.85)'; ctx.lineWidth = 4.5; ctx.setLineDash([]); ctx.stroke();
      ctx.strokeStyle = GUIDE_COLOR; ctx.lineWidth = 2.2; ctx.setLineDash([9, 5]); ctx.stroke();
    }
    // 沢接近の区間（渓流から 12m 以内を沢に沿って走る所。指針「渓流沿いからは離す」の注意）は橙で上書きする
    ctx.strokeStyle = GUIDE_NEAR_COLOR; ctx.lineWidth = 3; ctx.setLineDash([9, 5]);
    for (const l of G.lines) for (const seg of l.near || []) { pathOf(ctx, v, seg); ctx.stroke(); }
    ctx.setLineDash([]);
  }

  /** 目安ライン枠の「基線」の文字にマウスを重ねている間、基線の道を路線の上に青緑の太い帯で強調する（Ver.1.45。常に出していた帯は道の線の下に隠れて見えなかった） */
  function drawBaseHover(ctx, v) {
    if (!S.baseHover) return;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.strokeStyle = GUIDE_COLOR; ctx.globalAlpha = 0.5; ctx.lineWidth = 14;
    for (const b of baseLinesNow()) { pathOf(ctx, v, b); ctx.stroke(); }
    ctx.globalAlpha = 1;
  }

  const GRADE_COLORS = ['#2e9d5b', '#f08c00', '#d6336c'];   // 縦断勾配の色：標準以内・標準超〜上限・上限超
  function gradeColor(g, st) {
    const a = Math.abs(g);
    return GRADE_COLORS[a <= st.gradeStd ? 0 : a <= st.gradeMax ? 1 : 2];
  }
  /** 路線を縦断勾配で色分けして描く（「縦断勾配で色分け」がオンのときの全路線） */
  function drawGraded(ctx, v, r, width) {
    const p = r.result.profile, n = p.x.length, st = r.result.stats;
    ctx.lineWidth = width;
    let i0 = 0;
    while (i0 < n - 1) {
      const col = gradeColor(p.grade[i0], st);
      let i1 = i0 + 1;
      while (i1 < n - 1 && gradeColor(p.grade[i1], st) === col) i1++;
      ctx.beginPath();
      for (let i = i0; i <= i1; i++) { const [sx, sy] = v.toScreen(p.x[i], p.y[i]); i === i0 ? ctx.moveTo(sx, sy) : ctx.lineTo(sx, sy); }
      ctx.strokeStyle = col; ctx.stroke();
      i0 = i1;
    }
  }
  function drawRoutes(ctx, v) {
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    const s0 = selRoute(), sel = s0 && shown(s0) ? s0 : null, hov = S.hover && S.hover.id, graded = $('lyGrade').checked;
    // 非選択の路線（幹線→支線→支線（自動）の順に重ね、幹線を下に）→ 選択中の路線（太い縁取りで強調）の順に描く。
    // 線の色は種類の色、「縦断勾配で色分け」のときは勾配の色（選択中の路線も同じ）。マウスを重ねた路線は太い光彩で強調
    const order = KINDS.flatMap((k) => (kindShown(k) ? S.routes.filter((r) => r.kind === k && r !== sel) : []));
    for (const r of order) {
      const col = colorOf(r), wd = KIND[r.kind].width;
      if (r.partial) drawPartial(ctx, v, r.partial, col);
      const line = lineOf(r) || (r.id === hov ? r.partial : null);
      if (!line) continue;
      pathOf(ctx, v, line);
      if (r.id === hov) {
        ctx.strokeStyle = col; ctx.globalAlpha = 0.3; ctx.lineWidth = 16; ctx.stroke(); ctx.globalAlpha = 1;
        if (!lineOf(r)) continue;
      }
      ctx.strokeStyle = 'rgba(255,255,255,.95)'; ctx.lineWidth = wd + 3; ctx.stroke();
      if (graded) drawGraded(ctx, v, r, wd);
      else { ctx.strokeStyle = col; ctx.lineWidth = wd; ctx.stroke(); }
    }
    if (sel && sel.partial) drawPartial(ctx, v, sel.partial, '#d6336c');
    if (sel && sel.result) drawSelected(ctx, v, sel, graded);
    // 排水施設の推奨位置（横断溝・洗い越し）
    if ($('lyDrain').checked) for (const r of S.routes) if (r.result && shown(r)) drawDrains(ctx, v, r, r === sel);
    // スイッチバック（踊り場・突っ込み＋SB 記号）は全路線について最前面に
    for (const r of S.routes) if (r.result && shown(r)) drawSwitchbacks(ctx, v, r, r === sel);
  }
  /* 排水施設の推奨位置（フェーズ4）。探索条件ではない（線形は変わらない）ので、土質を変えてもすぐ描き直す */
  const DRAIN_COLOR = '#1971c2';
  const drainMemo = new WeakMap();
  const DRAIN_SOIL_KEY = 'sagyodo-navi.drainSoil';
  // 表示／非表示を覚えるチェック（使う人の好み。手で切り替えた状態が次に開いたときの初期状態になる。「新規」でも消さない）
  const SHOW_KEYS = { lyDrain: 'sagyodo-navi.drainShow', lyGap: 'sagyodo-navi.gapShow' };
  const drainSoil = () => ($('selDrainSoil').value === 'soft' ? 'soft' : 'normal');
  function drainsOf(r) {
    const res = r && r.result;
    if (!res) return null;
    const soil = drainSoil();
    let m = drainMemo.get(res);
    if (!m || m.soil !== soil) { m = { soil, plan: E.drainPlan(res.profile, { soil }) }; drainMemo.set(res, m); }
    return m.plan;
  }
  /** 横断溝＝路線を横切る青い短い線、洗い越し＝青いひし形 */
  function drawDrains(ctx, v, r, isSel) {
    const plan = drainsOf(r);
    if (!plan || !plan.points.length) return;
    const k = isSel ? 1 : 0.75;
    ctx.lineCap = 'round';
    for (const q of plan.points) {
      const [sx, sy] = v.toScreen(q.x, q.y);
      if (q.type === 'ford') {
        const a = 7 * k;
        ctx.beginPath(); ctx.moveTo(sx, sy - a); ctx.lineTo(sx + a, sy); ctx.lineTo(sx, sy + a); ctx.lineTo(sx - a, sy); ctx.closePath();
        ctx.fillStyle = DRAIN_COLOR; ctx.fill(); ctx.lineWidth = 1.8; ctx.strokeStyle = '#fff'; ctx.stroke();
        continue;
      }
      // 画面上の路線の向き（y は画面で下向き）に直交する短い線
      const [ax, ay] = v.toScreen(q.x + Math.cos(q.ang), q.y + Math.sin(q.ang));
      const L = Math.hypot(ax - sx, ay - sy) || 1, nx = -(ay - sy) / L * 8 * k, ny = (ax - sx) / L * 8 * k;
      ctx.beginPath(); ctx.moveTo(sx - nx, sy - ny); ctx.lineTo(sx + nx, sy + ny);
      ctx.strokeStyle = '#fff'; ctx.lineWidth = isSel ? 6 : 4.5; ctx.stroke();
      ctx.strokeStyle = DRAIN_COLOR; ctx.lineWidth = isSel ? 3 : 2.2; ctx.stroke();
    }
  }
  const SB_COLOR = '#343a40';
  /** スイッチバック: 分岐点 J から進入方向の先へ延びる行き止まりの踊り場（路線の色の太線＋端の止め線）と「SB」記号 */
  function drawSwitchbacks(ctx, v, r, isSel) {
    const list = r.result.switchbacks;
    if (!list || !list.length) return;
    ctx.lineCap = 'butt';
    for (const b of list) {
      const [jx, jy] = v.toScreen(b.at[0], b.at[1]), [ex, ey] = v.toScreen(b.end[0], b.end[1]);
      const L = Math.hypot(ex - jx, ey - jy) || 1, nx = -(ey - jy) / L, ny = (ex - jx) / L;
      const bar = isSel ? 6 : 4.5;
      ctx.beginPath(); ctx.moveTo(jx, jy); ctx.lineTo(ex, ey);
      ctx.moveTo(ex + nx * bar, ey + ny * bar); ctx.lineTo(ex - nx * bar, ey - ny * bar);
      ctx.strokeStyle = 'rgba(255,255,255,.95)'; ctx.lineWidth = isSel ? 10 : 7.5; ctx.stroke();
      ctx.strokeStyle = isSel ? SB_COLOR : colorOf(r); ctx.lineWidth = isSel ? 6 : 4; ctx.stroke();
      // 記号は踊り場の行き止まりのさらに先（道のない側）に置き、線形を隠さない
      const off = isSel ? 16 : 12, bx = ex + (ex - jx) / L * off, by = ey + (ey - jy) / L * off;
      const w = isSel ? 24 : 19, h = isSel ? 15 : 12;
      ctx.beginPath();
      roundRect(ctx, bx - w / 2, by - h / 2, w, h, h / 2);
      ctx.fillStyle = SB_COLOR; ctx.shadowColor = 'rgba(0,0,0,.3)'; ctx.shadowBlur = 3; ctx.fill(); ctx.shadowBlur = 0;
      ctx.lineWidth = 1.5; ctx.strokeStyle = '#fff'; ctx.stroke();
      ctx.font = `bold ${isSel ? 10 : 8.5}px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = '#fff'; ctx.fillText('SB', bx, by + 0.5);
    }
    ctx.lineCap = 'round';
  }
  /**
   * 選択中の路線：選択の強調（光彩＋種類の色の外縁＋白の縁取りで太く）と、線の色（種類の色／「縦断勾配で色分け」のときは勾配の色）を分けて描く。
   * 色分けのオン・オフはすぐ反映する（Ver.1.32。それまでは選択中の路線を常に勾配の色にしていた）
   */
  function drawSelected(ctx, v, sel, graded) {
    const p = sel.result.profile, n = p.x.length, col = colorOf(sel);
    ctx.beginPath();
    for (let i = 0; i < n; i++) { const [sx, sy] = v.toScreen(p.x[i], p.y[i]); i ? ctx.lineTo(sx, sy) : ctx.moveTo(sx, sy); }
    ctx.strokeStyle = col;
    ctx.globalAlpha = 0.22; ctx.lineWidth = 20; ctx.stroke(); ctx.globalAlpha = 1;
    ctx.lineWidth = 11; ctx.stroke();
    ctx.strokeStyle = 'rgba(255,255,255,.95)'; ctx.lineWidth = 8; ctx.stroke();
    if (graded) drawGraded(ctx, v, sel, 4.5);
    else { ctx.strokeStyle = col; ctx.lineWidth = 4.5; ctx.stroke(); }
    const h = S.hoverIdx;
    if (h >= 0 && h < n) {
      const [sx, sy] = v.toScreen(p.x[h], p.y[h]);
      ctx.beginPath(); ctx.arc(sx, sy, 8, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,255,255,.9)'; ctx.fill();
      ctx.lineWidth = 3; ctx.strokeStyle = '#1f2a24'; ctx.stroke();
    }
  }
  function drawPartial(ctx, v, pts, color) {
    if (pts.length < 2) return;
    pathOf(ctx, v, pts);
    ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.lineWidth = 6; ctx.stroke();
    ctx.setLineDash([8, 6]); ctx.strokeStyle = color; ctx.lineWidth = 3; ctx.stroke(); ctx.setLineDash([]);
  }

  function markerList() {
    const list = [];
    const sel = selRoute();
    for (const r of S.routes) {
      if (!shown(r)) continue;
      const small = r !== sel, P = r.pts;
      if (P.start) list.push({ route: r, kind: 'start', idx: 0, p: P.start, color: '#1f9d55', label: r.parent != null ? '分' : '起', small });
      if (!small) P.vias.forEach((p, i) => list.push({ route: r, kind: 'via', idx: i, p, color: '#2b6cd6', label: String(i + 1) }));
      if (P.goal) list.push({ route: r, kind: 'goal', idx: 0, p: P.goal, color: '#d9480f', label: '終', small });
    }
    // 選択中の路線を最前面に
    return list.filter((m) => m.small).concat(list.filter((m) => !m.small));
  }
  function drawMarkers(ctx, v) {
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const m of markerList()) {
      const [sx, sy] = v.toScreen(m.p[0], m.p[1]);
      ctx.beginPath(); ctx.arc(sx, sy, m.small ? 7.5 : 11, 0, Math.PI * 2);
      ctx.fillStyle = m.color; ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = 4; ctx.fill();
      ctx.shadowBlur = 0; ctx.lineWidth = m.small ? 2 : 2.5; ctx.strokeStyle = m.small ? colorOf(m.route) : '#fff'; ctx.stroke();
      ctx.font = `bold ${m.small ? 9 : 11}px ${FONT}`;
      ctx.fillStyle = '#fff'; ctx.fillText(m.label, sx, sy + 0.5);
    }
  }

  /** スナップ候補・描画中の多角形 */
  function drawOverlay(ctx, v) {
    const d = S.draft;
    if (d) {
      const st = CAT[d.cat];
      const pts = S.cursor && !S.closing ? d.pts.concat([S.cursor]) : d.pts;   // 始点に重なったら閉じた形を見せる
      pathOf(ctx, v, pts, pts.length > 2);
      if (pts.length > 2) { ctx.fillStyle = st.fill; ctx.fill(); }
      ctx.strokeStyle = st.stroke; ctx.lineWidth = 2; ctx.setLineDash([6, 4]); ctx.stroke(); ctx.setLineDash([]);
      d.pts.forEach(([x, y], i) => {
        const [sx, sy] = v.toScreen(x, y);
        ctx.beginPath(); ctx.arc(sx, sy, i === 0 ? 6 : 4, 0, Math.PI * 2);
        ctx.fillStyle = i === 0 ? '#fff' : st.stroke; ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = st.stroke; ctx.stroke();
      });
      if (S.closing) {   // 始点を大きく光らせ、閉じられることを示す
        const [sx, sy] = v.toScreen(d.pts[0][0], d.pts[0][1]);
        ctx.beginPath(); ctx.arc(sx, sy, 11, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255,255,255,.55)'; ctx.fill();
        ctx.lineWidth = 3; ctx.strokeStyle = st.stroke; ctx.stroke();
        ctx.beginPath(); ctx.arc(sx, sy, 5, 0, Math.PI * 2); ctx.fillStyle = st.stroke; ctx.fill();
        drawTag(ctx, sx + 16, sy, 'クリックで閉じる');
      }
    }
    const sn = S.snap;
    if (sn) {
      const [sx, sy] = v.toScreen(sn.p[0], sn.p[1]);
      ctx.beginPath(); ctx.arc(sx, sy, 9, 0, Math.PI * 2);
      ctx.lineWidth = 4; ctx.strokeStyle = 'rgba(0,0,0,.35)'; ctx.stroke();
      ctx.lineWidth = 2.5; ctx.strokeStyle = '#fff'; ctx.stroke();
      drawTag(ctx, sx + 14, sy, sn.label);
    }
    // 地図上でマウスを重ねた路線：クリックで選択できることを示す
    const hr = S.hover && S.hover.map && S.cursor && routeById(S.hover.id);
    if (hr) {
      const [sx, sy] = v.toScreen(S.cursor[0], S.cursor[1]);
      drawTag(ctx, sx + 16, sy + 18, `クリックで選択：${hr.name}`);
    }
  }
  /** 地図上の吹き出しラベル（center: 中央揃え、既定は左端を x に置く） */
  function drawTag(ctx, x, y, text, bg = 'rgba(31, 42, 36, .88)', center = false) {
    ctx.font = `bold 12px ${FONT}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    const tw = ctx.measureText(text).width, x0 = center ? x - (tw + 14) / 2 : x;
    ctx.fillStyle = bg;
    ctx.beginPath(); roundRect(ctx, x0, y - 11, tw + 14, 22, 6); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.fillText(text, x0 + 7, y);
  }

  /* ------------------------------------------------------------------ *
   * 地図操作
   * ------------------------------------------------------------------ */
  /** 地図上の位置にある点（画面で半径 10px、選択中の路線の点は 13px 以内。前面のものから。mpp は findSnap と同じ） */
  function markerAt(x, y, mpp) {
    const list = markerList();
    for (let i = list.length - 1; i >= 0; i--) if (Math.hypot(list[i].p[0] - x, list[i].p[1] - y) <= (list[i].small ? 10 : 13) * mpp) return list[i];
    return null;
  }
  view.hitTest = (sx, sy) => (drawCatOf(S.mode) ? null : markerAt(...view.toWorld(sx, sy), 1 / view.scale));
  /*
   * 点のドラッグ・クリックは 2D の地図と 3D 画面で共通（Ver.1.32）。x, y は平面直角座標、mpp は画面 1px に当たる長さ m（吸い付き・選択の幅）。
   * dragPoint は点を置いた位置（吸い付いた所）と吹き出しの文字を返す（3D のピンを動かすため）
   */
  let dragging = false;
  function dragPoint(m, x, y, phase, mpp) {
    if (!dragging) { remember('点の移動'); dragging = true; }
    if (phase === 'end') dragging = false;
    if (S.sel !== m.route.id) selectRoute(m.route.id, { keepMode: true });
    let p = [x, y], snap = null;
    if (m.kind === 'start' || m.kind === 'goal') {
      snap = findSnap(x, y, descendants(m.route), mpp);
      if (snap) p = snap.p;
    }
    S.snap = phase === 'end' ? null : snap;
    setPoint(m.route, m.kind, m.idx, p);
    if (m.kind === 'start' && phase === 'end') m.route.parent = snap && snap.kind === 'route' ? snap.routeId : null;
    view.requestRender();
    if (phase === 'end') pointsChanged(m.route);
    return { p, tag: S.snap && S.snap.label };
  }
  view.onDragHandle = (m, x, y, phase) => dragPoint(m, x, y, phase, 1 / view.scale);
  view.onClick = (x, y) => mapClick(x, y, 1 / view.scale);
  const OUT_SITE = '事業エリアの外には置けません。外の道につなぐときは、「1 地形・エリア」で事業エリアをその道まで広げてください。';
  function mapClick(x, y, mpp) {
    if (!S.meta || S.busy) return;
    if (drawCatOf(S.mode)) { addPolyVertex(x, y); return; }
    if (!S.mode) {   // 点・線の上なら、その路線を選ぶ。何もない所なら選択を解除（Ver.1.33。GIS ソフトと同じ）
      const m = markerAt(x, y, mpp), r = m ? m.route : routeAt(x, y, mpp);
      if (r) { if (r.id !== S.sel) selectRoute(r.id); } else if (S.sel) deselect();
      return;
    }
    if (!insideDem(x, y)) { toast('データの範囲外です。DEMデータのある場所をクリックしてください。', true); return; }
    let r = selRoute();
    if (!r && S.mode !== 'start') return;
    const snap = S.mode === 'via' ? null : findSnap(x, y, r && descendants(r), mpp), p = snap ? snap.p : [x, y];
    if (S.mode === 'via' ? !sites().some((a) => pointInArea(a, x, y)) : !nearSite(...p)) { toast(OUT_SITE, true); return; }
    remember(S.mode === 'start' ? '起点の配置' : S.mode === 'goal' ? '終点の配置' : '経由点の配置');
    if (!r) {
      r = newRoute(S.kind === 'auto' ? 'branch' : S.kind);   // 新しい路線は起点を置いた時点で作る
      S.routes.push(r);
      S.sel = r.id;
      showKind(r.kind);
    }
    if (S.mode === 'start') {
      r.pts.start = p;
      r.parent = snap && snap.kind === 'route' ? snap.routeId : null;
      setMode(r.pts.goal ? null : 'goal');
    } else if (S.mode === 'goal') {
      r.guide = null;
      r.pts.goal = p;
      setMode(null);
    } else if (S.mode === 'via') { r.guide = null; r.pts.vias.push(p); }
    S.snap = null;
    pointsChanged(r);
  }
  view.onContext = (x, y, sx, sy) => {
    if (S.busy) return;
    if (S.draft) { undoPolyVertex(); return; }
    const m = view.hitTest(sx, sy);
    if (m) { removePoint(m.route, m.kind, m.idx); return; }
    // 上に描いているもの（回避 → 対象、新しい順）から探す。事業エリアは広く、どこを押しても当たるので、一覧の ✕ で消す
    for (const cat of ['avoid', 'target']) {
      if (!$(CAT[cat].layer).checked) continue;
      const list = areasOf(cat);
      for (let i = list.length - 1; i >= 0; i--) {
        if (!pointInArea(list[i], x, y)) continue;
        if (confirm(`${CAT[cat].label}「${list[i].name}」を削除しますか？`)) removeAreas([list[i].id]);
        return;
      }
    }
  };
  view.onViewChange = updateScaleBar;
  /**
   * マウス位置のカーソル形状：選択中の路線の点＝移動（ドラッグできる）、
   * ほかの路線の線・点＝指差し（クリックで選択できる。線を光らせ「クリックで選択」を表示）
   */
  view.cursorAt = (sx, sy) => {
    // 多角形の描画中、始点に重なったら「閉じられる」ことを示す（指差しカーソル＋始点の強調＋「クリックで閉じる」）
    const closing = nearPolyStart(sx, sy);
    if (closing !== S.closing) { S.closing = closing; view.requestRender(); }
    if (closing) return 'close';
    let cur = null, hov = null;
    if (S.meta && !S.busy && !drawCatOf(S.mode)) {
      const m = view.hitTest(sx, sy);
      if (m) {
        const own = m.route.id === S.sel || !!S.mode;
        cur = own ? 'move' : 'pointer';
        if (!own) hov = m.route.id;
      } else if (!S.mode) {
        const r = routeAt(...view.toWorld(sx, sy));
        if (r && r.id !== S.sel) { cur = 'pointer'; hov = r.id; }
      }
    }
    setHover(hov, true);
    return cur;
  };
  /** マウスを重ねた路線（地図・一覧）を強調表示 */
  function setHover(id, map) {
    const cur = S.hover ? S.hover.id : null;
    if (id === cur && (id == null || S.hover.map === map)) return;
    S.hover = id == null ? null : { id, map };
    view.requestRender();
  }

  /** 地図上の位置にいちばん近い路線（画面で 8px 以内。mpp は findSnap と同じ） */
  function routeAt(x, y, mpp = 1 / view.scale) {
    const tol = 8 * mpp;
    let best = null;
    for (const r of S.routes) {
      const line = lineOf(r) || r.partial;
      if (!line || line.length < 2 || !shown(r)) continue;
      const n = nearestOnLine(line, x, y);
      if (n.d <= tol && (!best || n.d < best.d)) best = { r, d: n.d };
    }
    return best && best.r;
  }

  function setPoint(r, kind, idx, p) {
    if (kind !== 'start') r.guide = null;   // 手で経由点・終点を動かしたら、目安ラインへの沿わせは外す
    if (kind === 'start') r.pts.start = p; else if (kind === 'goal') r.pts.goal = p; else r.pts.vias[idx] = p;
  }
  function removePoint(r, kind, idx) {
    remember('点の削除');
    if (kind !== 'start') r.guide = null;
    if (kind === 'start') { r.pts.start = null; r.parent = null; } else if (kind === 'goal') r.pts.goal = null; else r.pts.vias.splice(idx, 1);
    pointsChanged(r);
  }

  // カーソル位置の情報（問い合わせは1件ずつ）＋スナップ候補の表示
  let qBusy = false, qNext = null;
  view.onHover = (x, y) => {
    if (!S.meta) return;
    if (x == null) {
      $('statusInfo').textContent = '—';
      S.cursor = null; S.snap = null; setHover(null); view.requestRender();
      return;
    }
    S.cursor = [x, y];
    const r = selRoute();
    const ns = (S.mode === 'start' || S.mode === 'goal') && !S.busy ? findSnap(x, y, r ? descendants(r) : null) : null;
    if (ns || S.snap || drawCatOf(S.mode) || (S.hover && S.hover.map)) { S.snap = ns; view.requestRender(); }
    qNext = [x, y];
    if (!qBusy) pumpQuery();
  };
  async function pumpQuery() {
    if (!qNext) return;
    const [x, y] = qNext; qNext = null; qBusy = true;
    let r = null;
    try { r = await call('query', { x, y }); } catch (e) { /* 無視 */ }
    qBusy = false;
    if (S.meta) showStatus(x, y, r);
    if (qNext) pumpQuery();
  }
  function showStatus(x, y, q) {
    const parts = [`X ${fmt(x, 1)}  Y ${fmt(y, 1)}`];
    if (S.epsg) {
      const [lon, lat] = CRS.toLonLat(S.epsg, x, y);
      parts.push(`緯度 ${lat.toFixed(6)}  経度 ${lon.toFixed(6)}`);
    }
    if (q) {
      parts.push(`標高 ${fmt(q.z, 1)} m`, `傾斜 ${slopeText(q.slope, 1)}`);
      if (q.stream >= 0.45) parts.push('沢筋・水みち');
      else if (q.stream >= 0.12) parts.push('集水地形（0次谷）');
    }
    for (const cat of ['avoid', 'target']) if (areasOf(cat).some((a) => pointInArea(a, x, y))) parts.push(`${CAT[cat].label}内`);
    if (hasSite() && !sites().some((a) => pointInArea(a, x, y))) parts.push('事業エリア外');
    $('statusInfo').textContent = parts.join('　｜　');
  }

  function updateScaleBar() {
    const target = 110 / view.scale;
    const p = Math.pow(10, Math.floor(Math.log10(target)));
    const m = [1, 2, 5, 10].map((k) => k * p).filter((v) => v <= target).pop() || p;
    $('scaleBar').querySelector('.scale-line').style.width = `${m * view.scale}px`;
    $('scaleBar').querySelector('span').textContent = m >= 1000 ? `${m / 1000} km` : `${m} m`;
  }
  /** 右の「表示・凡例」パネルが地図にかぶる幅（たたんでいれば 0） */
  const layerPanelW = () => ($('layerPanel').classList.contains('collapsed') ? 0 : $('layerPanel').offsetWidth);

  /* ------------------------------------------------------------------ *
   * DEMデータ（読込・削除）
   * ------------------------------------------------------------------ */
  const DEM_BIG_MB = 300;   // これを超えるファイルは読み込む前に確認する
  async function loadFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length || S.busy) return;
    // プロジェクトファイル（「保存」で作った .json）を落としたときは開く
    if (files.length === 1 && /\.json$/i.test(files[0].name) && (await files[0].slice(0, 300).text()).includes(PROJ_FORMAT)) { openProjectFile(files[0]); return; }
    const nTif = files.filter((f) => /\.tiff?$/i.test(f.name)).length;
    if (!nTif) {
      if (S.meta && files.some((f) => /\.(zip|shp|geojson|json)$/i.test(f.name))) { loadNetwork(files); return; }
      toast('GeoTIFF（.tif / .tiff）ファイルを選んでください。', true);
      return;
    }
    // DEM は1ファイル（位置情報のワールドファイル .tfw は一緒に選べる）。タイルはつながない（Ver.1.25）
    if (nTif > 1) { toast('DEMは1ファイルずつ開いてください。タイルに分かれたDEMは、1枚に結合したものを開いてください。', true); return; }
    if (!pendingProject && S.routes.some((r) => r.result) && !confirm('新しいDEMデータを読み込むと、設計した路線は消去されます。よろしいですか？')) return;
    // 大きなファイルは読み込む前に確かめる（ブラウザのメモリに一度に展開するため。開発用PCでは 422MB・1,320ha を約5秒で読めたが、パソコンによる）
    const MB = files.reduce((t, f) => t + f.size, 0) / 1048576;
    if (MB > DEM_BIG_MB && !confirm(`選んだファイルは ${fmt(MB)} MB と大きめです。\n読み込みに時間がかかり、メモリの少ないパソコンでは途中で止まることがあります（約1,600ha＝4km四方を超えるDEMは 1m に間引いて読み込みます）。\n範囲を絞ったDEMがあれば、そちらがおすすめです。このまま読み込みますか？`)) return;
    await runBusy('ファイルを読み込み中…', async (progress) => {
      const payload = [];
      for (const f of files) payload.push({ name: f.name, buffer: await f.arrayBuffer() });
      const v = await call('loadFiles', { files: payload }, progress, payload.map((p) => p.buffer));
      await applyDem(v);
    });
    await afterDemLoaded();
  }
  async function loadSample() {
    if (S.busy) return;
    if (S.routes.some((r) => r.result) && !confirm('サンプルを読み込むと、設計した路線は消去されます。よろしいですか？')) return;
    pendingProject = null;
    await runBusy('サンプル地形を準備中…', async (progress) => {
      const v = await call('loadSample', {}, progress);
      await applyDem(v);
    });
  }
  async function toBitmap(buf, w, h) {
    return createImageBitmap(new ImageData(new Uint8ClampedArray(buf.buffer || buf), w, h));
  }
  async function applyDem(v) {
    close3D();
    const m = v.meta;
    const im = (buf, g) => toBitmap(buf, g.w, g.h).then((bmp) => ({ bmp, x0: g.x0, y0: g.y0, w: g.w, h: g.h, res: g.res }));
    const d = v.display, s = v.stream, rd = v.roads;
    const img = { shade: await im(d.shade, d), slope: await im(d.slope, d), stream: await im(s.img, s), roads: await im(rd.img, rd) };
    S.meta = m;
    S.img = img;
    resetSite();
    S.roads = { mask: rd.mask, w: rd.w, h: rd.h, res: rd.res, x0: rd.x0, y0: rd.y0, count: rd.count, length: rd.length };
    S.draft = null;
    resetRoutes();
    clearHistory();
    // 既設路網・エリアは、座標系が同じで新しいDEMと重なるときだけ引き継ぐ（事業エリアの「DEMデータの範囲」は前のDEMの範囲なので外す）
    const msgs = [];
    let keepEpsg = false;
    S.areas = S.areas.filter((a) => !a.dem);
    if (hasVectors()) {
      const clash = S.epsg && m.epsg && S.epsg !== m.epsg;
      const pts = netLines().concat(S.areas.flatMap((a) => a.rings));
      if (clash || !overlapsDem(pts)) {
        S.networks = []; S.areas = [];
        msgs.push('読み込み済みの既設路網・エリアは新しいDEMと重ならない（または座標系が異なる）ため、解除しました。');
      } else {
        keepEpsg = !m.epsg && !!S.epsg;
        msgs.push('読み込み済みの既設路網・エリアは引き続き使えます。');
      }
    }
    if (!hasSite()) {
      S.siteBuf = SITE_BUF;
      if (m.sample) S.areas.push(Object.assign(demArea(), { id: nextId++ }));   // サンプルは、すぐ試せるように全域を事業エリアにする（ほかの DEM は選んでもらう）
    }
    setCrs(m.epsg || (keepEpsg ? S.epsg : null), !!m.epsg);
    $('emptyState').hidden = true;
    fitDem();
    renderDataPanel();
    setMode(null);
    if (!hasSite()) setTab('data');
    if (S.tab === 'design') setKind('main'); else renderRoutePanel();
    await loadContours();
    toast(`${m.sample === 'real' ? 'サンプルDEM（兵庫県 50cmメッシュDEM の一部）' : m.sample ? 'サンプル地形（架空の山腹）' : 'DEMデータ'}を読み込みました。` + msgs.join('') +
      (siteDem() ? '事業エリアは「DEMデータの範囲」にしてあります。「ルート設計に進む」で起点・終点を置きます。'
        : hasSite() ? '「ルート設計に進む」で起点・終点を置きます。' : '続けて、作業道を検討する範囲を「事業エリア」で選んでください。'));
  }
  /** DEM全体を、右上の「表示・凡例」パネルに隠れないように表示 */
  function fitDem() {
    const m = S.meta;
    if (!m) return;
    const lpw = layerPanelW();
    showCredit();
    // 下端の縮尺・出典（高さ＋余白）には地形がかからないようにする
    view.fit(m.x0, m.y0, m.x1, m.y1, 30, lpw ? lpw + 12 : 0, Math.max(0, Math.max($('mapFoot').offsetHeight, $('mapFootR').offsetHeight) + 12 - 30 + 8));
  }
  async function loadContours() {
    if (!S.meta) return;
    const c = await call('contours', { interval: +radioValue('contourInt') });
    const toPath = (a) => { const p = new Path2D(); for (let i = 0; i < a.length; i += 4) { p.moveTo(a[i], a[i + 1]); p.lineTo(a[i + 2], a[i + 3]); } return p; };
    S.contour = { minor: toPath(c.minor), major: toPath(c.major), x0: c.x0, y0: c.y0 };
    view.requestRender();
  }
  /** DEMデータの削除：解析結果と路線を消去（既設路網・エリアは次のDEMに引き継げるよう残す） */
  function removeDem() {
    if (!S.meta || S.busy) return;
    const extra = hasVectors() ? '\n（既設路網と、多角形・ファイルで指定したエリアは残り、同じ場所のDEMを読み込むと引き続き使えます）' : '';
    if (!confirm(`DEMデータを削除しますか？\n地形の解析結果と、設計したすべての路線・目安ラインも消去されます。${extra}`)) return;
    setMode(null);
    close3D();
    S.meta = null;
    S.img = { shade: null, slope: null, stream: null, roads: null };
    resetSite();
    S.areas = S.areas.filter((a) => !a.dem);
    S.roads = null; S.contour = null; S.draft = null; S.snap = null; S.cursor = null; S.guides = null; S.autoFails = null;
    resetRoutes();
    clearHistory();
    call('clear', {}).catch(() => { /* 無視 */ });
    $('emptyState').hidden = false;
    $('statusInfo').textContent = '—';
    setCrs(S.epsg, false);
    setControlsDisabled(true);
    renderDataPanel();
    renderRoutePanel();
    setTab('data');
    view.requestRender();
    toast('DEMデータを削除しました。');
  }

  /** サンプルDEMの出典（CC BY 4.0 の表示。地図の下端に出す。DEMデータ欄は「出典」の行、使い方にも記載） */
  const SAMPLE_CREDIT = '<span>このサンプルは、以下の著作物を改変して利用しています。</span><span>兵庫県 50cmメッシュ DEM（2021～2022年度）、兵庫県' +
    '（<a href="https://creativecommons.org/licenses/by/4.0/deed.ja" target="_blank" rel="noopener">CC BY 4.0</a>）</span>';
  /** 地図の右下の出典：サンプルを表示している間だけ */
  function showCredit() {
    const c = $('mapCredit'), on = !!(S.meta && S.meta.sample === 'real');
    c.hidden = !on;
    if (on && !c.innerHTML) c.innerHTML = SAMPLE_CREDIT;
  }
  /** 最も細かい格子（0.5m の DEM なら 1m）で解析できる広さの目安 ha */
  const fineHa = () => E.MAX_ANALYSIS_CELLS * S.meta.fineRes * S.meta.fineRes / 10000;
  function renderDemInfo() {
    const m = S.meta;
    showCredit();
    if (!m) {
      $('demInfo').className = 'muted small';
      $('demInfo').innerHTML = 'まだ読み込まれていません。上の「DEMデータを開く」から GeoTIFF（.tif）を選ぶか、地図エリアにファイルをドラッグしてください。';
      return;
    }
    const rows = [
      ['ファイル', escapeHtml(m.name)],
      ['範囲', `${fmt(m.x1 - m.x0)} m × ${fmt(m.y0 - m.y1)} m<span class="nowrap">（有効面積 ${fmt(m.validArea / 10000, 1)} ha）</span>`],   // 折り返すときは、かっこ書きを丸ごと次の行へ
      ['メッシュ', `${fmt(m.res, 2)} m（${fmt(m.w)} × ${fmt(m.h)}）`],
      ['データ型', m.dtype],
      ['標高', `${fmt(m.zmin, 1)} 〜 ${fmt(m.zmax, 1)} m`],
      ['解析格子', `${fmt(m.analysisRes, 2)} m（平滑化して勾配・水系を解析）`],
    ];
    if (m.sample === 'real') rows.push(['出典', '兵庫県 50cmメッシュ DEM（2021～2022年度）、兵庫県（<a href="https://creativecommons.org/licenses/by/4.0/deed.ja" target="_blank" rel="noopener">CC BY 4.0</a>）を改変して利用']);
    let html = '<table class="info-table">' + rows.map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`).join('') + '</table>';
    if (m.sample === 'synthetic') html += '<div class="info-warn">サンプルDEMを取得できなかったため（オフラインなど）、架空の地形で表示しています。</div>';
    if (needsFocus()) html += `<div class="info-note">広いDEMのため、全体は ${fmt(m.analysisRes, 1)} m 格子で解析しています。事業エリアを約 ${fmt(fineHa())} ha までに絞ると、その中は ${fmt(m.fineRes, 1)} m 格子になります。</div>`;
    if (m.decimated > 1) html += `<div class="info-warn">データが大きいため、${m.decimated} セルごとに間引いて読み込みました（${fmt(m.res, 2)} m メッシュ相当）。範囲を絞ると元の精度で解析できます。</div>`;
    if (!S.epsg) html += '<div class="info-warn">座標系を自動認識できませんでした。画面上部の「座標系」で、データの平面直角座標系（系番号）を選んでください。ルート探索は座標系を選ばなくても使えます。</div>';
    $('demInfo').className = 'small';
    $('demInfo').innerHTML = html;
  }

  /* ------------------------------------------------------------------ *
   * 座標系
   * ------------------------------------------------------------------ */
  function buildCrsSelect() {
    const sel = $('selCrs');
    sel.innerHTML = '<option value="">（未設定）系番号を選んでください</option>';
    for (const datum of ['JGD2011', 'JGD2000']) {
      const g = document.createElement('optgroup');
      g.label = datum === 'JGD2011' ? 'JGD2011（測地成果2011）' : 'JGD2000（測地成果2000）';
      for (const c of CRS.LIST.filter((x) => x.datum === datum)) {
        const o = document.createElement('option');
        o.value = c.epsg; o.textContent = c.label;
        g.appendChild(o);
      }
      sel.appendChild(g);
    }
  }
  function setCrs(epsg, auto) {
    S.epsg = epsg ? +epsg : null;
    tiles.epsg = S.epsg;
    const sel = $('selCrs');
    sel.value = S.epsg || '';
    // 狭い画面では座標系の欄だけが縮んで名前の末尾が隠れるので、マウスを重ねると全文が出るようにする（Ver.1.42）
    sel.title = S.epsg ? sel.selectedOptions[0].textContent : 'データの座標系（平面直角座標系）。自動で分からないときは、ここで系番号を選んでください';
    const badge = $('crsBadge');
    sel.classList.toggle('need', !S.epsg && !!S.meta);
    if (!S.meta) badge.hidden = true;
    else if (!S.epsg) { badge.hidden = false; badge.className = 'badge'; badge.textContent = '要選択'; }
    else { badge.hidden = false; badge.className = 'badge ok'; badge.textContent = auto ? '自動認識' : '手動設定'; }
    renderDemInfo();
    view.requestRender();
  }

  /* ------------------------------------------------------------------ *
   * 既設路網・エリアのファイル読込
   * ------------------------------------------------------------------ */
  /** DEMに座標系がなく、ファイル側にある場合はそれを採用する（読込が成功してから呼ぶ） */
  function adoptCrs(res) {
    if (S.epsg || !res.suggestedEpsg) return;
    setCrs(res.suggestedEpsg, true);
    const c = CRS.BY_EPSG[res.suggestedEpsg];
    res.notes.push(`座標系をファイルの情報から「${c ? c.label : 'EPSG:' + res.suggestedEpsg}」に設定しました。`);
  }
  const NO_OVERLAP = '地形（DEM）の範囲と重なっていません。座標系（系番号）が正しいか確認してください。';
  async function loadNetwork(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length || !S.meta || S.busy) return;
    try {
      const res = await VectorIO.readVectorFiles(files, S.epsg);
      const lines = [];
      let polys = 0;
      for (const f of res.features) {
        if (f.kind !== 'line') { polys++; continue; }
        const name = VectorIO.featureName(f.props);
        for (const pts of f.parts) lines.push({ pts, name });
      }
      if (!lines.length) throw new Error(polys ? '線データが見つかりませんでした（面データは「事業エリア」「対象エリア」「回避エリア」で読み込めます）。' : '線データが見つかりませんでした。');
      if (!overlapsDem(lines.map((l) => l.pts))) throw new Error('読み込んだ路網が' + NO_OVERLAP);
      adoptCrs(res);
      const len = lines.reduce((t, l) => t + polyLen(l.pts), 0);
      remember('既設路網の読込');
      S.networks.push({ id: nextId++, lines, length: len, name: files.length === 1 ? files[0].name : `${files[0].name} ほか` });
      $('lyNetwork').checked = true;
      renderDataPanel();
      view.requestRender();
      toast(`既設路網を読み込みました（${fmt(lines.length)} 本・約 ${fmt(len)} m）。起点を線の近くに置くと線の上に吸い付きます。` + (res.notes.length ? ' ' + res.notes.join(' ') : ''));
    } catch (e) {
      console.error(e);
      toast(e.message || String(e), true);
    }
  }
  async function loadAreaFile(cat, fileList) {
    const files = Array.from(fileList || []);
    if (!files.length || !S.meta || S.busy) return;
    try {
      const res = await VectorIO.readVectorFiles(files, S.epsg);
      const added = [];
      for (const f of res.features) {
        if (f.kind !== 'polygon') continue;
        const name = VectorIO.featureName(f.props) || areaName(cat, added.length);
        added.push({ id: nextId++, cat, rings: f.parts, name });
      }
      if (!added.length) throw new Error('面（ポリゴン）データが見つかりませんでした。');
      if (!overlapsDem(added.flatMap((a) => a.rings))) throw new Error(`読み込んだ${CAT[cat].label}が${NO_OVERLAP}`);
      adoptCrs(res);
      remember(`${CAT[cat].label}の読込`);
      addAreas(cat, added, [`${CAT[cat].label}を ${added.length} 件読み込みました。`].concat(res.notes).join(' '));
    } catch (e) {
      console.error(e);
      toast(e.message || String(e), true);
    }
  }
  function removeNetwork(id) {
    remember('既設路網の削除');
    S.networks = id == null ? [] : S.networks.filter((n) => n.id !== id);
    renderDataPanel();
    view.requestRender();
  }

  /* ------------------------------------------------------------------ *
   * エリア（描画・一覧・削除）
   * ------------------------------------------------------------------ */
  function areaName(cat, offset = 0) {
    const re = new RegExp(`^${CAT[cat].short}(\\d+)$`);
    const n = areasOf(cat).reduce((mx, a) => { const m = a.name.match(re); return m ? Math.max(mx, +m[1]) : mx; }, 0);
    return `${CAT[cat].short}${n + 1 + offset}`;
  }
  /** 描画中の多角形の始点に画面で CLOSE_PX 以内か（そこをクリックすると図形を閉じる） */
  const CLOSE_PX = 10;
  function nearPolyStart(sx, sy) {
    const d = S.draft;
    if (!d || d.pts.length < 3) return false;
    const [fx, fy] = view.toScreen(d.pts[0][0], d.pts[0][1]);
    return Math.hypot(fx - sx, fy - sy) <= CLOSE_PX;
  }
  function addPolyVertex(x, y) {
    if (nearPolyStart(...view.toScreen(x, y))) { finishPolygon(); return; }
    if (!S.draft) S.draft = { cat: drawCatOf(S.mode), pts: [] };
    S.draft.pts.push([x, y]);
    updateDrawBar();
    view.requestRender();
  }
  function undoPolyVertex() {
    if (!S.draft) return;
    S.draft.pts.pop();
    if (!S.draft.pts.length) S.draft = null;
    updateDrawBar();
    view.requestRender();
  }
  function finishPolygon() {
    const d = S.draft;
    if (!d) return;
    if (d.pts.length < 3) { toast('多角形は3点以上で囲んでください。', true); return; }
    const a = { id: nextId++, cat: d.cat, rings: [d.pts], name: areaName(d.cat) };
    if (!overlapsArea(a, demArea())) { toast('囲んだ範囲が、地形（DEM）と重なっていません。', true); return; }
    S.draft = null;
    remember(`${CAT[d.cat].label}の追加`);
    addAreas(d.cat, [a]);
    updateDrawBar();
  }
  /** 2つのエリアが重なるか（面積のある重なり） */
  const overlapsArea = (a, b) => areaWithin([a], [[b]]) > 0;
  /** 事業エリアを「DEMデータの範囲」にする（多角形で指定した事業エリアがあれば入れ替える） */
  function useDemAsSite() {
    if (!S.meta || S.busy || siteDem()) return;
    const n = sites().length;
    remember('事業エリアの指定');
    setMode(null);
    S.areas = S.areas.filter((a) => a.cat !== 'site');
    addAreas('site', [Object.assign(demArea(), { id: nextId++ })], '事業エリアを「DEMデータの範囲」にしました。' + (n ? `指定していた ${n} 件は外しました（「元に戻す」で戻せます）。` : ''));
  }
  /** エリアを加える。事業エリアの「DEMデータの範囲」は、多角形を加えると入れ替わる */
  function addAreas(cat, added, msg = '') {
    S.areas = S.areas.filter((a) => !(cat === 'site' && a.dem)).concat(added);
    $(CAT[cat].layer).checked = true;
    if (cat === 'site') { siteChanged(msg); return; }
    renderDataPanel();
    renderRoutePanel();
    view.requestRender();
    reroute(cat === 'avoid' ? S.routes.filter((r) => added.some((a) => lineHitsArea(lineOf(r), a))) : [], '回避エリアに重なる', msg);
  }
  /** 条件に合わなくなった路線 hits（what：その理由）の引き直し。「自動で探索」がオンならすぐ、オフなら確かめてから */
  function reroute(hits, what, msg = '') {
    if (!hits.length) { if (msg) toast(msg); return; }
    const names = hits.slice(0, 5).map((r) => r.name).join('・') + (hits.length > 5 ? ` ほか ${fmt(hits.length - 5)} 本` : '');
    if ($('chkAuto').checked) toast(`${msg}${what}路線（${names}）を引き直します。`);
    else if (!confirm(`${what}路線があります（${names}）。\n引き直しますか？`)) {
      toast(`${msg}${what}路線（${names}）は、そのままです。路線を選んで「ルートを探索」で引き直せます。`, true);
      return;
    }
    requestRoutes(hits.map((r) => r.id));
  }
  /**
   * 事業エリア（範囲・境界から離す距離）が変わった後：表示を更新し、通れる範囲から外れた路線と、作成できなかった路線を引き直す。
   * 事業エリアがなくなったら「1 地形・エリア」に戻る（路線は残る）
   */
  async function siteChanged(msg = '') {
    const G = S.guides;
    renderDataPanel();
    renderRoutePanel();
    view.requestRender();
    if (!hasSite()) {
      setTab('data');
      toast(`${msg}作業道を検討する範囲を「事業エリア」で選んでください。${S.routes.length ? '路線は残っています。' : ''}`);
      return;
    }
    if (G && !S.guides) msg += '範囲が変わったため、目安ラインは消えました（引き直してください）。';
    const done = S.routes.filter((r) => r.result), key = rangeKey();
    let off = [];
    if (done.length) {
      try { off = await call('offSite', { lines: done.flatMap((r) => routeLines(r).map((pts) => ({ pts, keep: routePoints(r) }))) }); } catch (e) { console.error(e); }
      if (key !== rangeKey()) return;   // 調べている間に、また変わった
    }
    let k = 0;
    const hits = done.filter((r) => routeLines(r).map(() => off[k++]).some(Boolean) && routeById(r.id) === r);
    if (!hits.length && $('chkAuto').checked) hits.push(...S.routes.filter((r) => !r.result && r.fail && r.pts.start && r.pts.goal));
    reroute(hits, S.routes.some((r) => r.result && hits.includes(r)) ? '事業エリアの範囲から外れる' : '作成できなかった', msg);
  }
  /** エリアの削除：回避エリアなら、その近くを通る路線と作成できなかった路線を引き直す。事業エリアなら siteChanged */
  function removeAreas(ids) {
    const removed = S.areas.filter((a) => ids.includes(a.id));
    if (!removed.length) return;
    remember('エリアの削除');
    S.areas = S.areas.filter((a) => !ids.includes(a.id));
    if (removed.some((a) => a.cat === 'site')) { siteChanged(); return; }
    renderDataPanel();
    renderRoutePanel();
    view.requestRender();
    const avoid = removed.filter((a) => a.cat === 'avoid');
    if (!avoid.length || !$('chkAuto').checked) return;
    const M = 100;
    const near = (r) => (lineOf(r) || []).some(([x, y]) => avoid.some((a) => {
      const [x0, y0, x1, y1] = areaBBox(a);
      return x > x0 - M && x < x1 + M && y > y0 - M && y < y1 + M;
    }));
    const ids2 = S.routes.filter((r) => (!r.result && r.fail) || near(r)).map((r) => r.id);
    if (ids2.length) requestRoutes(ids2);
  }
  function clearAreas(cat) {
    const list = areasOf(cat);
    if (!list.length || S.busy) return;
    if (!confirm(`${CAT[cat].label}をすべて（${list.length} 件）削除しますか？`)) return;
    removeAreas(list.map((a) => a.id));
  }
  /** Worker に渡すエリアの形（id・名前などは渡さない） */
  const areaMsg = (a) => ({ rings: a.rings });

  /* ------------------------------------------------------------------ *
   * 支線網の自動提案（斜面長間隔の目安ライン → 支線（自動））
   * ------------------------------------------------------------------ */
  /** 目安ラインを引いた範囲の印（対象エリア・事業エリア・境界から離す距離。変わったら引き直してもらう） */
  const areaSig = () => [areasOf('target'), sites()].map((l) => l.map((a) => a.id).join(',')).concat(S.siteBuf).join('|');
  /** 支線（自動）にする目安ラインの区切り：沢を渡る所で切り、長いものを等分したもの（engine の pieces。低い順）。
   *  Ver.1.18 までに保存した目安ラインには pieces がないので、ラインをそのまま使う */
  const guidePieces = (G) => G.lines.flatMap((l) => l.pieces || [l.pts]);
  /** 目安ラインの基線にする道：既設路網（読込）と、自分で引いた幹線・支線（支線（自動）は含めない＝作り直しで基線が動かないように） */
  const baseRoutes = () => S.routes.filter((r) => r.result && r.kind !== 'auto');
  /** 既設路網（読込）の線 */
  const netLines = () => S.networks.flatMap((n) => n.lines.map((l) => l.pts));
  const baseRoads = () => netLines().concat(baseRoutes().map(lineOf));
  /** baseRoads と同じ順の、道の印（既設路網は1本の線ごと） */
  const baseRefs = () => S.networks.flatMap((n) => n.lines.map((l, li) => ({ k: 'net', id: n.id, li })))
    .concat(baseRoutes().map((r) => ({ k: r.kind, id: r.id })));
  /** 道の印 → 今の線（消えた道は null） */
  const refLine = (b) => {
    if (b.k === 'net') { const n = S.networks.find((q) => q.id === b.id), l = n && n.lines[b.li]; return l ? l.pts : null; }
    const r = routeById(b.id);
    return r ? lineOf(r) : null;
  };
  /** 地図で強調する基線の道：引いた後は使った道（Ver.1.44 までの保存ファイルは今の基線の道）、引く前は基線にする道 */
  const baseLinesNow = () => (S.guides && S.guides.base ? S.guides.base.map(refLine).filter(Boolean) : baseRoads());
  /** 探索していない（できなかった）幹線・支線＝基線にならない道 */
  const unsearchedRoutes = () => S.routes.filter((r) => r.kind !== 'auto' && !r.result);
  /** 基線の道が変わったかを見分ける署名（変わったら「引き直し」を促す） */
  const roadsSig = () => S.networks.map((n) => n.id).concat(baseRoutes().map((r) => `${r.id}:${Math.round(r.result.stats.length)}`)).join(',');
  /** 今ある道の線すべて：既設路網（読込）と、探索済みの全路線（スイッチバックの踊り場を含む） */
  const allRoadLines = () => netLines().concat(S.routes.filter((r) => r.result).flatMap(routeLines));
  /** Worker に渡す対象（対象エリア。なければ事業エリア全体） */
  const targetsMsg = () => effTargets().map(areaMsg);
  async function computeGuides() {
    if (!S.meta || S.busy || !hasSite()) return;
    const spacing = +$('guideS').value, roads = baseRoads(), refs = baseRefs();
    if (!roads.length) { toast('目安ラインは道から測ります。先に幹線を引くか、既設路網を読み込んでください。', true); return; }
    remember('目安ラインを引く');
    await runBusy('支線の目安ラインを計算中…', async () => {
      const g = await call('guides', { spacing, targets: targetsMsg(), roads, params: readParams() });
      if (!g.ok) { S.guides = null; toast(g.reason === 'outside' ? '対象エリアが、事業エリアの中にありません。' : 'エリアと、基線になる道を確かめてください。', true); return; }
      const base = g.used.map((i) => refs[i]);   // 基線として使った道（対象エリアの斜面長を測り始めた道）
      delete g.used;
      S.guides = Object.assign(g, { base, sig: areaSig(), roadsSig: roadsSig(), stamp: Date.now() });
      setGuideVisible(true);
      if (!g.lines.length) toast(`この間隔では、${effLabel()}の中に目安ラインを引ける場所がありませんでした（道の間が狭い、またはエリアが小さい）。`);
    });
    renderGuidePanel();
    view.requestRender();
  }

  /* ---------- 道から遠い場所と、その理由（Ver.1.19。Ver.1.21 で「つなげず」に内訳） ---------- */
  /**
   * 道から遠い場所＝対象エリアのうち、どの道からも斜面に沿って 間隔×0.75（目安間隔の1.5倍＝間隔の半分の1.5倍）より
   * 遠い所（engine の coverage）。目安ラインどおりに道が入れば、どこも道から 間隔/2 以内になるので、それを超える所を
   * 集材しにくい所として、地形から理由を付けて地図に色分けで示す。支線（自動）がまだなければ「道＋目安ライン」で測る
   * （計画の値）。
   */
  /** 「つなげず」の内訳（支線（自動）の作成で、その目安ラインがどの関門で採用されなかったか） */
  const LINK_WHY = {
    detour: { label: '遠回り', desc: '道は見つかったが、延長が長すぎる・目安ラインから大きく外れる・ラインの半分以上をなぞれない' },
    reach: { label: '勾配で届かず', desc: '縦断勾配の上限・傾斜35°以上の回避・ほかの道を横切らない などの条件の中で、道が見つからない' },
    cross: { label: '交差回避', desc: 'ほかの路線か自分自身と交差する形しか見つからない' },
    stop: { label: '中止', desc: '「中止」で作成を打ち切ったため、まだ試していない目安ライン（「作り直す」で最初から作れます）' },
  };
  const GAP = {
    steep: { label: '急斜面', rgb: [214, 51, 108], desc: '傾斜35°以上が多く、道を通しにくい所' },
    valley: { label: '沢筋', rgb: [25, 113, 194], desc: '沢・谷底に沿う所（渓流沿いは道を避ける所）' },
    link: { label: 'つなげず', rgb: [230, 119, 0], desc: `目安ラインはあるが、支線（自動）をつなげなかった所（札のかっこ内が理由：${Object.values(LINK_WHY).map((w) => w.label).join('・')}）` },
    noguide: { label: 'ラインなし', rgb: [112, 72, 232], desc: '目安ラインが引けなかった所（道の間が狭い・エリアの隅・短い斜面など）' },
  };
  /** 理由の説明（凡例と結果欄の ⓘ）。detail で「つなげず」の内訳の意味も */
  const gapReasons = (detail) => unitText(Object.values(GAP).map((g) => `${g.label}＝${g.desc}`).join('\n') +
    (detail ? `\n（つなげずの内訳）${Object.values(LINK_WHY).map((w) => `${w.label}＝${w.desc}`).join('／')}` : ''));
  const gapLabel = (g) => GAP[g.reason].label + (g.why ? `（${LINK_WHY[g.why].label}）` : '');
  let coverTimer = 0, coverSeq = 0;
  const coverSig = () => (S.guides && S.meta ? [S.guides.stamp, S.networks.map((n) => n.id).join(','),
    S.routes.filter((r) => r.result).map((r) => `${r.id}:${Math.round(r.result.stats.length)}`).join(',')].join('|') : '');
  /** 路線・目安ラインが変わったら、少し待ってから測り直す（続けて変わるときは最後の1回だけ） */
  function scheduleCover() {
    const sig = coverSig();
    if (!sig) { if (S.cover) { S.cover = null; view.requestRender(); } return; }
    if (S.cover && S.cover.sig === sig) return;
    clearTimeout(coverTimer);
    coverTimer = setTimeout(() => (S.busy || pumping ? scheduleCover() : refreshCover()), 600);
  }
  async function refreshCover() {
    clearTimeout(coverTimer);
    const sig = coverSig(), G = S.guides;
    if (!sig) { S.cover = null; return; }
    const autos = routesOf('auto').some((r) => r.result);
    const roads = allRoadLines(), guides = guidePieces(G), nearGuides = G.lines.flatMap((l) => l.near || []), seq = ++coverSeq;
    const fails = autos && S.autoFails && S.autoFails.gid === G.stamp ? S.autoFails.list : [];
    let c;
    try {
      c = await call('coverage', { targets: targetsMsg(), lines: autos ? roads : roads.concat(guides), guides, nearGuides, fails, spacing: G.spacing, params: readParams() });
    } catch (e) { console.error(e); return; }
    if (seq !== coverSeq || sig !== coverSig()) return;   // 測っている間に変わった（新しい方が測り直す）
    let img = null;
    if (c.mask && c.regions.length) {
      const { w, h, res, ox, oy, code } = c.mask, rgba = new Uint8ClampedArray(w * h * 4), keys = Object.keys(GAP);
      for (let q = 0; q < w * h; q++) {
        if (!code[q]) continue;
        const [r, g, b] = GAP[keys[code[q] - 1]].rgb;
        rgba[4 * q] = r; rgba[4 * q + 1] = g; rgba[4 * q + 2] = b; rgba[4 * q + 3] = 90;
      }
      img = { bmp: await toBitmap(rgba, w, h), x0: ox - res / 2, y0: oy + res / 2, w, h, res };
    }
    if (sig !== coverSig()) return;
    S.cover = { sig, far: c.far, thr: c.thr, regions: c.regions, planned: !autos, img };
    renderGuidePanel();
    view.requestRender();
  }
  /** 道から遠い場所の割合と、理由ごとの面積の一文 */
  function coverText() {
    const C = S.cover;
    if (!C) return '';
    const head = `道から遠い場所<span class="muted">（最寄りの道まで ${fmt(C.thr)} m 超）</span>${infoDot(coverNote())}`;
    if (!C.regions.length) return `${head}：<b>なし</b>`;
    const ha = {}, why = {};
    for (const g of C.regions) {
      ha[g.reason] = (ha[g.reason] || 0) + g.ha;
      if (g.why) why[g.why] = (why[g.why] || 0) + g.ha;
    }
    const sub = Object.keys(LINK_WHY).filter((k) => why[k]).map((k) => `${LINK_WHY[k].label} ${fmtArea(why[k] * 10000)}`);
    const parts = Object.keys(GAP).filter((k) => ha[k]).map((k) => `<span class="gap-k" style="--c:rgb(${GAP[k].rgb})">${GAP[k].label} ${fmtArea(ha[k] * 10000)}</span>` +
      (k === 'link' && sub.length ? `<span class="muted">〔${sub.join('・')}〕</span>` : ''));
    return `${head}：対象の <b>${fmt(C.far * 100)}%</b>（${parts.join('・')}）${infoDot(gapReasons(true))}`;
  }
  /** 目安ラインの間隔（引いた後はそのときの間隔、引く前はスライダーの値） */
  const guideSpacing = () => (S.guides ? S.guides.spacing : +$('guideS').value);
  /** 「表示・凡例」の「道から遠い場所（最寄りの道まで N m 超）」の N（結果欄と同じ表記。Ver.1.24） */
  function renderGapLegend() { $('gapThr').textContent = fmt(guideSpacing() * 0.75); $('dotGap').title = coverNote(true); }
  /** 「道から遠い場所」の定義の噛み砕いた説明（結果欄の ⓘ。Ver.1.23・ユーザー依頼：23m の由来が分かるように）。legend：「表示・凡例」の ⓘ（理由の色の意味も） */
  function coverNote(legend) {
    const sp = guideSpacing(), far = fmt(sp * 0.75);
    const head = `目安ラインの間隔（${fmt(sp)} m）どおりに道が入れば、どの場所も上下どちらかの道まで斜面に沿って最大 ${fmt(sp / 2)} m（間隔の半分）以内に収まります。`;
    return legend ? `${head}その1.5倍（${far} m）より遠い、木を引き出しにくい所を、理由ごとの色で塗ります。支線（自動）を作った後は、地図の札で理由を示します。表示／非表示は次に開いたときも覚えています。\n${gapReasons()}`
      : `${head}その1.5倍（${far} m）より遠い、木を引き出しにくい場所の割合です。地図では理由ごとの色で示します。`;
  }
  /**
   * 支線（自動）を作った後の結果欄の一文（Ver.1.23・ユーザーと文案を決めた）。自動の計算は指針の条件を満たす線形だけを
   * 選んだという事実を根拠にし、残った所の仕上げは現場の判断に委ねる（「最大限」「すべて」とは言わない）
   */
  function autoDoneNote(C) {
    return C.regions.length
      ? '✔ 支線（自動）は、作設指針の条件（縦断勾配・地盤傾斜・交差なし）を満たす所に配置しています。札の付いた所は、尾根先や沢の合流点など現場の判断が生きる所です。「支線」タブで自由に仕上げられます。'
      : '✔ 支線（自動）は、作設指針の条件（縦断勾配・地盤傾斜・交差なし）を満たす所に配置し、' + effLabel() + '全体を、目安間隔で道から届く範囲に収めました。';
  }
  /** 道から遠い場所を理由ごとの色で塗る（路線・目安ラインの下） */
  function drawGaps(ctx, v) {
    const C = S.cover;
    if (C && C.img && $('lyGap').checked) drawRaster(ctx, v, C.img, 1, false);
  }
  /**
   * 理由の札（路線・点の記号に隠れないよう最前面に）。地図の端・左上のズームボタン・右のパネルで切れないよう内側へ寄せる。
   * 支線（自動）を作る前（計画の値）は出さない：色塗りと結果欄の数値だけにする（Ver.1.22。目安ラインを引いただけの段階は
   * 「ラインなし」の札ばかりが並んで見づらいため・ユーザー依頼）。札は、作った後に残った所（確定した値）にだけ立てる
   */
  function drawGapLabels(ctx, v) {
    const C = S.cover;
    if (!C || !C.img || C.planned || !$('lyGap').checked) return;
    ctx.globalAlpha = 1;
    ctx.font = `600 11px ${FONT}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const right = v.w - layerPanelW(), left = $('mapWrap').querySelector('.map-tools').offsetWidth + 16, placed = [];
    for (const g of C.regions) {
      const k = GAP[g.reason], t = `道から遠い場所：${gapLabel(g)}`, tw = ctx.measureText(t).width + 12;
      let [sx, sy] = v.toScreen(g.x, g.y);
      if (sx < 0 || sy < 0 || sx > right || sy > v.h) continue;
      sx = clamp(sx, left + tw / 2, right - tw / 2 - 4); sy = clamp(sy, 13, v.h - 13);
      // 先に置いた札と重なるときは、上（端なら下）へ 1段ずつずらす
      const hit = () => placed.some((b) => Math.abs(b.x - sx) < (b.w + tw) / 2 + 4 && Math.abs(b.y - sy) < 20);
      for (let i = 0, dir = sy > v.h / 2 ? -1 : 1; i < 6 && hit(); i++) sy = clamp(sy + dir * 21, 13, v.h - 13);
      placed.push({ x: sx, y: sy, w: tw });
      ctx.fillStyle = 'rgba(255,255,255,.92)';
      ctx.strokeStyle = `rgb(${k.rgb})`; ctx.lineWidth = 1.5;
      ctx.beginPath(); roundRect(ctx, sx - tw / 2, sy - 9, tw, 18, 9); ctx.fill(); ctx.stroke();
      ctx.fillStyle = `rgb(${k.rgb.map((x) => Math.round(x * 0.75))})`;
      ctx.fillText(t, sx, sy + 0.5);
    }
  }
  function clearGuides() {
    if (S.guides) remember('目安ラインの消去');
    S.guides = null;
    renderGuidePanel();
    view.requestRender();
  }
  /** 路線の種類ごとの表示／非表示（凡例のチェック・「② 探索結果」の見出しの👁と連動）。隠すときは、その種類の選択も外す */
  function setKindShown(kind, on) {
    $(KIND_LAYER[kind]).checked = on;
    if (!on && S.hover && routeById(S.hover.id) && routeById(S.hover.id).kind === kind) S.hover = null;
    if (!on && selRoute() && selRoute().kind === kind) deselect();
    renderRoutePanel();
    view.requestRender();
  }
  /** 作った・選んだ路線の種類が隠れていれば表示に戻す（作った路線が見えないままにならないように） */
  function showKind(kind) { if (!kindShown(kind)) setKindShown(kind, true); }
  /**
   * 一括見え消し「路網だけ表示」：背景地図（地理院地図）の上に路線だけを重ねる。DEM の表示（陰影・傾斜・等高線・沢筋）と
   * 補助の表示（既設路網・エリア・目安ライン）は一時的に隠す。背景地図を選んでいなければ淡色地図にする。
   * 押す前のチェックと背景地図の状態を覚えておき、もう一度押すとそのとおりに戻す（データは消さない）。
   * 座標系が分からず背景地図を重ねられないときは、地形が分かるよう陰影起伏図だけ残す。
   */
  const FOCUS_HIDE = ['lyShade', 'lySlope', 'lyContour', 'lyStream', 'lyNetwork', 'lyRoads', ...CATS.map((c) => CAT[c].layer), 'lyGuide', 'lyGap', 'lyDrain'];
  const FOCUS_SHOW = ['lyMain', 'lyBranch', 'lyAuto'];
  function setBase(v) {
    const sel = $('selBase');
    if (sel.value === v) return;
    sel.value = v;
    sel.onchange({ target: sel });
  }
  function toggleFocus() {
    const ids = FOCUS_HIDE.concat(FOCUS_SHOW);
    if (S.focusSaved) {
      for (const id of ids) $(id).checked = S.focusSaved[id];
      setBase(S.focusSaved.base);
      S.focusSaved = null;
    } else {
      S.focusSaved = Object.assign(Object.fromEntries(ids.map((id) => [id, $(id).checked])), { base: $('selBase').value });
      for (const id of FOCUS_HIDE) $(id).checked = false;
      for (const id of FOCUS_SHOW) $(id).checked = true;
      if (S.epsg) { if (!$('selBase').value) setBase('pale'); }
      else { $('lyShade').checked = true; toast('座標系が分からないため背景地図を重ねられません。陰影起伏図の上に路線を表示しています（画面上部の「座標系」を選ぶと背景地図に重ねられます）。', true); }
      if (S.hover) S.hover = null;
    }
    renderFocusBtn();
    renderRoutePanel();   // 種類の👁・目安ラインの「表示中」も連動
    view.requestRender();
  }
  function renderFocusBtn() {
    const b = $('btnFocus'), on = !!S.focusSaved;
    b.disabled = !S.meta;
    b.setAttribute('aria-pressed', String(on));
    b.querySelector('.fi').textContent = on ? '↩' : '◐';
    b.querySelector('.ft').textContent = on ? '元の表示に戻す' : '路網だけ表示';
  }
  /** 目安ラインの表示／非表示（データはそのまま。凡例のチェックと連動） */
  function setGuideVisible(on) {
    $('lyGuide').checked = on;
    renderGuidePanel();
    view.requestRender();
  }
  /* ---------- 支線（自動）の作成 ---------- */
  /** 折れ線を約 step m おきの点にする */
  function densify(pts, step = 2) {
    const out = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      const [ax, ay] = pts[i - 1], [bx, by] = pts[i], k = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
      for (let s = 1; s <= k; s++) out.push([ax + (bx - ax) * s / k, ay + (by - ay) * s / k]);
    }
    return out;
  }
  /** 道の線と、その外枠を tol だけ広げた箱（uncoveredRuns で、ラインの近くの道だけを調べるため。路線が多いときの計算を減らす） */
  const roadBoxes = (lines, tol) => lines.map((l) => { const [x0, y0, x1, y1] = bboxOf([l]); return { l, b: [x0 - tol, y0 - tol, x1 + tol, y1 + tol] }; });
  /** 目安ライン pts のうち、道（near：roadBoxes）から tol m より離れた（＝まだ道で拾えていない）ひと続きの部分 */
  function uncoveredRuns(pts, near, tol, minLen) {
    const runs = [];
    let cur = [];
    const flush = () => { if (cur.length > 1 && polyLen(cur) >= minLen) runs.push(cur); cur = []; };
    for (const p of densify(pts)) {
      const hit = near.some(({ l, b }) => p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3] && (nearestOnLine(l, p[0], p[1]) || { d: Infinity }).d < tol);
      if (hit) flush(); else cur.push(p);
    }
    flush();
    return runs;
  }
  /** 路線 r が目安ライン pts に沿っている割合（ラインの点のうち、路線から tol m 以内のもの） */
  function followRatio(r, pts, tol) {
    const d = densify(pts), L = r.result.line;
    return d.filter((p) => nearestOnLine(L, p[0], p[1]).d < tol).length / d.length;
  }
  /** 路線 r のうち、回廊（分岐点＋目安ライン）から tol m より離れて走る長さ（終点を行き過ぎて折り返す輪などの遠回り） */
  function offCorridor(r, tol) {
    const C = [r.pts.start].concat(r.guide.pts), L = r.result.line;
    let off = 0;
    for (let i = 1; i < L.length; i++) if (nearestOnLine(C, L[i][0], L[i][1]).d > tol) off += Math.hypot(L[i][0] - L[i - 1][0], L[i][1] - L[i - 1][1]);
    return off;
  }
  /**
   * 支線（自動）の作成にかかる時間の目安（秒。Ver.1.42）。1本ごとの探索は、それまでにできた路線をすべて避けて調べるので、
   * 目安ラインの区間の数 n のほぼ2乗に比例する。開発用 PC の実測（一様な山腹・間隔30m。159区間 91秒・284区間 258秒・
   * 441区間 712秒）の 0.0035×n² を、ふつうのパソコンを見込んで 1.5倍にする。
   * 作成中は残り時間を出さない：1区間の時間は分岐しやすさで大きく変わり（初めの低い所は遅い）、作れなかった区間は
   * 半分に分けて試すので区間の数も増えるため、見積もりが外れやすい。経過時間と、この目安を並べて出す
   */
  const autoSeconds = (n) => 0.0035 * 1.5 * n * n;
  /** 時間（秒）の目安の表記：「1 分以内」「約 N 分」「約 N 時間 M 分」 */
  function fmtDuration(sec) {
    const m = Math.ceil(sec / 60);
    return sec < 60 ? '1 分以内' : m < 60 ? `約 ${m} 分` : `約 ${Math.floor(m / 60)} 時間 ${m % 60} 分`;
  }
  /** 経過時間（秒）の表記：「42 秒」「3 分 05 秒」 */
  const fmtElapsed = (sec) => (sec < 60 ? `${Math.floor(sec)} 秒` : `${Math.floor(sec / 60)} 分 ${String(Math.floor(sec % 60)).padStart(2, '0')} 秒`);
  /**
   * 目安ラインを支線（自動）にする（「自動で作成」）。低い所のラインから1本ずつ、次の手順で作る。
   *  1. 今ある道（既設路網・幹線・支線・ここまでに作った支線（自動））から分岐点の候補を選ぶ（Worker の branchPlan）。
   *     先に作った支線（自動）の「実際の線形」から分岐できるので、すぐ近くの支線から短く枝を出せる。
   *  2. 候補の良い順に探索し、交差がなく、遠回りでない（延長が 接続＋ラインの長さ の 1.3倍＋25m 以内、かつ
   *     回廊から 0.4×間隔 より外れて走る長さが max(25m, 延長の15%) 以内）、目安ラインに沿う（ラインの 55% 以上が
   *     路線から 0.4×間隔 以内）ものを採用する。だめなら次の候補を試す。
   *  3. どの候補もだめなら、長いラインは半分に分けてそれぞれ試す（片側だけでも拾う）。
   *  4. 最後に、どの道からも 0.4×間隔 より離れた目安ラインの部分（拾い残し）を、同じ手順で埋める（2回まで）。
   *     ここでは、エリアの隅などにできる短めのライン（max(30m, 間隔) 以上）も対象にする。
   * 起点＝分岐点、終点＝ラインの遠い方の端。経由点は置かず、分岐点→近い端→遠い端の「回廊」に沿わせて探索する。
   * 作る前にかかる時間の目安（autoSeconds）を示し、作成中は進み具合（区間の数）と経過時間を出す。「中止」を押すと、探索中の1本が
   * 終わった所で止め、それまでに作った支線（自動）は残す（Ver.1.42。まだ試していない区切りは「つなげず（中止）」）。
   */
  async function createGuideRoutes() {
    const G = S.guides;
    if (!G || !G.lines.length || S.busy) return;
    const sp = G.spacing, tol = 0.4 * sp, minLine = Math.max(40, sp * 1.5), minPiece = Math.max(30, sp);
    const pieces = guidePieces(G).map((pts) => ({ pts, len: polyLen(pts) }));
    const lines = pieces.filter((l) => l.len >= minLine).map((l) => l.pts);
    // 拾い残しの埋め直しでは、エリアの隅などにできる短めのライン（max(30m, 間隔) 以上）も対象にする
    const fillLines = pieces.filter((l) => l.len >= minPiece).map((l) => l.pts);
    if (!fillLines.length) { toast('支線（自動）にできる長さの目安ラインがありません。'); return; }
    if (!allRoadLines().some((l) => densify(l, 5).some((p) => nearSite(...p)))) { toast('事業エリアの中に、支線（自動）をつなぐ道がありません。事業エリアを道まで広げるか、中に幹線を引いてください。', true); return; }
    // 今ある支線（自動）は消して作り直す（古い支線（自動）に重ねて作ると、路網が二重になるため）
    const old = routesOf('auto'), oldIds = new Set(old.map((r) => r.id));
    const kids = S.routes.filter((r) => r.kind !== 'auto' && oldIds.has(r.parent));
    const msg = [];
    if (old.length) msg.push(`今ある支線（自動）${old.length} 本を消して、今の目安ラインから作り直します。`);
    if (kids.length) msg.push(`支線（自動）から分かれている支線 ${kids.length} 本は残りますが、分岐元の道がなくなるため、必要なら起点を置き直してください。`);
    const est = fmtDuration(autoSeconds(lines.length));
    if (!areasOf('target').length && effArea() > AUTO_WIDE_HA * 10000) msg.push(`事業エリア全体（${fmtArea(effArea())}）から作ります。広いほど長い時間がかかるので、「1 地形・エリア」の「対象エリア」で、伐採・集材する範囲に絞ることをお勧めします。`);
    if (lines.length > 12) msg.push(`目安ライン（沢で区切った ${lines.length} 区間）から作ります。\n目安：${est}（地形やパソコンの性能により前後します。入り組んだ地形では2倍以上かかることがあります）。\n作成中は「中止」でいつでも止められ、それまでに作った支線（自動）は残ります。`);
    if (msg.length && !confirm(msg.join('\n') + '\nよろしいですか？（「元に戻す」で取り消せます）')) return;
    remember(old.length ? '支線（自動）の作り直し' : '支線（自動）の作成');
    if (old.length) removeRoutes([...oldIds]);
    showKind('auto');
    const made = [], fails = [];
    let stopped = false;   // 「中止」が押された（探索中の1本が終わったら止める）
    /**
     * 目安ラインの一部 pts を1本の支線（自動）にする。できたら true。できなければ理由を fails に記録する（「つなげず」の内訳。
     * どれか1案でも道が見つかれば「遠回り」、交差する形しか見つからなければ「交差回避」、それ以外は「勾配で届かず」）
     */
    const tryPiece = async (pts, K) => {
      let why = 'reach';
      const roads = S.networks.flatMap((n) => n.lines.map((l) => ({ pts: l.pts, ref: null })))
        .concat(S.routes.filter((r) => r.result).map((r) => ({ pts: r.result.line, ref: r.id })));
      const used = routesOf('auto').map((r) => r.pts.start).filter(Boolean);
      const [cands] = await call('branchPlan', { lines: [{ pts }], roads, used, k: K, params: readParams() });
      const len = polyLen(pts);
      for (const c of cands) {
        if (stopped) break;
        const r = newRoute('auto', c.ref);
        r.pts.start = c.start;
        r.pts.goal = c.goal;
        // 経由点は置かず、分岐点 → ラインの近い端 → 遠い端（終点）の「回廊」に沿わせる
        const g = Math.hypot(pts[0][0] - c.via[0], pts[0][1] - c.via[1]) < 1 ? pts : pts.slice().reverse();
        r.guide = { pts: g, width: tol };
        r.gid = G.stamp;   // どの目安ラインから作ったか（引き直したら「作り直し」を促す）
        S.routes.push(r);
        await searchRoute(r);
        const Lr = r.result && r.result.stats.length;
        const ok = r.result && Lr <= 1.3 * (c.conn + len) + 25 && followRatio(r, pts, tol) >= 0.55 && offCorridor(r, tol) <= Math.max(25, 0.15 * Lr);
        if (ok) { made.push(r); view.requestRender(); return true; }
        if (r.result) why = 'detour';
        else if (r.fail && r.fail.reason === 'crossing' && why !== 'detour') why = 'cross';
        S.routes = S.routes.filter((x) => x !== r);   // 遠回り・交差・失敗の案は捨てて次の候補へ
      }
      fails.push({ pts, why: stopped ? 'stop' : why });   // 後から試した（短い）区切りの理由が優先される（分岐点の候補がない時も「勾配で届かず」）
      return false;
    };
    let tYield = performance.now();
    /** 長い計算の途中で、地図・ボタンの表示を更新する間を空ける（50ms ごと） */
    const breathe = async () => { if (performance.now() - tYield > 50) { await new Promise((res) => setTimeout(res, 0)); tYield = performance.now(); } };
    await runBusy('支線（自動）を作成中…', async (progress) => {
      const status = (head, i, n, ratio) => progress(`${head}… ${fmt(i + 1)} / ${fmt(n)} 区間（できた支線（自動）${fmt(made.length)} 本）`, ratio);
      // 2行目：経過時間（1秒ごと）と、作る前の目安
      const t0 = performance.now(), clock = () => progress(null, null, `経過 ${fmtElapsed((performance.now() - t0) / 1000)}（作る前の目安：${est}）`);
      clock();
      const timer = setInterval(clock, 1000);
      try {
        // 1〜3. 目安ラインを低い順に。だめなら半分に分けて（2段まで）すぐ続けて試す
        const queue = lines.map((pts) => ({ pts, depth: 0 }));
        for (let i = 0; i < queue.length; i++) {
          if (stopped) { for (const q of queue.slice(i)) fails.push({ pts: q.pts, why: 'stop' }); break; }
          status('支線（自動）を作成中', i, queue.length, i / queue.length * 0.8);
          const q = queue[i];
          if (await tryPiece(q.pts, 4)) continue;
          const d = densify(q.pts), L = polyLen(q.pts);
          if (q.depth < 2 && L >= 2 * minPiece) {
            const m = Math.floor(d.length / 2);
            queue.splice(i + 1, 0, { pts: d.slice(0, m + 1), depth: q.depth + 1 }, { pts: d.slice(m), depth: q.depth + 1 });
          }
        }
        // 4. 拾い残しを埋める：道で拾えていない目安ラインの部分から、近くの道（先に作った支線（自動）を含む）へつなぐ
        for (let pass = 0; pass < 2 && !stopped; pass++) {
          progress('拾い残したラインを探しています…', 0.8 + 0.1 * pass);
          const near = roadBoxes(allRoadLines(), tol), gaps = [];
          for (const pts of fillLines) { gaps.push(...uncoveredRuns(pts, near, tol, minPiece)); await breathe(); }
          let n = 0;
          for (let i = 0; i < gaps.length; i++) {
            if (stopped) { for (const g of gaps.slice(i)) fails.push({ pts: g, why: 'stop' }); break; }
            status(`拾い残したラインをつないでいます（${pass + 1}回目）`, i, gaps.length, 0.8 + 0.1 * pass + 0.1 * i / gaps.length);
            if (await tryPiece(gaps[i], 3)) n++;
          }
          if (!n) break;
        }
      } finally { clearInterval(timer); }
    }, () => { stopped = true; });
    S.autoFails = { gid: G.stamp, list: fails, stopped };
    renderRoutePanel();
    view.requestRender();
    if (!made.length) { toast(stopped ? '作成を中止しました（支線（自動）はまだできていませんでした）。' : '交差や大きな遠回りのない支線（自動）が見つかりませんでした。', true); return; }
    selectRoute(made[0].id);
    await refreshCover();
    if (stopped) { toast(`作成を中止しました。それまでに作った支線（自動）${made.length} 本は残しています（「元に戻す」で作成前に戻せます。「作り直す」で最初から作れます）。`); return; }
    const C = S.cover, n = C ? C.regions.length : 0;
    // 残った所の見方は結果欄（「目安ライン」枠）に常に出すので、お知らせは短く
    toast(`${made.length} 本の支線（自動）を配置しました。` + (n
      ? `道から遠い場所 ${n} か所（対象の ${fmt(C.far * 100)}%）の見方は「目安ライン」枠の結果欄に出ています。`
        + ($('lyGap').checked ? '' : '地図ではいまは非表示です（「表示・凡例」の「道から遠い場所」で表示できます）。')
      : `${effLabel()}全体を、目安間隔で道から届く範囲に収めました。`));
  }
  /** 種類ごとにまとめて削除（「② 探索結果」の見出しの🗑、「支線（自動）」タブの「まとめて削除」） */
  function deleteKind(kind) {
    const list = routesOf(kind);
    if (S.busy || !list.length || !confirm(`${KIND[kind].label}（${list.length} 本）をまとめて削除しますか？\nほかの種類の路線は残ります（「元に戻す」で取り消せます）。`)) return;
    remember(`${KIND[kind].label}をまとめて削除`);
    removeRoutes(list.map((r) => r.id));
  }
  function renderGuidePanel() {
    renderGapLegend();
    if (S.guides && S.guides.sig !== areaSig()) S.guides = null;     // 事業エリア・対象エリアが変わったら作り直し
    if (S.guides && !baseRoads().length) S.guides = null;            // 基線の道（幹線・支線・既設路網）がすべてなくなったら目安ラインも消す
    const G = S.guides, on = $('lyGuide').checked;
    const hasRoads = S.networks.length + baseRoutes().length > 0;
    $('btnGuide').disabled = !S.meta || S.busy || !hasSite() || !hasRoads;
    $('btnGuide').querySelector('.bt').textContent = G ? 'ラインを引き直す' : 'ラインを引く';
    $('btnGuideClear').disabled = !G || S.busy;
    const eye = $('btnGuideEye');
    eye.disabled = !G;
    eye.setAttribute('aria-pressed', String(on));
    eye.querySelector('.eye-ico').textContent = on ? '👁' : '🚫';
    eye.querySelector('.eye-txt').textContent = on ? '表示中' : '非表示';
    const autos = routesOf('auto');
    $('btnGuideRoutes').disabled = !G || !G.lines.length || S.busy;
    $('btnGuideRoutes').querySelector('.bt').textContent = autos.length ? '作り直す' : '自動で作成';
    $('btnGuideRoutesClear').disabled = !autos.length || S.busy;
    let html;
    if (!S.meta) html = '<span class="muted">先に DEMデータを読み込んでください。</span>';
    else if (!hasSite()) html = '<span class="warn-text">先に「1 地形・エリア」で事業エリアを選んでください。</span>';
    else if (!hasRoads) html = '<span class="warn-text">基線になる道がありません。先に幹線を引くか、既設路網を読み込んでください。</span>';
    else if (!G) html = baseText(null);
    else {
      const A = G.areaHa, cur = lengthInTargets(baseRoutes());   // 支線（自動）は目安ラインと入れ替わるものなので足さない（二重計上を防ぐ）
      html = `<b>${fmt(G.lines.length)}</b> 本・計 <b>${fmt(G.total)} m</b>　整備後の路網密度 約 <b>${fmt((cur + G.total) / A)} m/ha</b>`;
      if (G.nearTotal >= 1) html += `<br><span class="near-text">沢に近い区間 計 ${fmt(G.nearTotal)} m</span><span class="muted">（橙の破線）</span>` +
        infoDot('渓流から 12m 以内を沢に沿って走る区間です（指針の「渓流沿いからは離す」に当たる所）。支線（自動）は渓流沿いを通りにくくして探索します。現地で確かめてください。');
      html += `<br>${baseText(G)}`;
      if (G.roadsSig !== roadsSig()) html += '<br><span class="warn-text">基線の道が変わりました。「引き直す」で反映されます。</span>';
      // 中止したときは、作成後の一文（✔ …配置しています）の代わりに、途中で止めたことを示す
      const stopped = autos.length && S.autoFails && S.autoFails.stopped && S.autoFails.gid === G.stamp;
      if (autos.some((r) => r.gid !== G.stamp)) html += '<br><span class="warn-text">今ある支線（自動）は、前の目安ラインから作ったものです。「支線（自動）」タブの「作り直す」で入れ替わります。</span>';
      else if (stopped) html += '<br><span class="warn-text">支線（自動）の作成を途中で中止しました。残りの目安ラインは、まだ支線（自動）にしていません（「作り直す」で最初から作れます）。</span>';
      if (S.cover) {
        html += `<br>${coverText()}${S.cover.planned && S.cover.regions.length ? '<span class="muted">（道＋目安ラインで測った値）</span>' : ''}`;
        if (!S.cover.planned && !stopped) html += `<div class="auto-done">${autoDoneNote(S.cover)}</div>`;
      }
    }
    if (hasSite() && !areasOf('target').length) html += `<br><span class="muted">対象：事業エリア全体（${fmtArea(effArea())}）</span>` +
      infoDot('対象エリアの指定がないため、事業エリア全体を対象にしています。伐採・集材する範囲に絞るときは「1 地形・エリア」で対象エリアを指定します。');
    $('guideInfo').innerHTML = html;
    if (S.baseHover && !$('guideInfo').querySelector('.base-hl:hover')) { S.baseHover = false; view.requestRender(); }   // 書き換えで「基線」の文字が消えた
    scheduleCover();
  }

  /**
   * 目安ライン枠の「基線」の行（Ver.1.45、Ver.1.46 で言葉を平易に）。G＝目安ライン（null＝引く前）。引いた後は、ラインの間隔を測るのに使った道を
   * 種類ごとに数える（引いた道より少ないときだけ、使わなかった本数を ⓘ に添える。基線の道が変わった後は、引いた時の本数と比べられないので添えない）。
   * 「基線」の文字（.base-hl）にマウスを重ねている間は、地図でその道を強調する（bindUi）。探索していない幹線・支線があれば警告する
   */
  function baseText(G) {
    const refs = G && G.base ? G.base : baseRefs(), n = { main: 0, branch: 0, net: 0 };
    for (const b of refs) n[b.k]++;
    const parts = [['幹線', n.main], ['支線', n.branch], ['既設路網', n.net]].filter(([, c]) => c).map(([k, c]) => `${k} ${fmt(c)} 本`);
    const head = G ? '基線' : '基線にする道', unused = G && G.base && G.roadsSig === roadsSig() ? baseRefs().length - refs.length : 0;
    let h = `<span class="base-hl">${head}</span>：${parts.length ? parts.join('・') : 'なし'}` +
      infoDot(`基線＝目安ラインの間隔を測る、もとになる道です。\n「${head}」の文字にマウスを重ねると、地図でその道を強調します。\n支線（自動）は基線にしません。` +
        (unused > 0 ? `\n位置の関係で使わなかった道が ${fmt(unused)} 本あります（漏れではありません）。` : ''));
    const un = unsearchedRoutes().length;
    if (un) h += `<br><span class="warn-text">⚠ 探索していない（できなかった）幹線・支線 ${fmt(un)} 本は、基線になっていません</span>`;
    return h;
  }

  /* ---------- タブ1（地形・エリア）の表示更新 ---------- */
  function setBadge(id, text, on) {
    $(id).textContent = text;
    $(id).classList.toggle('on', !!on);
  }
  function renderDataPanel() {
    renderDemInfo();
    setBadge('badgeDem', S.meta ? '読込済' : '未読込', !!S.meta);
    // 既設路網
    $('networkList').innerHTML = S.networks.map((n) =>
      `<li><i class="sw sw-network"></i><span class="iname" title="${escapeHtml(n.name)}">${escapeHtml(n.name)}</span>` +
      `<span class="imeta">${fmt(n.lines.length)} 本・${fmt(n.length)} m</span><button class="del" title="削除" data-net="${n.id}">✕</button></li>`).join('');
    $('btnClearNetwork').hidden = !S.networks.length;
    const R = S.roads;
    $('roadsInfo').innerHTML = !R ? ''
      : '<i class="sw sw-cand"></i> ' + (R.count ? `DEMから <b>既設路網（推定）</b>を ${fmt(R.count)} 箇所・約 ${fmt(Math.round(R.length / 10) * 10)} m 検出（薄い茶色の帯）。起点の接続先にも使えます。`
        : 'DEMから既設路網（推定）は検出されませんでした。');
    setBadge('badgeNetwork', [S.networks.length ? `読込 ${S.networks.length}` : '', R && R.count ? `推定 ${R.count}` : ''].filter(Boolean).join('・'), S.networks.length > 0);
    // エリア
    const M = areaSums();
    for (const cat of CATS) {
      const list = areasOf(cat), { Cap } = CAT[cat];
      $(`${cat}List`).innerHTML = list.filter((a) => !a.dem).map((a) =>
        `<li><i class="sw-area sw-${cat}"></i><span class="iname" title="${escapeHtml(a.name)}">${escapeHtml(a.name)}</span>` +
        `<span class="imeta">${fmtArea(areaSize(a))}</span><button class="del" title="削除" data-area="${a.id}">✕</button></li>`).join('');
      $(`btnClear${Cap}`).hidden = !list.length || (cat === 'site' && !!siteDem());
      setBadge(`badge${Cap}`, !list.length ? '' : siteDem() && cat === 'site' ? 'DEMデータの範囲' : `${list.length} 件${M[cat] ? `・${fmtArea(M[cat])}` : ''}`, list.length > 0);
    }
    const need = !!S.meta && !hasSite();   // 事業エリアを選ぶまでは、欄を目立たせる
    if (need) { setBadge('badgeSite', '未選択', false); $('accSite').open = true; }
    $('accSite').classList.toggle('need', need);
    $('btnSiteDem').setAttribute('aria-pressed', String(!!siteDem()));
    $('siteBuf').value = S.siteBuf;
    syncGoDesign();
    renderSiteInfo();
    renderTargetInfo();
    ensureSite().catch((e) => console.error(e));
    renderGuidePanel();
    renderFileBtns();
  }

  /* ------------------------------------------------------------------ *
   * タブ・モード
   * ------------------------------------------------------------------ */
  /** 「事業エリア」欄の説明：広さと、解析の細かさ（広いDEMでは事業エリアの広さで決まる）。境界からの離れが大きすぎるときは知らせる */
  function renderSiteInfo() {
    const el = $('siteInfo'), m = S.meta;
    if (!m) { el.innerHTML = ''; return; }
    if (!hasSite()) { el.innerHTML = '<div class="info-warn"><b>まだ選ばれていません。</b>上のどれかで、作業道を検討する範囲を決めてください。</div>'; return; }
    const area = areaSums().site, ha = `<b>${fmtArea(area)}</b>`, res = focus.info ? focus.info.res : m.analysisRes, lim = fineHa();
    let html;
    if (!area) html = '<div class="info-warn">地形（DEM）と重なっていません。範囲を指定し直してください。</div>';
    else if (focus.busy) html = `<div class="info-note">${ha}：地形を細かく解析し直しています…</div>`;
    else if (res <= m.fineRes * 1.05) html = `<div class="info-note ok">${ha}：<b>${fmt(res, 1)} m 格子</b>で解析します。</div>`;
    else html = `<div class="info-warn">${ha}：<b>${fmt(res, 1)} m 格子</b>で解析します。` + (area / 10000 > lim
      ? `約 ${fmt(lim)} ha までに絞ると ${fmt(m.fineRes, 1)} m になります。</div>`
      : `細長い・離れた形で、外枠が広いためです。まとまった形に絞ると ${fmt(m.fineRes, 1)} m になります。</div>`);
    if (area && range.info && range.info.empty) html += `<div class="info-warn">境界から離す距離（${fmt(S.siteBuf)} m）が大きすぎて、道を通せる所がありません。小さくしてください。</div>`;
    el.innerHTML = html;
  }
  /** 「対象エリア」欄の説明 */
  function renderTargetInfo() {
    const T = areasOf('target');
    if (!T.length) {
      $('targetInfo').innerHTML = `指定しない場合は <b>事業エリア全体</b>${hasSite() ? `（${fmtArea(areaSums().site)}）` : ''}が対象です。` +
        infoDot('目安ライン・支線（自動）・路網密度を、事業エリア全体で計算します。伐採・集材する範囲に絞りたいときだけ指定してください。');
      return;
    }
    const all = areaWithin(T, []), A = areaSums().target;
    $('targetInfo').innerHTML = (!hasSite() ? `対象エリアの合計 <b>${fmtArea(all)}</b>`
      : !A ? '<div class="info-warn">対象エリアが、事業エリアの外にあります。事業エリアの中に指定してください。</div>'
        : `対象エリアの合計 <b>${fmtArea(A)}</b>` + (all - A > 0.005 * all ? `（事業エリアの外の ${fmtArea(all - A)} は除く）` : T.length > 1 ? '（重なりを除く）' : '')) +
      infoDot('路網密度は「2 ルート設計」の「② 探索結果」に、斜面長間隔の目安ラインは「① 探索」の下に出ます。');
  }
  /** 「ルート設計に進む」は、事業エリアを選ぶと押せる */
  function syncGoDesign() {
    $('btnGoDesign').disabled = !S.meta || S.busy || !hasSite();
    $('goHint').hidden = !S.meta || hasSite();
  }
  function setTab(tab) {
    if (tab === 'design' && S.meta && !hasSite()) {   // 事業エリアは必須
      toast('先に「事業エリア」（作業道を検討する範囲）を選んでください。', true);
      tab = 'data';
      $('accSite').open = true;
      $('accSite').scrollIntoView({ block: 'nearest' });
    }
    S.tab = tab;
    document.querySelectorAll('.tab').forEach((b) => {
      const on = b.dataset.tab === tab;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on);
    });
    $('tab-data').hidden = tab !== 'data';
    $('tab-design').hidden = tab !== 'design';
    // もう一方のタブの操作モードは解除
    if ((tab === 'design' && drawCatOf(S.mode)) || (tab === 'data' && DESIGN_MODES.includes(S.mode))) setMode(null);
    if (tab === 'design' && !S.mode && !S.sel) setKind(S.kind);
  }

  /**
   * ① 探索の種類（幹線／支線／支線（自動））を切り替える。
   * 選択中の路線が別の種類なら選択を外し、その種類の路線がまだ1本もなければ、すぐ「起点」待ちにする。
   */
  function setKind(kind) {
    S.kind = kind;
    const r = selRoute();
    if (r && r.kind !== kind) { S.sel = null; S.hoverIdx = -1; }
    // 起点待ちにするのは幹線だけ（支線（手動）は必要な場合だけ「＋ 支線を追加」で作る任意の路線）
    if (!selRoute()) setMode(kind === 'main' && S.meta && !routesOf(kind).length ? 'start' : null);
    renderRoutePanel();
  }
  /** 「＋ 新しい幹線／支線」：選択を外して「起点」待ちにする（起点を置いた時点で路線ができる） */
  function beginNewRoute() {
    if (!S.meta || S.busy || S.kind === 'auto') return;
    S.sel = null; S.hoverIdx = -1;
    setMode('start');
    renderRoutePanel();
  }

  const KIND_LEAD = {
    main: '林道・既設道から伸ばす、路網の骨格となる路線です。地図をクリックして <b>起点 → 終点</b> の順に置きます。',
    branch: '<span class="opt-tag">任意</span>自分で引きたい支線がある場合だけ使います。<b>支線（自動）だけで足りるなら、このタブは飛ばして</b> <button type="button" class="link-btn" data-goto="auto">支線（自動）へ進む</button>',
    auto: '目安ラインに沿う支線を、近くの道から分岐させて一括で作ります。下の <b>目安ライン</b> を引いてから「自動で作成」を押します。' +
      infoDot('近くの道（先に作った支線（自動）を含む）から短く分岐させ、交差や大きな遠回りになる案は使いません。目安ラインを引き直したら「作り直す」を押すと、今ある支線（自動）が新しいものに入れ替わります。'),
  };
  /** 点の配置についての案内（選択中の路線の状態とモードで切り替え） */
  function modeHint() {
    const r = selRoute(), k = KIND[r ? r.kind : S.kind].label;
    if (S.mode === 'start') {
      return r && r.kind !== 'main' || (!r && S.kind !== 'main')
        ? `地図をクリックして <b>起点（分岐点）</b>を置いてください。幹線・既設路網の近くでは線の上に吸い付き、そこから分岐します。`
        : '地図をクリックして <b>起点</b>（林道・既設道との接続点）を置いてください。既設路網の近くでは線の上に吸い付きます。';
    }
    if (S.mode === 'goal') return '続けて <b>終点</b>（到達したい場所）をクリックしてください。';
    if (S.mode === 'via') return '通過させたい <b>経由点</b> をクリックしてください（何点でも追加できます）。終わったら Esc キーか「経由点」をもう一度押します。';
    if (r) return '点はドラッグで移動、右クリックで削除できます。打ち直すときは「起点」「終点」を押してから地図をクリックします。';
    if (S.kind === 'branch' && !routesOf('branch').length) return '手で支線を引くときは「＋ 支線を追加」を押し、幹線などの上に <b>起点（分岐点）</b>、続けて <b>終点</b> を置きます。';
    return S.kind === 'auto'
      ? '支線（自動）を直すときは、地図上の路線か「② 探索結果」の一覧から選びます。'
      : `${k}を直すときは、地図上の路線か「② 探索結果」の一覧から選びます。`;
  }
  function setMode(mode) {
    if (!S.meta || (DESIGN_MODES.includes(mode) && !hasSite())) mode = null;
    if (S.draft && S.mode !== mode) S.draft = null; // 描画途中の多角形は破棄
    S.mode = mode;
    S.snap = null;
    if (mode) setHover(null);
    const dm = drawCatOf(mode);
    if (dm && S.focusSaved) toggleFocus();   // エリアを描くときは「路網だけ表示」を解いて、エリアを見えるようにする
    if (dm && V3D.ctl) { close3D(); toast('エリアは 2D の地図で描きます（3D表示を閉じました）。'); }
    else if (mode) exitDrive();   // 点を置くときは鳥瞰に戻る（走行視点では地形をクリックしても点を置かないため）
    document.querySelectorAll('.tool').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    $('map').classList.toggle('placing', !!mode);
    $('modeHint').innerHTML = modeHint();
    updateDrawBar();
    view.requestRender();
  }
  /** エリア描画中に地図下へ出す操作バー */
  function updateDrawBar() {
    const cat = drawCatOf(S.mode), n = S.draft ? S.draft.pts.length : 0;
    $('drawBar').hidden = !cat;
    if (!cat) return;
    $('drawText').innerHTML = `<b>${CAT[cat].label}</b>：` + (n ? `頂点 ${n} 点（最初の点をクリックか Enter で確定）` : '地図をクリックして頂点を置きます');
    $('drawUndo').disabled = !n;
    $('drawDone').disabled = n < 3;
  }

  /* ------------------------------------------------------------------ *
   * 路線（幹線・支線）
   * ------------------------------------------------------------------ */
  const routesOf = (kind) => S.routes.filter((r) => r.kind === kind);
  /** 新しい路線（名前は種類ごとの通し番号：幹線・幹線2…／支線1…／支線（自動）1…。削除後も番号は重ねない） */
  function newRoute(kind, parent = null) {
    const nums = S.routes.filter((r) => r.kind === kind).map((r) => +(r.name.match(/(\d+)$/) || [0, 1])[1]);
    const n = nums.length ? Math.max(...nums) + 1 : 1;
    const name = kind === 'main' ? (n === 1 ? '幹線' : `幹線${n}`) : `${KIND[kind].label}${n}`;
    return { id: nextId++, kind, name, parent, pts: { start: null, vias: [], goal: null }, result: null, partial: null, fail: null, guide: null };
  }
  function resetRoutes() {
    routeQueue.clear();
    S.routes = [];
    S.sel = null;
    S.hover = null;
    S.kind = 'main';
  }
  /**
   * 路線を選ぶ（① 探索の種類もその路線に合わせる）。
   * 起点・終点が欠けた路線を選んだときは、続きの点を待つ（keepMode: ドラッグ中などモードを変えない）
   */
  function selectRoute(id, opt = {}) {
    const r = routeById(id);
    if (!r) return;
    S.sel = id;
    S.kind = r.kind;
    S.hoverIdx = -1;
    showKind(r.kind);
    if (!opt.keepMode && !drawCatOf(S.mode)) setMode(!r.pts.start ? 'start' : !r.pts.goal ? 'goal' : null);
    if (S.tab !== 'design') setTab('design');
    renderRoutePanel();
  }
  /** 選択解除：どの路線も選んでいない状態に戻す */
  function deselect() {
    S.sel = null;
    S.hoverIdx = -1;
    setMode(null);
    renderRoutePanel();
  }
  /** 路線をまとめて削除（子の路線は親なしになる） */
  function removeRoutes(ids) {
    const set = new Set(ids);
    for (const id of set) routeQueue.delete(id);
    for (const c of S.routes) if (set.has(c.parent)) c.parent = null;
    S.routes = S.routes.filter((r) => !set.has(r.id));
    if (set.has(S.sel)) { S.sel = null; setMode(null); }
    if (S.hover && set.has(S.hover.id)) S.hover = null;
    renderRoutePanel();
    view.requestRender();
  }
  function deleteRoute(id) {
    const r = routeById(id);
    if (!r) return;
    if ((r.result || r.pts.start) && !confirm(`「${r.name}」を削除しますか？`)) return;
    remember(`${r.name}の削除`);
    removeRoutes([id]);
  }

  /** 路線1本の状態（延長・SB・警告など） */
  function routeMeta(r) {
    if (r.result) {
      const st = r.result.stats;
      return `${fmt(st.length)} m` + (st.switchbacks ? ` <span class="sb-badge" title="スイッチバック ${st.switchbacks} 箇所">SB${st.switchbacks}</span>` : '') +
        (st.over14 >= MIN_LEN ? ' <span class="ng" title="縦断勾配の特例上限を超える区間があります（要確認。現地で線形・路面の高さの調整を確認してください。通行不可・失敗という意味ではありません）">⚠</span>' : '');
    }
    if (r.fail) return '<span class="ng">作成できず</span>';
    if (routeQueue.has(r.id)) return '<span class="wait">探索待ち…</span>';
    return `<span class="wait">${r.pts.start ? (r.pts.goal ? '未探索' : '終点未設定') : '起点未設定'}</span>`;
  }
  function renderRoutePanel() {
    renderGuidePanel();
    renderFocusBtn();
    const sel = selRoute(), hasDem = !!S.meta;
    // ① 探索：種類のタブ
    document.querySelectorAll('.kind-tab').forEach((b) => {
      const k = b.dataset.kind, on = k === S.kind, n = routesOf(k).length;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on);
      b.disabled = !hasDem;
      b.querySelector('.kt-n').textContent = n ? n : '';
    });
    $('kindLead').innerHTML = KIND_LEAD[S.kind];
    $('autoBox').hidden = S.kind !== 'auto';
    // 点の配置：幹線・支線は常に、支線（自動）は路線を選んでいるときだけ
    $('editBox').hidden = S.kind === 'auto' && !sel;
    $('btnNewRoute').hidden = S.kind === 'auto';
    $('btnNewRoute').textContent = KIND[S.kind].newLabel;
    $('btnNewRoute').disabled = !hasDem || S.busy;
    $('btnNewRoute').classList.toggle('btn-primary', !sel && S.mode === 'start');
    $('editTitle').innerHTML = sel
      ? `<span class="muted">編集中：</span><i class="rsw" style="background:${colorOf(sel)}"></i>${escapeHtml(sel.name)}`
      : S.mode === 'start' ? `<span class="new-tag">新規</span>${KIND[S.kind].label}を作成中`
        : S.kind === 'branch' && !routesOf('branch').length ? '<span class="muted">手動の支線：なし（任意）</span>'
          : '<span class="muted">路線を選んでいません</span>';
    document.querySelectorAll('#pointTools .tool').forEach((b) => {
      b.disabled = !hasDem || (!sel && b.dataset.mode !== 'start') || (S.kind === 'auto' && !sel);
    });
    $('modeHint').innerHTML = modeHint();
    // ② 探索結果：種類ごとのグループ
    const groups = KINDS.map((k) => {
      const list = routesOf(k);
      if (!list.length) return '';
      const len = list.reduce((t, r) => t + (r.result ? r.result.stats.length : 0), 0);
      const items = list.map((r) => `<li class="${r === sel ? 'sel' : ''}" data-route="${r.id}"><i class="rsw" style="background:${colorOf(r)}"></i>` +
        `<span class="iname">${escapeHtml(r.name)}</span><span class="imeta">${routeMeta(r)}</span>` +
        `<button class="del" title="この路線を削除" data-del="${r.id}">✕</button></li>`).join('');
      const on = kindShown(k);
      return `<div class="rgroup${on ? '' : ' off'}" data-kind="${k}"><div class="rg-head"><span class="kt-ico kt-${k}"></span><span class="rg-name">${KIND[k].label}</span>` +
        `<span class="rg-meta">${list.length} 本${len ? `・${fmt(len)} m` : ''}</span>` +
        `<button class="rg-btn" data-eye="${k}" aria-pressed="${on}" title="${KIND[k].label}を地図に表示する／一時的に隠す（データは消えません）">${on ? '👁' : '🚫'}</button>` +
        `<button class="rg-btn del" data-delkind="${k}" title="${KIND[k].label}をまとめて削除">🗑</button></div><ul class="item-list route-list">${items}</ul></div>`;
    }).join('');
    $('routeGroups').innerHTML = groups || '<p class="muted small empty-list">まだ路線はありません。「① 探索」で起点・終点を置くと、ここに一覧が並びます。</p>';
    $('networkTotal').innerHTML = networkSummary();
    $('btnDeselect').disabled = !sel;
    $('btnClear').disabled = !S.routes.length || S.busy;
    $('btnExport').disabled = !S.routes.some((r) => r.result) || S.busy;
    renderPointList();
    showRouteResult();
  }
  function renderPointList() {
    const r = selRoute();
    const items = [];
    // 座標は 1m 単位で見せ（0.5m メッシュの計画には十分。Windows の幅広の数字でも欄に収まるように。Ver.1.42）、0.1m まではマウスを重ねた説明に
    const row = (name, p, kind, idx) => `<li><span class="dot dot-${kind}"></span><span class="pname">${name}</span>` +
      `<span class="pcoord" title="X ${fmt(p[0], 1)} / Y ${fmt(p[1], 1)}">X ${fmt(p[0])} / Y ${fmt(p[1])}</span><button title="削除" data-kind="${kind}" data-idx="${idx}">✕</button></li>`;
    if (r) {
      if (r.pts.start) items.push(row(r.parent != null ? '分岐点' : '起点', r.pts.start, 'start', 0));
      r.pts.vias.forEach((p, i) => items.push(row(`経由点${i + 1}`, p, 'via', i)));
      if (r.pts.goal) items.push(row('終点', r.pts.goal, 'goal', 0));
    }
    $('pointList').innerHTML = items.join('');
    // 「自動で探索」がオンの間は押す必要がないので、押せない見た目にする
    const auto = $('chkAuto').checked;
    $('btnRoute').disabled = auto || !(r && r.pts.start && r.pts.goal) || S.busy;
    $('btnRoute').title = auto ? '「自動で探索」がオンのため、点を置く・動かすと自動で探索されます（押す必要はありません）' : '選択中の路線を、今の探索条件で探索します';
  }

  /** 点を変更した路線の結果を破棄し、必要なら再探索 */
  function pointsChanged(r) {
    r.result = null; r.partial = null; r.fail = null;
    renderRoutePanel();
    view.requestRender();
    if ($('chkAuto').checked && r.pts.start && r.pts.goal) requestRoutes([r.id]);
  }
  /** 探索条件を変えたときの確認の小窓。'rerun'（変更して再探索）／それ以外（キャンセル・Esc） */
  function askParamRerun(n) {
    return new Promise((res) => {
      const d = $('dlgParam');
      $('dlgParamN').textContent = n;
      d.returnValue = '';
      d.addEventListener('close', () => res(d.returnValue), { once: true });
      d.showModal();
    });
  }
  /** 起点・終点のそろった路線（filter で絞り込み。省略時はすべて）を探索し直す */
  function rerunRoutes(filter = () => true) {
    const ids = S.routes.filter((r) => r.pts.start && r.pts.goal && filter(r)).map((r) => r.id);
    if (ids.length) requestRoutes(ids);
    return ids.length;
  }

  /** 探索条件をブラウザに保存（次回の起動で復元） */
  function saveParams() { try { localStorage.setItem(PARAM_KEY, JSON.stringify(readParams())); } catch (e) { /* 保存不可 */ } }
  function readParams() {
    const num = (id, def) => { const v = parseFloat($(id).value); return isFinite(v) ? v : def; };
    const P = {
      width: num('pWidth', 3.0),
      gradeStd: SLOPE_IN.gradeStd.deg,
      gradeMax: SLOPE_IN.gradeMax.deg,
      minRadius: num('pRadius', 6),
      steep35: $('pSteep').value,
      water: $('pWater').value,
      sbMode: radioValue('pSb'),
      sbSlope: SLOPE_IN.sbSlope.deg,
      sbCut: num('pSbCut', 1.5),
      sbLanding: Math.min(20, Math.max(8, num('pSbLanding', 12))),
      crossNet: $('pCrossNet').value,
    };
    if (P.gradeMax < P.gradeStd) P.gradeMax = P.gradeStd;
    return P;
  }
  function writeParams(P) {
    $('pWidth').value = Number(P.width).toFixed(1);
    for (const [key, q] of Object.entries(SLOPE_IN)) setSlopeIn(q, P[key]);
    $('pRadius').value = P.minRadius; $('pSteep').value = P.steep35; $('pWater').value = P.water;
    $('pCrossNet').value = P.crossNet === 'allow' ? 'allow' : 'block';
    const mode = P.sbMode || 'auto';
    document.querySelectorAll('input[name="pSb"]').forEach((el) => (el.checked = el.value === mode));
    if (!radioValue('pSb')) document.querySelector('input[name="pSb"][value="auto"]').checked = true;
    $('pSbCut').value = P.sbCut; $('pSbLanding').value = P.sbLanding;
    syncSbParams();
  }
  const MODE_LABEL = { auto: '標準（自動切替）', off: '緩斜面・カーブ優先', only: '急斜面・切り返し優先' };
  const SB_DESC = {
    auto: '基本は<b>カーブ</b>で線形を引き、下の条件に当てはまる急斜面・高い切土の折り返しだけ<b>スイッチバック</b>にして探索します。迷ったらこれを選んでください。',
    off: 'スイッチバックを使わず、<b>大回りしてでも緩やかな場所</b>でカーブを切る線形を探します。急な斜面を強く避けるため、道は長くなりがちで、ルートが見つからない場合もあります。',
    only: '急斜面での大きなカーブを避け、<b>スイッチバックを積極的に</b>使って<b>切土の少ない</b>線形を探します。切り返しのたびに車両の後進が必要です（踊り場を造れない所だけヘアピンにします）。',
  };
  /** 選んだ折り返し方法の説明を出し、関係のない設定欄を淡色・入力不可にする */
  function syncSbParams() {
    const mode = radioValue('pSb') || 'auto';
    $('sbDesc').innerHTML = SB_DESC[mode];
    document.querySelectorAll('.sb-cond').forEach((el) => el.classList.toggle('off', mode !== 'auto'));
    document.querySelectorAll('.sb-land').forEach((el) => el.classList.toggle('off', mode === 'off'));
    $('pSbSlope').disabled = $('pSbCut').disabled = mode !== 'auto';
    $('pSbLanding').disabled = mode === 'off';
  }

  /* ---------- 探索キュー（一覧の順＝親→子の順に1本ずつ処理） ---------- */
  const routeQueue = new Set();
  let pumping = false;
  function requestRoutes(ids) {
    if (!hasSite()) { toast('先に「1 地形・エリア」で事業エリアを選んでください。', true); return; }
    for (const id of ids) routeQueue.add(id);
    renderRoutePanel();
    pumpRoutes();
  }
  /** 次に探索する路線：幹線 → 支線 → 支線（自動）の順（各種類の中は一覧の順＝親→子）。後から探索する路線が先の路線を避ける */
  const nextQueued = () => KINDS.reduce((f, k) => f || S.routes.find((x) => x.kind === k && routeQueue.has(x.id)), null);
  async function pumpRoutes() {
    if (pumping) return;
    pumping = true;
    try {
      while (routeQueue.size && S.meta) {
        const r = nextQueued();
        if (!r) { routeQueue.clear(); break; }
        routeQueue.delete(r.id);
        if (!(r.pts.start && r.pts.goal)) continue;
        await runRoute(r);
        // 親が変わったら、子の分岐点を新しい線形の上へ移して引き直す
        const line = lineOf(r);
        if (!line || routeById(r.id) !== r) continue;
        for (const c of S.routes) {
          if (c.parent !== r.id || !c.pts.start) continue;
          const n = nearestOnLine(line, c.pts.start[0], c.pts.start[1]);
          if (n.d > 0.05 || !c.result || routeCrossings(r, c).length) {
            c.pts.start = n.p;
            c.result = null; c.partial = null; c.fail = null;
            if (c.pts.goal) routeQueue.add(c.id);
          }
        }
      }
    } finally {
      pumping = false;
      renderRoutePanel();
    }
  }
  /**
   * 路線 r が横切ってはいけない道：ほかの路線（踊り場を含む）と、設定により既設路網（読込）。
   * 自分の子孫（r から分岐する路線。r に合わせて引き直される）と、これから探索し直す路線（探索待ち）は除く。
   */
  function avoidLinesFor(r) {
    const skip = descendants(r);
    const lines = [];
    for (const o of S.routes) {
      if (skip.has(o.id) || routeQueue.has(o.id) || !o.result) continue;
      lines.push(o.result.line);
      for (const b of o.result.switchbacks || []) lines.push([b.at, b.end]);
    }
    if (readParams().crossNet !== 'allow') for (const n of S.networks) for (const l of n.lines) lines.push(l.pts);
    return lines;
  }
  /**
   * 支線（自動）の終点（目安ラインの遠い端）が、ほかの道の上や間近（CLEAR m 以内）にあるときは、
   * 目安ラインに沿って内側へずらす（親の道が目安ラインからそれて端の近くを通ると、そこで横切ってしまうため）
   */
  const CLEAR = 7;
  function slideOffRoads(r, lines) {
    const G = r.guide.pts, n = G.length;
    if (n < 2) return;
    const clear = (p) => lines.every((l) => { const m = nearestOnLine(l, p[0], p[1]); return !m || m.d >= CLEAR; });
    // 終点＝G の末尾側。2m ずつ内側へ（ライン長の 40% まで）
    const dense = densify(G, 2);
    const lim = Math.floor(dense.length * 0.4);
    if (!clear(r.pts.goal)) { for (let j = dense.length - 1; j >= dense.length - 1 - lim; j--) if (clear(dense[j])) { r.pts.goal = dense[j].slice(); break; } }
  }
  /** 路線 r を探索して結果を r に入れる（busy 表示なし。runRoute と「自動で作成」から使う） */
  async function searchRoute(r, progress) {
    const lines = avoidLinesFor(r);
    if (r.guide) slideOffRoads(r, lines);
    const points = [r.pts.start, ...r.pts.vias, r.pts.goal];
    // ほかの道は横切らない・重ならない。例外は起点・終点（道に接続・分岐する点）のまわりだけ。経由点は通過点なので例外にしない
    const avoid = { lines, keep: [r.pts.start, r.pts.goal] };
    const corridor = r.guide && !r.pts.vias.length ? { seg: 0, pts: [r.pts.start].concat(r.guide.pts), width: r.guide.width } : null;
    const res = await call('route', { points, params: readParams(), areas: areasOf('avoid').map(areaMsg), avoid, corridor }, progress);
    if (routeById(r.id) !== r) return; // 探索中に削除された
    if (res.ok) { r.result = res; r.partial = null; r.fail = null; }
    else { r.result = null; r.partial = res.partial && res.partial.length > 1 ? res.partial : null; r.fail = res; }
    // 支線（自動）は提案なので、どうしても交差する形しか見つからなければ採用しない（交差を残さない）
    if (res.ok && r.kind === 'auto' && crossesOthers(r)) { r.result = null; r.fail = { reason: 'crossing' }; }
  }
  async function runRoute(r) {
    await runBusy(`${r.name}のルートを探索中…`, (progress) => searchRoute(r, progress));
    renderRoutePanel();
    view.requestRender();
  }

  const FAIL = {
    outside: '起点・経由点・終点のいずれかが、データの範囲外または欠測の場所にあります。',
    inArea: '起点・経由点・終点のいずれかが、回避エリアの中にあります。点を動かすか、エリアを削除してください。',
    blockedPoint: '指定した点が通行できない場所（傾斜35°以上で「通さない」設定の場所 等）にあります。点を少し動かしてください。',
    outSite: '起点・経由点・終点のいずれかが、事業エリアの外にあります。',
    siteEdge: '経由点が、事業エリアの境界から離す範囲の中にあります。',
    unreachable: '指定した条件を満たすルートが見つかりませんでした。',
    timeout: '探索に時間がかかりすぎたため中断しました。',
    crossing: 'ほかの路線や自分自身と交差しない形が見つからなかったため、この支線（自動）は作りませんでした。',
  };
  /* ---------- 交差の確認（計画路線どうしは分岐点を除いて交差しない約束。探索で守れなかった所を数える） ---------- */
  const JUNCTION_R = 3;    // 分岐点・接続点（起点・終点）からこの距離以内の交わりは、その接続そのものとみなす
  const routePoints = (r) => [r.pts.start, r.pts.goal].filter(Boolean);
  /** 路線の道（本線＋スイッチバックの踊り場）の折れ線 */
  const routeLines = (r) => [r.result.line].concat((r.result.switchbacks || []).map((b) => [b.at, b.end]));
  /** 線分 pq と rs の交点（交わらなければ null） */
  function segCross([px, py], [qx, qy], [rx, ry], [sx, sy]) {
    const d = (qx - px) * (sy - ry) - (qy - py) * (sx - rx);
    if (!d) return null;
    const t = ((rx - px) * (sy - ry) - (ry - py) * (sx - rx)) / d, u = ((rx - px) * (qy - py) - (ry - py) * (qx - px)) / d;
    return t < 0 || t > 1 || u < 0 || u > 1 ? null : [px + t * (qx - px), py + t * (qy - py)];
  }
  /** 折れ線 L の j 番目の線分が掛かる 20m 升目の鍵（交差を調べる相手を升目で絞る） */
  const CROSS_CELL = 20;
  function segCells(L, j) {
    const C = CROSS_CELL, ks = [];
    const x0 = Math.floor(Math.min(L[j][0], L[j + 1][0]) / C), x1 = Math.floor(Math.max(L[j][0], L[j + 1][0]) / C);
    const y0 = Math.floor(Math.min(L[j][1], L[j + 1][1]) / C), y1 = Math.floor(Math.max(L[j][1], L[j + 1][1]) / C);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) ks.push(`${x},${y}`);
    return ks;
  }
  /** 折れ線 L の線分を升目に登録した索引（鍵 → 線分の番号の一覧） */
  function segIndex(L) {
    const cell = new Map();
    for (let j = 0; j + 1 < L.length; j++) for (const k of segCells(L, j)) (cell.get(k) || cell.set(k, []).get(k)).push(j);
    return cell;
  }
  /** 折れ線の一覧の外枠 [x0, y0, x1, y1] */
  function bboxOf(lines) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const l of lines) for (const [x, y] of l) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    return [x0, y0, x1, y1];
  }
  /** 外枠どうしが離れているか */
  const boxesApart = (a, b) => a[0] > b[2] || b[0] > a[2] || a[1] > b[3] || b[1] > a[3];
  /** 折れ線 a と b の交点のうち、keep（接続点）から JUNCTION_R より離れたもの */
  function crossingPoints(a, b, keep) {
    const out = [];
    if (!a || !b || boxesApart(bboxOf([a]), bboxOf([b]))) return out;
    const cell = segIndex(b);
    for (let i = 0; i + 1 < a.length; i++) {
      const seen = new Set();
      for (const k of segCells(a, i)) {
        for (const j of cell.get(k) || []) {
          if (seen.has(j)) continue;
          seen.add(j);
          const x = segCross(a[i], a[i + 1], b[j], b[j + 1]);
          if (x && !keep.some((p) => Math.hypot(p[0] - x[0], p[1] - x[1]) < JUNCTION_R)) out.push(x);
        }
      }
    }
    return out;
  }
  /** 路線 a と b（踊り場を含む）の交点 */
  function routeCrossings(a, b) {
    const keep = routePoints(a).concat(routePoints(b)), out = [];
    for (const la of routeLines(a)) for (const lb of routeLines(b)) out.push(...crossingPoints(la, lb, keep));
    return out;
  }
  /**
   * 1本の路線が自分自身と交わる所（輪を描いて自分の道を横切る形）。
   * 線分を 20m の升目に一度だけ登録し、各線分は同じ升目にある 2つ以上先の線分とだけ調べる（路線の点の数に比例する時間で済む）。
   */
  function selfCrossings(r) {
    const L = r.result.line, out = [], cell = segIndex(L);
    for (let i = 0; i + 1 < L.length; i++) {
      const seen = new Set();
      for (const k of segCells(L, i)) {
        for (const j of cell.get(k)) {
          if (j < i + 2 || seen.has(j)) continue;
          seen.add(j);
          const x = segCross(L[i], L[i + 1], L[j], L[j + 1]);
          if (x) out.push(x);
        }
      }
    }
    return out;
  }
  /** 路線 r がほかの路線（探索待ちを除く）や自分自身と交差するか */
  function crossesOthers(r) {
    const A = crossInfo(r);
    if (A.self) return true;
    return S.routes.some((o) => o !== r && o.result && !routeQueue.has(o.id) && !boxesApart(A.box, crossInfo(o).box) && routeCrossings(r, o).length > 0);
  }
  /**
   * 計画路線どうし（と自分自身）の交差箇所の数。
   * 一覧を描くたびに呼ばれるので、探索結果（result）ごと・組ごとに数えた結果を覚えておき、変わった路線の分だけ数え直す。
   * 遠く離れた路線どうし（外枠が重ならない組）はすぐに飛ばす。
   */
  const crossMemo = new WeakMap();   // result → {self, box, pair: WeakMap(相手の result → 数)}
  function crossInfo(r) {
    let m = crossMemo.get(r.result);
    if (!m) {
      m = { self: selfCrossings(r).length, box: bboxOf(routeLines(r)), pair: new WeakMap() };
      crossMemo.set(r.result, m);
    }
    return m;
  }
  function countCrossings() {
    const ok = S.routes.filter((r) => r.result);
    let n = 0;
    for (let i = 0; i < ok.length; i++) {
      const A = crossInfo(ok[i]);
      n += A.self;
      for (let j = i + 1; j < ok.length; j++) {
        if (boxesApart(A.box, crossInfo(ok[j]).box)) continue;
        let c = A.pair.get(ok[j].result);
        if (c === undefined) {
          // 接続点（起点・終点）は路線の点なので、点を動かすと result も新しくなり、覚えた数は使われない
          c = routeCrossings(ok[i], ok[j]).length;
          A.pair.set(ok[j].result, c);
        }
        n += c;
      }
    }
    return n;
  }
  /** 路線網全体のまとめ（「② 探索結果」の一覧の下） */
  function networkSummary() {
    const ok = S.routes.filter((x) => x.result);
    if (!ok.length || (ok.length < 2 && !hasSite())) return '';
    const spur = ok.reduce((s, x) => s + x.result.stats.sbSpur, 0);
    const total = ok.reduce((s, x) => s + x.result.stats.length, 0) + spur;
    let html = `路線網 計 <b>${fmt(total)} m</b>（${ok.length} 路線${spur ? `・踊り場 ${fmt(spur)} m を含む` : ''}）`;
    if (hasSite()) {
      const A = effArea(), L = lengthInTargets(ok);
      html += `<br>${effLabel()} ${fmtArea(A)} の路網密度 <b>${A > 0 ? fmt(L / (A / 10000)) : '-'} m/ha</b>`;
    }
    if ($('lyDrain').checked) {
      let cross = 0, ford = 0;
      for (const x of ok) { const d = drainsOf(x); cross += d.counts.cross; ford += d.counts.ford; }
      if (cross + ford) html += `<br>排水施設（推奨） 横断溝 ${cross}・洗い越し ${ford} 箇所`;
    }
    const nx = countCrossings();
    if (nx) html += `<br><span class="warn-text">路線どうしの交差 ${nx} 箇所（再探索するか、点を動かしてください）</span>`;
    return html;
  }
  /* ------------------------------------------------------------------ *
   * データ出力（GeoJSON・KML・GPX。フェーズ4）
   * ------------------------------------------------------------------ */
  const DISCLAIMER = '本線形案は図上検討の参考案であり、実際の作設にあたっては現地踏査および土質・水系の確認を行うこと';
  /** 出力する路線（探索済みのもの）。scope: 'all' | 'sel' */
  const exportRoutes = (scope) => (scope === 'sel' ? [selRoute()] : S.routes).filter((r) => r && r.result);
  /** 出力ファイル名の路線の部分（選択中の路線だけなら路線名、すべてなら routes） */
  const fileTag = (scope, routes) => (scope === 'sel' ? routes[0].name.replace(/[\\/:*?"<>|（）() ]/g, '') : 'routes');
  /** 路線の属性（GeoJSON の properties・KML の ExtendedData・GPX の desc 共通） */
  function routeProps(r) {
    const s = r.result.stats, d = drainsOf(r), r1 = (v) => Math.round(v * 10) / 10, p1 = (deg) => r1(toPct(deg));
    return {
      name: r.name, kind: r.kind, kindLabel: KIND[r.kind].label,
      length: r1(s.length), length3D: r1(s.length3D), elevStart: r1(s.elevStart), elevEnd: r1(s.elevEnd),
      // 勾配は ° と ％（…Pct）の両方（画面で選んだ単位によらない。Ver.1.50）
      avgGrade: r1(s.avgGrade), avgGradePct: p1(s.avgGrade), maxGrade: r1(s.maxGrade), maxGradePct: p1(s.maxGrade), overStd: r1(s.over10), overMax: r1(s.over14),
      gradeStd: r1(s.gradeStd), gradeStdPct: p1(s.gradeStd), gradeMax: r1(s.gradeMax), gradeMaxPct: p1(s.gradeMax), steep35: r1(s.steep35), maxCut: r1(s.maxCut), cutOver: r1(s.cutOver),
      maxFill: r1(s.maxFill), fillOver1m: r1(s.fillNote), fillOver2m: r1(s.fillOver),
      hairpins: s.hairpins, sbCount: s.switchbacks, sbSpurLength: r1(s.sbSpur),
      drainCross: d.counts.cross, drainFord: d.counts.ford, drainSoil: drainSoil() === 'soft' ? '侵食されやすい土質' : '標準の土質',
      width: s.width, policy: MODE_LABEL[s.sbMode] || MODE_LABEL.auto, note: DISCLAIMER,
    };
  }
  const PROP_LABEL = {
    kindLabel: '種類', length: '延長 m', length3D: '斜距離 m', elevStart: '起点標高 m', elevEnd: '終点標高 m', avgGrade: '平均縦断勾配 °', avgGradePct: '平均縦断勾配 %',
    maxGrade: '最大縦断勾配 °', maxGradePct: '最大縦断勾配 %', overStd: '標準超の区間 m', overMax: '上限超の区間 m',
    gradeStd: '縦断勾配の標準 °', gradeStdPct: '縦断勾配の標準 %', gradeMax: '縦断勾配の上限 °', gradeMaxPct: '縦断勾配の上限 %', steep35: '傾斜35°（70%）以上の通過 m', maxCut: '想定切土高（最大） m',
    maxFill: '想定盛土高（最大） m', fillOver1m: '盛土高 1m超の区間 m', fillOver2m: '盛土高 2m超の区間 m',
    hairpins: 'ヘアピンカーブ 箇所', sbCount: 'スイッチバック 箇所', sbSpurLength: '踊り場（突っ込み）延長 m', drainCross: '横断溝（推奨） 箇所',
    drainFord: '洗い越し（推奨） 箇所', width: '幅員 m', policy: '探索方針',
  };
  /** 路線の点列：縦断プロファイルを約 2m おきに間引き、地盤高を付ける（[x, y, z]） */
  function routeXYZ(r) {
    const p = r.result.profile, n = p.dist.length, out = [];
    let last = -Infinity;
    for (let i = 0; i < n; i++) {
      if (i === n - 1 || p.dist[i] - last >= 2) { out.push([p.x[i], p.y[i], p.elev[i]]); last = p.dist[i]; }
    }
    return out;
  }
  /** 出力用の地物（座標は平面直角座標系のまま） */
  function exportFeatures(routes, opt) {
    const F = [];
    for (const r of routes) {
      const props = routeProps(r);
      F.push({ kind: 'route', r, name: r.name, coords: routeXYZ(r), props: Object.assign({ featureType: 'route' }, props) });
      if (opt.sb) {
        (r.result.switchbacks || []).forEach((b, k) => F.push({
          kind: 'sb', r, name: `${r.name} SB${k + 1}`, coords: [b.at, b.end],
          props: { featureType: 'switchback', route: r.name, no: k + 1, landingLength: Math.round(b.len * 10) / 10, dist: Math.round(b.dist || 0), note: '踊り場（突っ込み）。始点＝分岐点、終点＝行き止まり' },
        }));
      }
      if (opt.drain) {
        for (const q of drainsOf(r).points) F.push({
          kind: 'drain', r, name: q.type === 'ford' ? '洗い越し' : '横断溝', coords: [[q.x, q.y]],
          props: { featureType: 'drain', route: r.name, facility: q.type === 'ford' ? '洗い越し' : '横断溝', reason: q.label, dist: Math.round(q.d), note: '推奨位置（図上の目安）' },
        });
      }
    }
    return F;
  }
  /** fmt: 'geojson-plane' | 'geojson-wgs' | 'kml' | 'gpx' */
  function buildExport(fmtKey, routes, opt) {
    const F = exportFeatures(routes, opt);
    const epsg = S.epsg, ll = (c) => CRS.toLonLat(epsg, c[0], c[1]);
    const crsName = epsg ? CRS.BY_EPSG[epsg].label : '座標系不明';
    const meta = `作業道NAVI ${$('brandVer').textContent} で作成（${new Date().toLocaleString('ja-JP')}）`;
    if (fmtKey.startsWith('geojson')) {
      const wgs = fmtKey === 'geojson-wgs';
      const pt = (c) => {
        const [x, y] = wgs ? ll(c) : c, k = wgs ? 1e8 : 1e3;
        const a = [Math.round(x * k) / k, Math.round(y * k) / k];
        if (c.length > 2 && c[2] === c[2]) a.push(Math.round(c[2] * 100) / 100);
        return a;
      };
      const gj = {
        type: 'FeatureCollection', name: 'sagyodo-navi',
        description: `${meta}。座標系：${wgs ? 'WGS84（緯度経度）' : crsName}。`, disclaimer: DISCLAIMER,
        features: F.map((f) => ({
          type: 'Feature', properties: f.props,
          geometry: f.kind === 'drain' ? { type: 'Point', coordinates: pt(f.coords[0]) } : { type: 'LineString', coordinates: f.coords.map(pt) },
        })),
      };
      if (!wgs && epsg) gj.crs = { type: 'name', properties: { name: `urn:ogc:def:crs:EPSG::${epsg}` } };
      return { text: JSON.stringify(gj), ext: 'geojson', mime: 'application/geo+json' };
    }
    if (fmtKey === 'kml') {
      const co = (c) => { const [lon, lat] = ll(c); return `${lon.toFixed(8)},${lat.toFixed(8)}${c.length > 2 && c[2] === c[2] ? ',' + c[2].toFixed(2) : ''}`; };
      const kmlColor = (hex, a = 'ff') => { const h = hex.replace('#', ''); return a + h.slice(4, 6) + h.slice(2, 4) + h.slice(0, 2); };
      const ext = (props) => `<ExtendedData>${Object.entries(props).map(([k, v]) => `<Data name="${escapeHtml(k)}">${PROP_LABEL[k] ? `<displayName>${escapeHtml(PROP_LABEL[k])}</displayName>` : ''}<value>${escapeHtml(v)}</value></Data>`).join('')}</ExtendedData>`;
      const styles = KINDS.map((k) => `<Style id="k-${k}"><LineStyle><color>${kmlColor(KIND[k].color)}</color><width>${k === 'main' ? 4 : 3}</width></LineStyle></Style>`).join('') +
        `<Style id="sb"><LineStyle><color>${kmlColor(SB_COLOR)}</color><width>5</width></LineStyle></Style>` +
        `<Style id="drain"><IconStyle><color>${kmlColor(DRAIN_COLOR)}</color><scale>0.7</scale><Icon><href>http://maps.google.com/mapfiles/kml/shapes/placemark_circle.png</href></Icon></IconStyle></Style>`;
      const folder = (name, list) => (list.length ? `<Folder><name>${escapeHtml(name)}</name>${list.join('')}</Folder>` : '');
      const pm = (f) => {
        const geom = f.kind === 'drain' ? `<Point><coordinates>${co(f.coords[0])}</coordinates></Point>`
          : `<LineString><tessellate>1</tessellate><coordinates>${f.coords.map(co).join(' ')}</coordinates></LineString>`;
        const st = f.kind === 'route' ? `k-${f.r.kind}` : f.kind;
        const desc = f.kind === 'drain' ? `${f.props.reason}（${f.props.route}・起点から ${f.props.dist} m）` : f.kind === 'sb' ? `${f.props.note}・長さ ${f.props.landingLength} m` : DISCLAIMER;
        return `<Placemark><name>${escapeHtml(f.name)}</name><description>${escapeHtml(desc)}</description><styleUrl>#${st}</styleUrl>${ext(f.props)}${geom}</Placemark>`;
      };
      const text = `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>作業道NAVI 路線案</name>` +
        `<description>${escapeHtml(`${meta}。${DISCLAIMER}`)}</description>${styles}` +
        folder('路線', F.filter((f) => f.kind === 'route').map(pm)) + folder('スイッチバック（踊り場）', F.filter((f) => f.kind === 'sb').map(pm)) +
        folder('排水施設（推奨位置）', F.filter((f) => f.kind === 'drain').map(pm)) + '</Document></kml>\n';
      return { text, ext: 'kml', mime: 'application/vnd.google-earth.kml+xml' };
    }
    // GPX：路線＝トラック（標高付き）、スイッチバック・排水施設＝ウェイポイント
    const lat = (c) => { const [lo, la] = ll(c); return `lat="${la.toFixed(8)}" lon="${lo.toFixed(8)}"`; };
    const wpts = F.filter((f) => f.kind !== 'route').map((f) => {
      const c = f.coords[0];   // スイッチバックは分岐点、排水施設はその位置
      const desc = f.kind === 'drain' ? `${f.props.reason}（${f.props.route}・起点から ${f.props.dist} m）` : `${f.props.route} スイッチバック（踊り場 ${f.props.landingLength} m）`;
      return `<wpt ${lat(c)}><name>${escapeHtml(f.name)}</name><desc>${escapeHtml(desc)}</desc><type>${f.kind === 'drain' ? 'drain' : 'switchback'}</type></wpt>`;
    }).join('\n');
    const trks = F.filter((f) => f.kind === 'route').map((f) => {
      const pr = f.props;
      const desc = `${pr.kindLabel}・延長 ${pr.length} m・平均縦断勾配 ${pr.avgGrade}°（${pr.avgGradePct}%）・最大 ${pr.maxGrade}°（${pr.maxGradePct}%）・スイッチバック ${pr.sbCount} 箇所（踊り場 ${pr.sbSpurLength} m）・横断溝 ${pr.drainCross}・洗い越し ${pr.drainFord}（推奨）。${DISCLAIMER}`;
      const pts = f.coords.map((c) => `<trkpt ${lat(c)}>${c[2] === c[2] ? `<ele>${c[2].toFixed(2)}</ele>` : ''}</trkpt>`).join('');
      return `<trk><name>${escapeHtml(f.name)}</name><desc>${escapeHtml(desc)}</desc><type>${escapeHtml(pr.kindLabel)}</type><trkseg>${pts}</trkseg></trk>`;
    }).join('\n');
    const text = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="作業道NAVI" xmlns="http://www.topografix.com/GPX/1/1">` +
      `<metadata><name>作業道NAVI 路線案</name><desc>${escapeHtml(`${meta}。${DISCLAIMER}`)}</desc></metadata>\n${wpts}\n${trks}\n</gpx>\n`;
    return { text, ext: 'gpx', mime: 'application/gpx+xml' };
  }
  /** ファイル名に付ける日時（年月日_時分） */
  function timeStamp() {
    const d = new Date(), pad = (v) => String(v).padStart(2, '0');
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  }
  /** 文字列や Blob（画像）をファイルとして保存（ダウンロード） */
  function download(data, name, mime) {
    const url = URL.createObjectURL(new Blob([data], { type: mime }));
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
  /* ------------------------------------------------------------------ *
   * 3D表示（Ver.1.30〜）：js/view3d.js（Three.js）は、初めて「3D」を押したときに読み込む
   *  地形：Worker の mesh（事業エリア＋周辺100m。頂点は 150万まで）
   *  模様：2D の地面の層（GROUND_LAYERS）を1枚の絵に描いて貼る
   *  路線（Ver.1.31・段階②）：路面の高さ・幅員の帯、切土・盛土ののり面、踊り場、排水施設（roads3D → view3d の setRoads）
   *  点（Ver.1.32）：2D と同じ点のピン（pins3D → setPins）。地形をクリックして点を置く・選ぶ、ピンのドラッグ・右クリック（click3D 等）
   *  2D の状態（路線・選択・表示のきまり・地面の層のデータ・点）が変わると、2D の地図を描くたびに印（sig3D）を比べて描き直す
   * ------------------------------------------------------------------ */
  const VIEW3D_MARGIN = 100;      // 事業エリアのまわりに含める幅 m
  const VIEW3D_MAX_VERTS = 1.5e6; // 地形の頂点の上限（超えるときは間隔を粗くする）。事業エリアが約100haまで 1m（100ha の正方形＋周辺100m＝144ha）。Ver.1.42
  const DRAPE_PX = 4096;          // 地形に貼る絵の長辺（画素）
  const DRAPE_FIT = 0.7;          // 3D で全体を見渡したときの地形の大きさ（3D 画面の長辺に対する割合のおよそ）
  const DRAIN_OVER = 0.8;         // 横断溝・踊り場の止め線を、路面の両側へはみ出させる長さ m
  const DRIVE_MPS = 10 / 3.6;     // 走行視点の 1倍の速さ m/秒（時速 10km：作業道を走る林業機械・トラックの速さの目安）
  // ctl：3D の画面、mod：view3d.js、box：地形の範囲、info：範囲の説明（「ⓘ 操作」と保存する画像の題名）、step：地形の格子の間隔 m、
  // k：高さの強調（初期 1.0倍）、timer・need：描き直しの予約、sig：描いた時の印、spec：描いた路線、
  // drive：走行視点の状態 {r（路線）, res（その探索結果）, len（延長）, d（起点からの距離）, i（縦断プロファイルの点の番号）, playing, raf, last}、speed：走行の速さの倍率
  const V3D = { ctl: null, mod: null, box: null, info: '', step: 1, k: 1, timer: 0, need: { tex: false, roads: false }, sig: null, spec: null, drive: null, speed: 1 };
  /** 3D にする範囲 {box:[x0, y0, x1, y1], label}：事業エリア＋周辺（まだなければ DEM 全体）。DEM の内側に収める */
  function view3dRange() {
    const m = S.meta, e = m.analysisRes, M = VIEW3D_MARGIN, whole = !hasSite() || !!siteDem();
    const b = whole ? [m.x0, m.y1, m.x1, m.y0] : unionBox(sites().map(areaBBox)).map((v, i) => v + (i < 2 ? -M : M));
    return { box: [Math.max(b[0], m.x0 + e), Math.max(b[1], m.y1 + e), Math.min(b[2], m.x1 - e), Math.min(b[3], m.y0 - e)], label: whole ? 'DEMデータの範囲' : `事業エリア＋周辺${M}m` };
  }
  /**
   * 2D の地面の層を、範囲 box の1枚の絵に描く（地形の模様。2D と同じ表示・濃さ）。
   * 線の太さ・記号は、3D で全体を見渡したときの地形の大きさに 2D で全体を表示したときと同じ見え方にし（css）、
   * 絵そのものは長辺 4096 画素で描く（近づいても線がにじまない）。等高線は少し太く濃く（drape）、背景地図は細かい段階のタイル（tileK）
   */
  function drapeImage(box) {
    const host = $('v3dHost'), css = clamp(Math.round(Math.max(host.clientWidth, host.clientHeight) * DRAPE_FIT), 500, 1600);
    const [x0, y0, x1, y1] = box, bw = x1 - x0, bh = y1 - y0, wide = bw >= bh;
    const w = wide ? css : css * bw / bh, h = wide ? css * bh / bw : css;
    const dpr = Math.min(DRAPE_PX, V3D.ctl.maxTexture) / css;
    const c = document.createElement('canvas');
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#f3f2ec';
    ctx.fillRect(0, 0, c.width, c.height);
    // 2D の地図と同じ座標の変換（MapView の toScreen 等）を、この絵の大きさで使う
    const v = Object.assign(Object.create(MapView.prototype), { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, scale: w / bw, w, h, dpr, drape: true, tileK: dpr / 2 });
    for (const layer of GROUND_LAYERS) { ctx.save(); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); layer(ctx, v); ctx.restore(); }
    return c;
  }
  /** 3D の画面の右下の出典（2D の右下と同じもの：サンプルの出典〔2段〕・背景地図の出典。1行ずつ写す） */
  function render3DCredit() {
    const rows = [$('mapCredit'), $('attribution')].filter((el) => !el.hidden)
      .flatMap((el) => (el === $('mapCredit') ? [...el.children] : [el]))
      .map((el) => `<span>${el.innerHTML}</span>`);
    $('v3dCredit').innerHTML = rows.join('');
    $('v3dCredit').hidden = !rows.length;
  }
  /** 縦断プロファイル p の距離 d に最も近い点の番号 */
  const profileIndex = (p, d) => E.nearestIndex(p.dist, d);
  /**
   * 3D の路線（view3d の setRoads へ渡す形）。2D と同じ表示のきまり：種類の見え消し、線の色は種類の色（「縦断勾配で色分け」のときは勾配の色）、
   * 選択中の路線は光彩（白い縁取り＋種類の色のぼかし）で強調、踊り場は路線の色（選択中は SB の色）＋止め線＋SB 記号、
   * 「排水施設（推奨）」のチェックで横断溝・洗い越し
   */
  function roads3D() {
    const sel = selRoute(), graded = $('lyGrade').checked, drains = $('lyDrain').checked;
    const lines = [], stripes = [], marks = [];
    let glow = null;
    for (const r of S.routes) {
      if (!r.result || !shown(r)) continue;
      const p = r.result.profile, st = r.result.stats, n = p.x.length, isSel = r === sel, col = colorOf(r), cross = st.width + 2 * DRAIN_OVER;
      const pts = [], cols = [];
      for (let i = 0; i < n; i++) {
        pts.push([p.x[i], p.y[i], p.road[i]]);
        if (i < n - 1) cols.push(graded ? gradeColor(p.grade[i], st) : col);
      }
      lines.push({ pts, cols, width: st.width });
      if (isSel) glow = { lines: [pts], width: st.width, color: col };
      (r.result.switchbacks || []).forEach((b, k) => {
        const z = p.road[profileIndex(p, p.sbDist[k])], L = Math.hypot(b.end[0] - b.at[0], b.end[1] - b.at[1]) || 1;
        const ux = (b.end[0] - b.at[0]) / L, uy = (b.end[1] - b.at[1]) / L;
        const spur = [[b.at[0], b.at[1], z], [b.end[0], b.end[1], z]];
        lines.push({ pts: spur, cols: [isSel ? SB_COLOR : col], width: st.width });
        if (isSel) glow.lines.push(spur);
        stripes.push({ x: b.end[0], y: b.end[1], z, ang: Math.atan2(uy, ux), len: cross, depth: 0.8, color: SB_COLOR });
        marks.push({ type: 'sb', x: b.end[0] + ux * 5, y: b.end[1] + uy * 5, z });   // 記号は行き止まりの先（2D と同じ）
      });
      if (drains) {
        for (const q of drainsOf(r).points) {
          const z = p.road[profileIndex(p, q.d)];
          if (q.type === 'ford') marks.push({ type: 'ford', x: q.x, y: q.y, z });
          else stripes.push({ x: q.x, y: q.y, z, ang: q.ang, len: cross, depth: 1, color: DRAIN_COLOR });
        }
      }
    }
    return { lines, stripes, marks, glow };
  }
  /**
   * 3D の凡例（路線があるときだけ。左下の北の方位記号の上）：3D ならではの切土・盛土ののり面だけ（路線の種類・縦断勾配・SB・排水施設は右の「表示・凡例」と同じなので載せない。Ver.1.32）。
   * ⓘ に、のり面の描き方と、地形の格子とのり面の計算の細かさの違い（境にすき間・段差が見えることがある）を書く（Ver.1.34）
   */
  function renderLegend3D(spec) {
    const el = $('v3dLegend'), T = V3D.mod.SLOPE_TINT;
    el.hidden = !spec.lines.length;
    if (el.hidden) return;
    const item = (c, t, tail = '') => `<span class="lg3"><i class="sw3" style="background:${c}"></i>${t}${tail}</span>`;
    el.innerHTML = item(T.cut, '切土のり面', infoDot(`路線は、幅員（探索条件の値）どおりの帯を、縦断面図の路面の高さに置いています。のり面は ${SLOPE_RULE}を想定し、上端（盛土は下端）が元の地盤にすり付く所まで描いています。\n背景の地形は ${fmt(V3D.step, 1)} m 間隔の格子、のり面は横断方向に 20 cm 刻みで計算しているため、計算の細かさの違いで、のり面と地形の境にわずかなすき間や段差が見えることがあります。現地の地形にすり付く想定で計算しています。図上の目安です。`)) +
      item(T.fill, '盛土のり面');
  }
  /** 画像の保存に書く凡例の1行（画面の凡例と同じく、のり面だけ） */
  const legendText3D = (spec) => (spec && spec.lines.length ? '凡例：淡い茶＝切土のり面・濃い茶＝盛土のり面（切土 6分・盛土 1:1.2 標準の想定）' : null);
  /**
   * 3D の点のピン（2D の markerList と同じ点・色・文字）。key で元の点に戻す。起点・終点が路線の端にあれば路面の高さに立てる。
   * 3D では選んでいる路線の点だけ（Ver.1.42・ユーザー依頼：路線が数百本になると、全路線の起点・終点の丸で地形が隠れるため）。
   * ほかの路線は、帯をクリックすると選べる（routeAt）
   */
  const markers3D = () => markerList().filter((m) => !m.small);
  const pinKey = (m) => `${m.route.id}:${m.kind}:${m.idx}`;
  const pinOf = (key) => (key && markers3D().find((m) => pinKey(m) === key)) || null;
  function pins3D() {
    return markers3D().map((m) => {
      const p = m.route.result && m.route.result.profile, i = p && m.kind !== 'via' ? (m.kind === 'start' ? 0 : p.x.length - 1) : -1;
      const z = i >= 0 && Math.hypot(p.x[i] - m.p[0], p.y[i] - m.p[1]) < 2 ? p.road[i] : null;
      return { key: pinKey(m), x: m.p[0], y: m.p[1], z, color: m.color, label: m.label };
    });
  }
  /*
   * 3D 画面のマウス操作（Ver.1.32。view3d から呼ばれる）。hit＝カーソルの下の地形の点 {x, y, mpp}、key＝点のピン。
   * 2D の地図と同じ処理（mapClick・dragPoint・removePoint・findSnap・routeAt）を使う
   */
  function click3D(hit, key) {
    const m = pinOf(key);
    if (m && !S.mode) { if (m.route.id !== S.sel) selectRoute(m.route.id); return; }
    if (m) mapClick(m.p[0], m.p[1], hit ? hit.mpp : 1);   // ピンの上で押したら、その点の位置をクリックしたとみなす（2D と同じ）
    else if (hit) mapClick(hit.x, hit.y, hit.mpp);
    else if (!S.mode && S.sel && !S.busy) deselect();      // 地形の外（空）をクリック：選択を解除
  }
  function context3D(hit, key) {
    const m = !S.busy && pinOf(key);
    if (m) removePoint(m.route, m.kind, m.idx);
  }
  function drag3D(key, hit, phase) {
    const m = pinOf(key);
    return m ? dragPoint(m, hit.x, hit.y, phase, hit.mpp) : null;
  }
  /** カーソルの形・吹き出し・吸い付く位置（2D の cursorAt・onHover と同じきまり）。下の欄の座標・標高も出す */
  function hover3D(hit, key) {
    if (hit) { qNext = [hit.x, hit.y]; if (!qBusy) pumpQuery(); } else $('statusInfo').textContent = '—';
    if (!S.meta || S.busy) return null;
    const m = pinOf(key);
    if (m) return m.route.id === S.sel || S.mode ? { cursor: 'move' } : { cursor: 'pointer', tag: `クリックで選択：${m.route.name}` };
    if (S.mode === 'start' || S.mode === 'goal') {
      const r = selRoute(), sn = hit && findSnap(hit.x, hit.y, r ? descendants(r) : null, hit.mpp);
      return { cursor: 'crosshair', tag: sn && sn.label, snap: sn && sn.p };
    }
    if (S.mode) return { cursor: 'crosshair' };
    const r = hit && routeAt(hit.x, hit.y, hit.mpp);
    return r && r.id !== S.sel ? { cursor: 'pointer', tag: `クリックで選択：${r.name}` } : null;
  }
  /** 切り替えボタンの組（CSS の .seg-btns。3D の高さの強調・走行の速さ、横断図・土量の位置図／測点の表）で、今の値のボタンを押した状態にする */
  const pressSeg = (id, k) => $(id).querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.k === String(k))));
  async function open3D() {
    if (!S.meta || S.busy || V3D.ctl) return;
    const r = view3dRange();
    try { V3D.mod = V3D.mod || await import('./view3d.js'); } catch (e) {
      toast('3D表示の部品を読み込めませんでした。インターネットにつないで、もう一度押してください（一度使えば、次からはオフラインでも使えます）。', true);
      return;
    }
    if (!V3D.mod.supported()) { toast('このパソコン（ブラウザ）では 3D表示を使えません（WebGL2 に対応していません）。2D の地図はこれまでどおり使えます。', true); return; }
    await runBusy('3D地形を準備中…', async (progress) => {
      const m = await call('mesh', { box: r.box, maxVerts: VIEW3D_MAX_VERTS }, progress);
      $('view3d').hidden = false;
      V3D.step = m.step;
      try {
        V3D.ctl = V3D.mod.create($('v3dHost'), {
          onNorth: (a) => $('v3dNorthRot').setAttribute('transform', `rotate(${(a * 180 / Math.PI).toFixed(1)})`),
          onClick: click3D, onContext: context3D, onDrag: drag3D, onHover: hover3D,
        });
        const [x0, y0, x1, y1] = V3D.box = [m.x0, m.y0 - (m.ny - 1) * m.step, m.x0 + (m.nx - 1) * m.step, m.y0];   // 頂点の並ぶ範囲（模様もこの範囲で描く）
        V3D.info = `3D範囲：${r.label}（${fmtArea((x1 - x0) * (y1 - y0))}）・地形の間隔 ${fmt(m.step, 1)} m`;
        V3D.ctl.setTerrain(m, drapeImage(V3D.box), V3D.k);
        apply3D(false, true);
        renderDrive();
      } catch (e) { close3D(); throw e; }
      render3DCredit();
    });
  }
  function close3D() {
    if (!V3D.ctl) return;
    exitDrive();
    clearTimeout(V3D.timer);
    V3D.need = { tex: false, roads: false };
    V3D.ctl.dispose();
    V3D.ctl = null;
    $('view3d').hidden = true;
  }
  // 3D に写す状態の印。tex＝地面の層のデータ（既設路網・エリア・目安ライン・道から遠い場所 等）、roads＝路線と表示のきまり、pins＝点
  const sig3D = () => ({
    tex: [S.networks.map(oid), S.areas.map(oid), oid(S.guides), oid(S.cover), oid(S.contour), oid(S.img.roads), oid(S.img.streamFine), oid(range.info)].join('|'),
    roads: [$('lyGrade').checked, $('lyDrain').checked, drainSoil(), S.sel, ...S.routes.map((r) => (r.result && shown(r) ? oid(r.result) : 0))].join('|'),
    pins: markers3D().map((m) => `${pinKey(m)}@${m.p.join(',')}${oid(m.route.result)}`).join('|'),
  });
  /** 模様（tex）・路線（roads）を描き直す（点のピンも合わせて置き直す） */
  function apply3D(tex, roads) {
    if (!V3D.ctl) return;
    if (tex) { V3D.ctl.setTexture(drapeImage(V3D.box)); render3DCredit(); }
    if (roads) { V3D.spec = roads3D(); V3D.ctl.setRoads(V3D.spec); renderLegend3D(V3D.spec); }
    V3D.ctl.setPins(pins3D());
    V3D.sig = sig3D();
  }
  /** 描き直しの予約（続けて起きるときは最後に1回） */
  function queue3D(tex, roads) {
    V3D.need.tex = V3D.need.tex || tex;
    V3D.need.roads = V3D.need.roads || roads;
    clearTimeout(V3D.timer);
    V3D.timer = setTimeout(() => { const n = V3D.need; V3D.need = { tex: false, roads: false }; apply3D(n.tex, n.roads); }, 250);
  }
  /** 2D の地図を描くたびに呼ぶ（地図の最後の層）：3D に写す状態が変わっていれば描き直す（点のピンは軽いのですぐ） */
  function sync3D() {
    if (!V3D.ctl || !V3D.sig) return;
    // 走っている路線の選択を外した・隠した・探索し直したら、鳥瞰に戻る
    const v = V3D.drive;
    if (v && (driveRoute() !== v.r || v.r.result !== v.res)) exitDrive();
    syncDriveBtn();
    const s = sig3D();
    if (s.pins !== V3D.sig.pins) { V3D.ctl.setPins(pins3D()); V3D.sig.pins = s.pins; }
    if (s.tex !== V3D.sig.tex || s.roads !== V3D.sig.roads) queue3D(s.tex !== V3D.sig.tex, s.roads !== V3D.sig.roads);
  }
  /** 「表示・凡例」の切り替え・背景地図のタイルの到着：模様を描き直す（路線の表示のきまりは印で確かめる） */
  function refresh3D() {
    if (!V3D.ctl) return;
    queue3D(true, false);
    sync3D();
  }
  /*
   * 走行視点（Ver.1.33・段階③）：選択中の路線を、運転席の高さ（路面から約2m）から進む向きを見て、起点から終点へ走る。
   *  「▶ 走行／⏸ 一時停止」「⏮ 最初から」・速さ（1倍＝時速10km・2倍・4倍）・位置のつまみ。縦断面図に現在位置の印を出し、
   *  縦断面図のクリック・ドラッグでその地点へ移る。走っている路線の選択を外す・隠す・探索し直すと鳥瞰に戻る（sync3D）
   */
  /** 走行視点で走れる路線（選択中・表示中・探索済み）。なければ null */
  const driveRoute = () => { const r = selRoute(); return r && r.result && shown(r) ? r : null; };
  function startDrive() {
    const r = driveRoute();
    if (!V3D.ctl || !r || V3D.drive) return;
    if (S.mode) setMode(null);   // 経由点などの配置待ちは取り消す（走行視点では点を置かない）
    const p = r.result.profile, len = p.dist[p.dist.length - 1];
    V3D.drive = { r, res: r.result, len, d: 0, i: -1, playing: false, raf: 0, last: 0 };
    V3D.ctl.setDrive({ x: p.x, y: p.y, z: p.road, d: p.dist });
    $('v3dPos').max = len;
    chart.onPick = (i) => setDrivePos(p.dist[i]);
    $('profileCanvas').classList.add('pickable');
    renderDrive();
    setDrivePos(0);
  }
  function exitDrive() {
    const v = V3D.drive;
    if (!v) return;
    cancelAnimationFrame(v.raf);
    V3D.drive = null;
    chart.onPick = null;
    chart.setCursor(-1);
    $('profileCanvas').classList.remove('pickable');
    if (V3D.ctl) V3D.ctl.setDrive(null);
    renderDrive();
  }
  /** 走行視点の位置（起点からの距離 m）。dt：走っている間の前のコマからの秒数（向きをゆっくり変える） */
  function setDrivePos(d, dt = 0) {
    const v = V3D.drive;
    if (!v) return;
    v.d = clamp(d, 0, v.len);
    V3D.ctl.setDrivePos(v.d, dt);
    $('v3dPos').value = v.d;
    const t = `${fmt(v.d)} / ${fmt(v.len)} m`;
    if ($('v3dPosText').textContent !== t) $('v3dPosText').textContent = t;
    const p = v.res.profile, i = profileIndex(p, v.d);
    if (i === v.i) return;
    v.i = i;
    chart.setCursor(i);
    renderReadout();
  }
  /** 走行視点の、今いる地点の値（帯の3段目） */
  function renderReadout() {
    const v = V3D.drive, p = v.res.profile, i = v.i;
    // 今いる地点の縦断勾配（色は 2D の色分けと同じ）・地盤傾斜・想定切土高・想定盛土高（1m 超は橙・2m 超は赤）、沢筋の横断・スイッチバック
    const g = p.grade[i], st = v.res.stats, sb = (p.sbDist || []).some((q) => Math.abs(q - p.dist[i]) <= 8);
    const flags = [p.stream[i] >= 0.45 && '沢筋・水みちを横断', sb && 'スイッチバック'].filter(Boolean);
    $('v3dReadout').innerHTML = `<b>${escapeHtml(v.r.name)}</b>` +
      `<span>縦断勾配 <b style="color:${gradeColor(g, st)}">${gradeText(g)}</b></span>` +
      `<span>地盤傾斜 ${slopeText(p.slope[i])}</span><span>想定切土高 ${fmt(p.cut[i], 1)} m</span><span>想定盛土高 <b class="fl${E.fillLevel(p.fill[i])}">${fmt(p.fill[i], 1)} m</b></span>` +
      flags.map((f) => `<span class="v3d-flag">${f}</span>`).join('');
  }
  function togglePlay() {
    const v = V3D.drive;
    if (!v) return;
    cancelAnimationFrame(v.raf);
    v.playing = !v.playing;
    if (v.playing) {
      if (v.d >= v.len) setDrivePos(0);   // 終点からは最初から
      v.last = performance.now();
      v.raf = requestAnimationFrame(driveTick);
    }
    renderPlay();
  }
  function driveTick(now) {
    const v = V3D.drive;
    if (!v || !v.playing) return;
    const dt = Math.min(0.25, (now - v.last) / 1000);   // 遅いパソコンでも速さを保ち、画面が止まっていた間（別のタブ等）には先へ飛ばない
    v.last = now;
    setDrivePos(v.d + DRIVE_MPS * V3D.speed * dt, dt);
    if (v.d < v.len) { v.raf = requestAnimationFrame(driveTick); return; }
    v.playing = false;   // 終点に着いたら止まる
    renderPlay();
  }
  /** 走行視点の部品：走行中は帯の下の段（走行の操作・今いる地点の値）を出し、「⤢ 全体」は隠す。「ⓘ 操作」の説明も切り替える */
  function renderDrive() {
    const on = !!V3D.drive;
    $('v3dDriveBar').hidden = $('v3dReadout').hidden = !on;
    $('v3dFit').hidden = on;
    $('v3dHelp').title = (on ? [
      '走行視点：運転席の高さ（路面から約 2 m）から前を見て、起点から終点へ走ります。速さの 1倍は時速 10 km（作業道を走る林業機械・トラックの速さの目安）。カーブでは少し先の道の向きを見て、切り返し（スイッチバック）では向きをゆっくり変えます。',
      '左ドラッグ：見回す（ダブルクリックで前を向く）', '縦断面図をクリック・ドラッグ：その地点へ', 'スペースキー：走行／一時停止　Esc：鳥瞰に戻る',
    ] : [
      V3D.info, 'クリック：点の配置・路線の選択（何もない所：選択を解除）', '点をドラッグ：移動　点を右クリック：削除',
      '左ドラッグ：回転・傾き　右ドラッグ：移動　ホイール：拡大・縮小', 'Esc：2D に戻る（点の配置待ちのときは、それを取り消す）',
    ]).join('\n');
    syncDriveBtn();
    if (on) renderPlay();
  }
  /** 「🚙 走行視点」ボタン：走行中は「↩ 鳥瞰に戻る」。走れる路線を選んでいないときは押せない（2D の地図を描くたびに呼ぶので、変わった時だけ書き換える） */
  function syncDriveBtn() {
    const b = $('v3dDrive'), t = V3D.drive ? '↩ 鳥瞰に戻る' : '🚙 走行視点', off = !V3D.drive && !driveRoute();
    if (b.textContent !== t) b.textContent = t;
    if (b.disabled !== off) b.disabled = off;
  }
  const renderPlay = () => { $('v3dPlay').textContent = V3D.drive.playing ? '⏸ 一時停止' : '▶ 走行'; };

  /** 「📷 画像を保存」：今の3D画面に、凡例・注意書き・出典の帯を付けた PNG */
  async function save3D() {
    if (!V3D.ctl) return;
    const credit = [...$('v3dCredit').children].map((el) => el.textContent.replace(/\s+/g, ' ').trim());
    const d = new Date().toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' }), v = V3D.drive;
    const where = v ? `・走行視点：${v.r.name} ${fmt(v.d)} m 地点` : '';
    const lines = [`作業道NAVI 3D表示（${V3D.info}・高さの強調 ${V3D.k.toFixed(1)}倍${where}）　${d}`, legendText3D(V3D.spec), `⚠ ${DISCLAIMER}`, ...credit];
    const blob = await V3D.ctl.snapshot(lines.filter(Boolean));
    download(blob, `${demStem()}_3D_${timeStamp()}.png`, 'image/png');
    toast('3D画面を画像（PNG）で保存しました。');
  }

  /** 「⬇ データ出力」の小窓 */
  function openExport() {
    const all = exportRoutes('all').length, sel = selRoute();
    if (!all) { toast('出力できる路線がありません。先にルートを探索してください。', true); return; }
    $('expNAll').textContent = all;
    const selOk = !!(sel && sel.result);
    $('expScopeSel').disabled = !selOk;
    $('expSelName').textContent = selOk ? `（${sel.name}）` : '（路線を選んでいません）';
    document.querySelector(`input[name="expScope"][value="${selOk ? 'sel' : 'all'}"]`).checked = true;
    // 緯度経度への変換には座標系が要る
    for (const v of ['geojson-wgs', 'kml', 'gpx']) document.querySelector(`input[name="expFmt"][value="${v}"]`).disabled = !S.epsg;
    $('expNoCrs').hidden = !!S.epsg;
    if (!S.epsg && document.querySelector('input[name="expFmt"]:checked').disabled) document.querySelector('input[name="expFmt"][value="geojson-plane"]').checked = true;
    syncExportFmt();
    $('dlgExport').returnValue = '';
    $('dlgExport').showModal();
  }
  /** 形式に合わせて小窓の欄を切り替える（横断・土量の CSV・印刷は、踊り場・排水施設の代わりに土量の変化率） */
  function syncExportFmt() {
    const f = radioValue('expFmt'), xs = f.startsWith('xs-');
    $('expWith').hidden = $('expAttr').hidden = xs;
    $('expXs').hidden = !xs;
    $('expGo').textContent = f === 'xs-print' ? '🖨 印刷・PDF へ' : '⬇ 出力する';
  }
  function doExport() {
    const scope = radioValue('expScope'), fmtKey = radioValue('expFmt');
    const routes = exportRoutes(scope);
    if (!routes.length) return;
    if (fmtKey === 'xs-csv') { exportEarthwork(routes, scope); return; }
    if (fmtKey === 'xs-print') { openPrint(routes); return; }
    const out = buildExport(fmtKey, routes, { sb: $('expSb').checked, drain: $('expDrain').checked });
    const tag = fileTag(scope, routes);
    const suffix = fmtKey === 'geojson-plane' ? `_EPSG${S.epsg || 'unknown'}` : fmtKey === 'geojson-wgs' ? '_WGS84' : '';
    download(out.text, `sagyodo-navi_${tag}${suffix}_${timeStamp()}.${out.ext}`, out.mime);
    toast(`${routes.length} 路線を ${out.ext.toUpperCase()} で出力しました。${DISCLAIMER}。`);
  }

  /* ------------------------------------------------------------------ *
   * 横断・土量（Ver.1.36。段階①：計算の核と CSV）
   *  計算は Worker（engine の earthwork）。測点（20m ごと・終点・推定カーブ・スイッチバック・沢筋の横断・重複の境）の横断から平均断面法。
   *  重なり（分岐点・折り返し・既設路網）を二重に数えないよう、全路線を数える順（幹線 → 支線 → 支線（自動）、各種類の中は一覧の順）で渡す
   * ------------------------------------------------------------------ */
  const COMPACT_KEY = 'sagyodo-navi.compaction';   // 土量の変化率（締固め）C。使う人の設定としてブラウザに保存し、プロジェクトにも入れる
  const LOW_KEY = 'sagyodo-navi.lowGoal';          // 路面を下げる目安の条件（S.lowGoal。C と同じ扱い）
  const NET_WIDTH = 3;   // 既設路網（読込）の路面の幅とみなす m（その上を二重に数えない）
  const compaction = () => clamp(Number($('expC').value) || 0.9, 0.5, 1.5);
  /** のり面の決め方（盛土の3段階。engine の xsSide）と、盛土高の色の意味。計算の方法・3D の ⓘ・評価表の算出方法などで共通 */
  const SLOPE_RULE = `切土 6分（1:0.6）、盛土は標準 1:1.2（盛土高が ${E.XS.FILL_H}m を超える所だけ限界勾配 1:1 で計算し直し、${E.XS.FILL_H}m 以内に収まれば 1:1、収まらなければ 1:1.2 のまま）`;
  const FILL_ADVICE = ['', `${E.XS.FILL_NOTE}m超：転圧不足に注意。全切土や路面を下げることを検討`, `${E.XS.FILL_H}m超：1:1.2 より緩い勾配・構造物・路面を下げることを検討`];   // 盛土高の段階（engine の fillLevel）ごとの助言
  const FILL_RULE = `盛土高は、法尻から路肩までの高低差（左右の大きい方）。橙＝${FILL_ADVICE[1]}。赤＝${FILL_ADVICE[2]}。指針は、盛土のり面勾配を概ね 1割（1:1）より緩く、やむを得ず ${E.XS.FILL_H}m を超える場合は 1割2分（1:1.2）より緩くするとしている（${E.XS.FILL_NOTE}m は注意のための目安）`;
  const EW_METHOD = `測点（${E.XS.PITCH}m ごと・終点・推定カーブの BC・MC・EC・スイッチバック・沢筋の横断・重複の境）の横断から、平均断面法で土量を計算。` +
    `路面は幅員どおりで、仮の計画高（地盤の高さを路線に沿って約15mで均した路面高）の高さに水平。のり面は${SLOPE_RULE}で、元の地盤にすり付く所まで（路面の端から ${E.XS.REACH}m まで）。` +
    `地盤は読み込んだ DEM（0.5m などのまま）。急な曲線（交角 ${E.XS.CORR_IA}°以上・半径 ${E.XS.CORR_R}m 未満）は、断面の重心が通る長さで土量を修正。` +
    `分岐点の付け根・スイッチバックの折り返し・既設路網（幅 ${NET_WIDTH}m とみなす）と重なる所は二重に数えない。推定カーブは線形の曲がり具合から推定（交角 ${E.XS.CURVE_IA}°未満〔内角 ${180 - E.XS.CURVE_IA}°以上〕は曲線としない）。` +
    `断面の形は、路面の両端ののり面の種類（両端とも切土＝全切土、両端とも盛土＝全盛土、切土と盛土＝半切半盛）。`;
  /** 「路面を下げる目安」の3つの条件（Ver.1.49。Ver.1.48 までの「釣り合わせ参考」を広げた） */
  const GOAL = { even: '釣り合わせる', surplus: '指定した土量を余らせる', fill: `盛土高を${E.XS.FILL_NOTE}m以内にする` };
  const goalText = ({ type, v }) => (type === 'surplus' ? `${fmt(v)} m³ 余らせる（地山の量）` : GOAL[type]);
  const LOW_LEVEL = '一様に下げる計算のため、起点・終点やほかの道とのすり付けは別に必要';
  const LOW_SURPLUS = '余らせる土量は地山の量。指針は、原則として残土処理が発生しないように切土・盛土の量を調整するとしている';
  const LOW_NOTE_SHORT = `路線全体の路面を同じだけ下げた（＝道の中心を山側へ寄せて切り込んだ）とき、条件を満たすいちばん小さい下げ幅（${E.XS.LOW_MAX}m まで）と、そのときの土量・切土高・盛土高。` +
    `路面を下げると山側の切土が高くなる（指針の目安は ${E.XS.CUT_H}m 程度以内）。${LOW_LEVEL}。図上の目安`;
  const LOW_NOTE = `路線全体の路面を同じだけ下げたとき、選んだ条件を満たすいちばん小さい下げ幅（${E.XS.LOW_MAX} m まで）と、そのときの土量です。計画の上で路面を下げる（山側へめり込ませる）ことは、現場で道の中心を山側へ寄せて切り込むことと同じ意味です。縦断図の青緑の点線（累加土量）と、横断図の青緑の点線（路面）がその場合です。\n` +
    '【3つの条件】\n・釣り合わせる：切土と盛土（地山の量に換算）の差引が 0 になる下げ幅（いま切土の方が多ければ、上げる幅）。\n' +
    '・指定した土量を余らせる：差引が、入れた量（地山の量）になる下げ幅。指針は、原則として残土処理が発生しないように切土・盛土の量を調整するとしています。余る土の使い道とあわせて決めてください（やむを得ず処分するときは、盛土規制法などの法令に従います）。\n' +
    `・盛土高を${E.XS.FILL_NOTE}m以内にする：すべての測点で、法尻から路肩までの高低差が ${E.XS.FILL_NOTE} m 以内になる下げ幅。\n` +
    `【使うときの注意】\n路面を下げると、山側の切土が高くなります（指針の目安は ${E.XS.CUT_H} m 程度以内）。「切土高 ${E.XS.CUT_H} m 超」の数も見て決めてください。${LOW_LEVEL}です。\n` +
    '【なぜ盛土が多めに出るのか】\nいまの仮の計画高は、道の中心を元の斜面の高さに合わせています。谷側へ土を盛る斜面（盛土 1:1.2）は、山側を削る斜面（切土 1:0.6）よりゆるやかで、長く広がります。そのため、中心を斜面に合わせると、計算上どうしても盛土の量が多くなります。\n図上の目安なので、実際の切り込み方は現地で決めてください。';
  const EW_PLAN = '本システムでは、常に地盤の表面付近に道の中心線を置く仮の計画高（地盤の高さを路線に沿って約15mで均した路面高）を使うため、急斜面では盛土が多め（不足）に出る性質があります（路線を動かしても、この性質は変わりません）。土量や盛土高を整えたいときは、「路面を下げる目安」の数値を目安にしてください（個別の路床高の編集には対応していません）。';
  /** 横断・土量のある路線（探索済み。数える順＝幹線 → 支線 → 支線（自動）、各種類の中は一覧の順） */
  const ewRoutes = () => KINDS.flatMap((k) => S.routes.filter((r) => r.kind === k && r.result));
  /**
   * 横断・土量を Worker で計算する（routes＝計算する路線。重なりは全路線と既設路網で判定する）。
   * opts.C：土量の変化率、opts.goal：路面を下げる目安の条件（与えると low も求める）、opts.sections：横断図用の地盤の形も付ける
   */
  function calcEarthwork(routes, opts = {}) {
    return call('earthwork', {
      routes: ewRoutes().map((r) => ({ key: r.id, width: r.result.stats.width, profile: r.result.profile, sbs: r.result.switchbacks || [], extra: r.xsExtra || [] })),
      nets: netLines(),
      opts: Object.assign({ keys: routes.map((r) => r.id), netWidth: NET_WIDTH }, opts),
    });
  }
  /** 差引（地山換算）＝切土量 − 盛土量 ÷ C と、その判定 */
  const ewNet = (cut, fill, C) => cut - fill / C;
  const ewJudge = (v) => (v > 0.05 ? '残土' : v < -0.05 ? '不足' : '釣り合い');
  /** 路面を下げる目安 low の下げ幅が、図に描ける（条件を満たし、いまの高さと違う）ときの m。描かないときは null */
  const lowDz = (q) => (q && q.reach && Math.abs(q.dz) >= 0.005 ? q.dz : null);
  /** 高さ（盛土高）の文字。open＝のり面が地盤に届かず、もっと高い */
  const fillText = (h, open) => (open ? `${fmt(h, 1)} m 以上` : `${fmt(h, 2)} m`);
  const FILL_CLS = ['', 'warn', 'ng'];   // 盛土高の段階（engine の fillLevel）の色：なし・橙・赤
  /** 盛土高の目安を超える測点の数の札（橙＝1m 超 2m 以内、赤＝2m 超）。tally＝earthwork の集計 */
  const fillCount = (t) => {
    const note = t.fillNote - t.fillOver, chip = (cls, x) => `<span class="tag ${cls}">${x}</span>`;
    return (note ? chip('warn', `1m超 ${fmt(note)}`) : '') + (t.fillOver ? chip('ng', `2m超 ${fmt(t.fillOver)}`) : '') || chip('ok', 'すべて1m以内');
  };
  /** 測点の盛土高の説明（詳細の欄・CSV）。1m 以内なら空 */
  const fillAdvice = (s) => FILL_ADVICE[E.fillLevel(s.fillH)];
  /** 符号つきの数（＋・−。丸めて 0 なら符号なし） */
  const signed = (v, d = 1) => { const r = Math.round(v * 10 ** d) / 10 ** d; return `${r > 0 ? '+' : r < 0 ? '−' : ''}${fmt(Math.abs(r), d)}`; };
  const csvCell = (v) => { const t = v == null ? '' : String(v); return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  /** 横断・土量の CSV（Excel で開けるよう、文字コードの印 BOM と CRLF の改行） */
  async function exportEarthwork(routes, scope) {
    let res;
    const C = compaction();
    try { res = await calcEarthwork(routes, { C, goal: S.lowGoal }); } catch (e) { toast('横断・土量を計算できませんでした（' + e.message + '）。', true); return; }
    const byKey = new Map(res.map((x) => [x.key, x]));
    const f2 = (v) => (v == null || v !== v ? '' : v.toFixed(2)), f1 = (v) => (v == null || v !== v ? '' : v.toFixed(1));
    const net = (c, f) => ewNet(c, f, C);
    const SIDE = { cut: '切土', fill: '盛土' }, LR = { L: '左', R: '右' };
    const rows = [
      ['作業道NAVI 横断・土量（概算）'],
      ['作成', `作業道NAVI ${$('brandVer').textContent} で作成（${new Date().toLocaleString('ja-JP')}）`],
      ['DEM', S.meta.name], ['座標系', S.epsg ? CRS.BY_EPSG[S.epsg].label : '座標系不明'], ['土量の変化率（締固め）C', C.toFixed(2)],
      ['計算の方法', EW_METHOD],
      ['盛土高', `${FILL_RULE}。`],
      ['差引・累加土量', '差引（地山換算）＝ 切土量 − 盛土量 ÷ C。正＝残土、負＝不足。累加土量は、起点から同じ換算で足し上げた値（土積曲線）。'],
      ['縦断計画', EW_PLAN],
      ['路面を下げる目安', `条件：${goalText(S.lowGoal)}。${LOW_NOTE_SHORT}（路線ごと。正＝下げる、負＝上げる）。${S.lowGoal.type === 'surplus' ? LOW_SURPLUS + '。' : ''}`],
      ['注意', `本横断・土量は、DEMと図上の線形から求めた概算であり、現地測量（縦断・横断測量）に基づく設計や積算の数量に代わるものではありません。${DISCLAIMER}。`],
      [],
      ['［路線別の集計］'],
      ['路線', '種類', '延長(m)', '幅員(m)', '測点数（踊り場を含む）', '切土量(m3)', '盛土量(m3)', '差引・地山換算(m3)', '残土／不足', '推定カーブ', 'スイッチバック',
        '切土高1.5m超の測点', '盛土高1m超の測点（2m超を含む）', '盛土高2m超の測点', '限界勾配1:1の測点', '盛土高の最大(m)',
        ...['条件を満たすか', '路面の下げ(m)', '切土量(m3)', '盛土量(m3)', '差引・地山換算(m3)', '切土高1.5m超の測点', '盛土高の最大(m)'].map((t) => `路面を下げる目安：${t}`),
        '平均縦断勾配(°)', '平均縦断勾配(%)', '最大縦断勾配(°)', '最大縦断勾配(%)'],
    ];
    let tl = 0, tc = 0, tf = 0;
    for (const r of routes) {
      const e = byKey.get(r.id), v = net(e.cut, e.fill);
      tl += e.length; tc += e.cut; tf += e.fill;
      const t = e.tally, q = e.low, s = r.result.stats;
      rows.push([r.name, KIND[r.kind].label, f1(e.length), f1(r.result.stats.width), e.stations.length + e.spurs.reduce((n, sp) => n + sp.stations.length, 0), f1(e.cut), f1(e.fill), f1(v), ewJudge(v), e.curves.length, e.spurs.length,
        t.cutOver, t.fillNote, t.fillOver, t.fillLim, f2(t.fillMax),
        q.reach ? '満たす' : `届かない（${E.XS.LOW_MAX}m ${q.dz < 0 ? '上げ' : '下げ'}たときの値）`, f2(q.dz), f1(q.cut), f1(q.fill), f1(net(q.cut, q.fill)), q.tally.cutOver, f2(q.tally.fillMax),
        f1(s.avgGrade), f1(toPct(s.avgGrade)), f1(s.maxGrade), f1(toPct(s.maxGrade))]);
    }
    if (routes.length > 1) rows.push(['合計', '', f1(tl), '', '', f1(tc), f1(tf), f1(net(tc, tf)), ewJudge(net(tc, tf))]);
    rows.push([], ['［推定カーブ］'], ['路線', '曲線', '向き', 'BC(m)', 'MC(m)', 'EC(m)', '交角IA(°)', '半径R(m)', '土量の修正']);
    for (const r of routes) byKey.get(r.id).curves.forEach((c, k) => rows.push([r.name, `曲線${k + 1}`, c.dir > 0 ? '左' : '右', f2(c.bc), f2(c.mc), f2(c.ec), f1(c.ia), f1(c.r), c.corr ? 'する（急な曲線）' : '']));
    rows.push([], ['［測点ごとの横断と土量］'], ['路線', '測点', '種類', '追加距離(m)', '区間距離(m)', 'X(m)', 'Y(m)', '地盤高(m)', '計画路面高(m)', '中心の切盛高(m)',
      '切土断面積(m2)', '盛土断面積(m2)', '盛土高(m)', '断面の形', '区間の切土量(m3)', '区間の盛土量(m3)', '累計切土量(m3)', '累計盛土量(m3)', '累加土量・地山換算(m3)',
      ...['左のり面', '右のり面'].flatMap((t) => [t, `${t}の勾配（1:n の n）`, `${t}の幅(m)`, `${t}の高さ(m)`]), '備考']);
    for (const r of routes) {
      const e = byKey.get(r.id);
      let cc = 0, cf = 0, prev = null;
      const row = (s, kind, addD) => {
        cc += s.vCut; cf += s.vFill;
        const note = [];
        if (s.skip) note.push('分岐点・折り返し・既設路網と重なるため数えない');
        if (s.corr) note.push('急な曲線のため、前の測点からの土量を重心の通る長さで修正');
        if (E.fillLevel(s.fillH)) note.push(`盛土高 ${fillAdvice(s)}`);
        if (s.fillLim) note.push('標準の 1:1.2 では盛土高が 2m を超えるため、限界勾配 1:1 で計算');
        const side = (k) => {
          const x = s[k];
          if (!x || s.skip) return ['', '', '', ''];
          if (x.clip) note.push(`${LR[k]}はほかの道の路面に当たる所まで数えた`);
          else if (x.kind && !x.reach) note.push(`${LR[k]}ののり面が路面の端から ${E.XS.REACH} m 以内で地盤に届かない（構造物を検討）`);
          return x.kind ? [SIDE[x.kind], x.m, f2(x.e), f2(x.h)] : ['なし', '', '', ''];
        };
        const out = [r.name, s.name, kind, addD, prev == null ? '' : f2(s.d - prev), f2(s.x), f2(s.y), f2(s.ground), f2(s.road), f2(s.center),
          f2(s.cut), f2(s.fill), s.skip ? '' : f2(s.fillH), s.type, f1(s.vCut), f1(s.vFill), f1(cc), f1(cf), f1(net(cc, cf)), ...side('L'), ...side('R')];
        out.push(note.join('。'));
        prev = s.d;
        return out;
      };
      for (const s of e.stations) {
        rows.push(row(s, s.tags.map((t) => (/^No\.\d+$/.test(t) ? '定点' : t)).join('・'), f2(s.d)));
        const sp = e.spurs.find((x) => s.tags.includes(`SB${x.no}`));
        if (!sp) continue;
        const back = prev;
        prev = null;
        for (const t of sp.stations) rows.push(row(t, '踊り場', ''));
        prev = back;
      }
    }
    const text = '\uFEFF' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
    const tag = fileTag(scope, routes);
    download(text, `sagyodo-navi_${tag}_横断土量_${timeStamp()}.csv`, 'text/csv');
    const v = net(tc, tf);
    toast(`${routes.length} 路線の横断・土量を CSV で出力しました（切土 ${fmt(tc)} m³・盛土 ${fmt(tf)} m³・差引 ${signed(v, 0)} m³〔${ewJudge(v)}〕）。図上の概算です。`);
  }

  /* ------------------------------------------------------------------ *
   * 横断図・土量の画面（Ver.1.37。横断・土量の段階②）
   *  画面下のドックの「横断図・土量 ↗」から開く大きな小窓。上：路線・土量・路面を下げる目安・C、中：縦断図と土積曲線（クリックで測点を選ぶ・足す）、
   *  下：選んだ測点（詳細。左＝測点を選ぶ枠〔位置図／測点の表〕、右＝大きな横断図）／断面一覧（全幅。見えている所だけ描く）。描画は xsview.js（SVG）。
   *  路線を開くたびに、その路線だけ詳しく（横断図の地盤の形・路面を下げる目安つき）計算し、全路線の合計は形を付けずに計算する
   * ------------------------------------------------------------------ */
  const XSV = {
    rid: null,          // 表示中の路線 id
    det: new Map(),     // 路線 id → { e: earthwork の結果（断面の形・路面を下げる目安つき）, C: 計算した変化率, goal: 計算した条件（S.lowGoal） }
    tot: new Map(),     // 路線 id → { cut, fill }（全路線の合計）
    rows: [],           // 表の行 [{ s: 測点, spur: 踊り場の番号（0＝本線）, j: 本線の測点の番号, at: 縦断図の距離, cum, bal: 累加土量（ふだん・路面を下げた場合） }]
    sel: 0,             // 選んでいる行
    tab: 'detail',      // 'detail'（選んだ測点）| 'grid'（断面一覧）
    nav: 'map',         // 詳細の左の枠：'map'（位置図）| 'table'（測点の表）
    adding: false,      // 「＋ 測点を追加」中（縦断図のクリックで測点を足す）
    chart: null,        // 縦断図の距離⇔横位置 { x0, x1, length }
    memo: new Map(),    // 断面一覧の図（行の番号 → SVG）
    memoW: 0,           // memo の札の幅
    ro: null,           // 図の枠の大きさの監視（描き直す）
    plan: new Map(),    // 路線 id → { res: 計算した路線の結果, base: 位置図の等高線・沢筋（Worker の planLines）, box: 求めた範囲, step: 格子 m }
    mapKey: '',         // 位置図に描いた内容（路線・大きさ・表示・等高線。変わったら描き直す）
    mapTf: null,        // 位置図の座標の変換（XSView.plan の tf）
    mapView: null,      // 位置図を動かした表示 { cx, cy, k }（null＝路線の全体。Ver.1.45）
    mapZoom: null,      // 拡大した所の細かい等高線 { rid, res, box, step, base }
    mapSeq: 0,          // 細かい等高線の問い合わせの番号（古い答えを捨てる）
    mapTimer: 0,        // 動かし終わってから細かい等高線を求めるまでの待ち
    mapRaf: 0,          // 動かしている間の描き直し（1コマに1回）
    mapMouse: null,     // 位置図の上のマウスの位置 { clientX, clientY }（枠の外・ドラッグ中は null）
    print: null,        // 印刷の準備 { routes, data: printPrepare の結果 }
  };
  const XS_CARD = { w: 232, h: 176, gap: 10 };   // 断面一覧の札の大きさ px（w は最小の幅。.xs-card の高さと同じ）
  const typeCls = (t) => ({ 全切土: 'ty-cut', 半切半盛: 'ty-half', 全盛土: 'ty-fill', なし: 'ty-none' }[t] || 'ty-skip');
  const tagText = (s) => s.tags.map((t) => (/^No\.\d+$/.test(t) ? '' : t)).filter(Boolean).join('・') || '定点';
  const xsDet = () => XSV.det.get(XSV.rid);
  /** 土量の変化率 C を変える（データ出力の小窓と横断図の画面で共通。ブラウザに覚える） */
  function setCompaction(v) {
    const c = clamp(Number(v) || 0.9, 0.5, 1.5).toFixed(2);
    $('expC').value = $('xsC').value = c;
    try { localStorage.setItem(COMPACT_KEY, c); } catch (e) { /* 保存不可 */ }
  }
  /** 路面を下げる目安の条件を変える（データ出力の小窓と横断図の画面で共通。ブラウザに覚える）。v が 1 未満・空なら、前の土量のまま */
  function setLowGoal(type, v) {
    const n = Math.round(Number(v));
    S.lowGoal = { type: GOAL[type] ? type : 'even', v: n >= 1 ? Math.min(n, 99999) : S.lowGoal.v };
    $('expGoal').value = S.lowGoal.type;
    pressSeg('xsGoal', S.lowGoal.type);
    $('expV').value = $('xsV').value = S.lowGoal.v;
    document.querySelectorAll('[data-surplus]').forEach((el) => { el.hidden = S.lowGoal.type !== 'surplus'; });   // 余らせたい土量の欄と注意
    try { localStorage.setItem(LOW_KEY, JSON.stringify(S.lowGoal)); } catch (e) { /* 保存不可 */ }
  }
  async function openXs() {
    const list = ewRoutes();
    if (!list.length) return;
    if (S.busy || routeQueue.size) { toast('探索中は開けません。終わってからもう一度押してください。', true); return; }
    const sel = selRoute();
    XSV.rid = (sel && sel.result ? sel : list[0]).id;
    XSV.det.clear(); XSV.tot.clear(); XSV.memo.clear();
    for (const [id, v] of XSV.plan) { const r = routeById(id); if (!r || r.result !== v.res) XSV.plan.delete(id); }   // 消した・形が変わった路線の位置図は捨てる
    XSV.tab = 'detail'; XSV.nav = 'map'; XSV.rows = []; XSV.sel = 0; XSV.mapView = XSV.mapZoom = XSV.mapMouse = null;
    setXsAdding(false);
    $('xsRoute').innerHTML = list.map((r) => `<option value="${r.id}">${escapeHtml(r.name)}（${fmt(r.result.stats.length)} m）</option>`).join('');
    $('xsRoute').value = XSV.rid;
    $('xsC').value = compaction().toFixed(2);
    $('xsAddD').value = '';
    $('xsLongSvg').innerHTML = $('xsSec').innerHTML = $('xsTbody').innerHTML = $('xsSecHead').innerHTML = $('xsSecInfo').innerHTML = $('xsStats').innerHTML = $('xsLow').innerHTML = '';
    renderXsTab();
    $('dlgXs').showModal();
    $('dlgXs').focus();   // 開いた直後から ← → で測点を送れるように（そのままだと、先頭の路線のプルダウンにフォーカスが入る）
    if (!XSV.ro) { let q = 0; XSV.ro = new ResizeObserver(() => { if (!q) q = requestAnimationFrame(() => { q = 0; renderXsView(); }); }); }
    for (const id of ['xsLong', 'xsSec', 'xsGrid', 'xsMap']) XSV.ro.observe($(id));   // 縦断図・横断図・断面一覧の枠の大きさが変わったら描き直す（1コマに1回。閉じると外す）
    await loadXs();
    // 全路線の合計（横断図の形は付けずに、まとめて計算）
    if (list.length > 1) {
      renderXsAll();
      try { for (const e of await calcEarthwork(list)) if (!XSV.tot.has(e.key)) XSV.tot.set(e.key, { cut: e.cut, fill: e.fill }); } catch (e) { /* 合計は出さない */ }
      renderXsAll();
    }
  }
  /** 表示中の路線を（必要なら計算して）表示する。keepD：選んでおく測点の距離 */
  async function loadXs(keepD) {
    const r = routeById(XSV.rid), C = compaction(), goal = S.lowGoal, have = XSV.det.get(XSV.rid);
    if (!r || !r.result) return;
    if (!have || have.C !== C || have.goal !== goal) {
      $('xsBusy').hidden = false;
      try {
        const [e] = await calcEarthwork([r], { C, goal, sections: true });
        XSV.det.set(r.id, { e, C, goal });
        XSV.tot.set(r.id, { cut: e.cut, fill: e.fill });
      } catch (err) { toast('横断・土量を計算できませんでした（' + err.message + '）。', true); return; } finally { if (XSV.rid === r.id) $('xsBusy').hidden = true; }
      if (XSV.rid !== r.id || !$('dlgXs').open || C !== compaction() || goal !== S.lowGoal) return;   // 計算の間に路線・C・条件を変えた（あとの呼び出しが描く）か、閉じた
    }
    buildXsRows(keepD);
    renderXs();
    if (!XSV.plan.has(r.id) || XSV.plan.get(r.id).res !== r.result) {   // 位置図の等高線・沢筋は後から（届いたら描き直す）
      planBase(r).then(() => { if (XSV.rid === r.id && $('dlgXs').open) renderXsMap(); }).catch(() => { /* 等高線なしで描く */ });
    }
  }
  /** 測点の並び（本線の測点、スイッチバックの測点の下に踊り場の測点）と累加土量（画面の表・縦断図と印刷で共通） */
  function xsRowsOf(e, C) {
    const b = e.low, rows = [];
    let cum = 0, bc = 0;
    e.stations.forEach((s, j) => {
      cum += ewNet(s.vCut, s.vFill, C);
      if (b) bc += ewNet(b.vc[j], b.vf[j], C);
      rows.push({ s, spur: 0, j, at: s.d, cum, bal: bc });
      e.spurs.forEach((sp, k) => {
        if (!s.tags.includes(`SB${sp.no}`)) return;
        for (const t of sp.stations) { cum += ewNet(t.vCut, t.vFill, C); rows.push({ s: t, spur: sp.no, j, at: s.d, cum, bal: bc }); }
        if (b) bc += ewNet(b.spurs[k].cut, b.spurs[k].fill, C);
      });
    });
    return rows;
  }
  /** 表の行を作り直す（keepD：選んでおく測点の距離） */
  function buildXsRows(keepD) {
    const { e, C } = xsDet(), rows = xsRowsOf(e, C);
    XSV.rows = rows;
    XSV.memo.clear(); XSV.mapKey = '';
    const i = keepD == null ? -1 : rows.findIndex((x) => !x.spur && Math.abs(x.s.d - keepD) < 0.05);
    XSV.sel = i >= 0 ? i : Math.min(XSV.sel, rows.length - 1);
    $('xsTbody').innerHTML = rows.map((x, i) => {
      const s = x.s, del = s.tags.includes('任意') ? `<button class="xs-x" data-del="${s.d}" title="手で足した測点を削除します">✕</button>` : '';
      return `<tr data-i="${i}" class="${x.spur ? 'spur' : ''}${s.skip ? ' skip' : ''}"><td>${x.spur ? `└ +${fmt(s.d, 1)}` : escapeHtml(s.name)}</td><td>${escapeHtml(x.spur ? `SB${x.spur} 踊り場` : tagText(s))}</td>` +
        `<td>${x.spur ? '' : fmt(s.d, 1)}</td><td>${s.skip ? '' : signed(s.center, 2)}</td><td>${s.skip ? '' : fmt(s.cut, 2)}</td><td>${s.skip ? '' : fmt(s.fill, 2)}</td><td>${s.skip ? '' : fillCell(s)}</td>` +
        `<td><span class="xs-type ${typeCls(s.type)}">${s.skip ? '重複' : s.type}</span></td><td>${signed(x.cum)}</td><td>${del}</td></tr>`;
    }).join('');
    $('xsCount').textContent = `（${rows.length}）`;
  }
  /** 測点の表の盛土高（1m 超は橙・2m 超は赤の札。限界勾配を使った所は「1:1」の印） */
  function fillCell(s) {
    if (!s.fillH) return '—';
    const lv = E.fillLevel(s.fillH), t = s.fillOpen ? `${fmt(s.fillH, 1)}〜` : fmt(s.fillH, 2);
    return (s.fillLim ? '<i class="xs-lim">1:1</i>' : '') + (lv ? `<span class="tag ${FILL_CLS[lv]}">${t}</span>` : t);
  }
  /** 路面を下げる目安の文（HTML。画面と印刷で共通）。e＝横断図の地盤の形つきの earthwork の結果 */
  function lowHtml(e, C) {
    const q = e.low, t = q.tally, now = e.tally, X = E.XS, up = q.dz < 0;
    let head;
    if (!q.reach) head = `<b class="low-ng">届きません</b>（${X.LOW_MAX} m ${up ? '上げ' : '下げ'}たとき〔最大〕の値）`;
    else if (lowDz(q) == null) head = { even: 'いまの路面の高さで、切土と盛土が釣り合っています', surplus: `下げなくても、いまの路面の高さで ${fmt(q.v)} m³ 以上余ります`, fill: `下げなくても、盛土高はすべて ${X.FILL_NOTE} m 以内です` }[q.type];
    else {
      // 路面を下げる量を、地盤の横断の傾き（中央値）で「中心を山側へ寄せる」幅に直す（緩い斜面では出さない）
      const hw = e.width / 2, at = (s, d) => s.gr[Math.round((d + e.xsW) / X.GR_STEP)];
      const tans = e.stations.filter((s) => !s.skip).map((s) => Math.abs(at(s, hw) - at(s, -hw)) / (2 * hw)).filter((v) => v === v).sort((a, b) => a - b);
      const tm = tans[tans.length >> 1] || 0, shift = tm > Math.tan(5 * Math.PI / 180) ? Math.abs(q.dz) / tm : 0;
      head = `路面を <b>${fmt(Math.abs(q.dz), 2)} m ${up ? '上げる' : '下げる'}</b>${shift ? `（≒ 中心を${up ? '谷' : '山'}側へ約 ${fmt(shift, 1)} m 寄せる）` : ''}`;
    }
    return `<span>${head}</span><span>切土 <b>${fmt(q.cut)}</b>・盛土 <b>${fmt(q.fill)}</b> m³（差引 ${signed(ewNet(q.cut, q.fill, C), 0)}）</span>` +
      `<span>切土高 ${X.CUT_H} m 超：全 ${fmt(t.n)} か所中 <b${t.cutOver > now.cutOver ? ' class="low-up"' : ''}>${fmt(t.cutOver)} か所</b>${t.cutOver === now.cutOver ? '' : `（いまは ${fmt(now.cutOver)}）`}</span>` +
      `<span>盛土高 最大 <b>${fillText(t.fillMax, t.fillOpen)}</b></span>`;
  }
  function renderXs() {
    const { e, C } = xsDet(), v = ewNet(e.cut, e.fill, C), j = ewJudge(v);
    $('xsStats').innerHTML = `<span>延長 <b>${fmt(e.length)}</b> m</span><span>測点 <b>${XSV.rows.length}</b></span>` +
      `<span class="xs-cut">切土 <b>${fmt(e.cut)}</b> m³</span><span class="xs-fill">盛土 <b>${fmt(e.fill)}</b> m³</span>` +
      `<span>差引 <b>${signed(v, 0)}</b> m³<i class="xs-judge ${j === '残土' ? 'j-out' : j === '不足' ? 'j-short' : 'j-even'}">${j}</i>${infoDot('差引＝切土量 − 盛土量 ÷ C（地山の量に換算）。正＝残土（土が余る）、負＝不足（盛土に使う土が足りない）。踊り場の土量を含みます。')}</span>` +
      `<span>盛土高${fillCount(e.tally)}${infoDot(`数字は測点の数（踊り場を含み、重複は除く）です。\n${FILL_RULE}。\nのり面は、${SLOPE_RULE}。ほかの道に当たる所は、その道がないものとして測った高さです。`)}</span>`;
    $('xsLow').innerHTML = lowHtml(e, C);
    $('xsLowNote').textContent = `${S.lowGoal.type === 'surplus' ? '地山の量。指針は原則、残土を出さない。' : '一様に下げるため、'}起点などのすり付けは別に必要`;
    renderXsAll();
    renderXsView();
  }
  /** 全路線の合計（2路線以上のとき。深緑の帯の中。狭くて切れたときはマウスを重ねると全文） */
  function renderXsAll() {
    const list = ewRoutes();
    let text = '';
    if (list.length > 1 && list.some((r) => !XSV.tot.has(r.id))) text = `全 ${list.length} 路線の合計を計算中…`;
    else if (list.length > 1) {
      let c = 0, f = 0;
      for (const r of list) { const t = XSV.tot.get(r.id); c += t.cut; f += t.fill; }
      const v = ewNet(c, f, compaction());
      text = `全 ${list.length} 路線の合計：切土 ${fmt(c)}・盛土 ${fmt(f)}・差引 ${signed(v, 0)} m³（${ewJudge(v)}）`;
    }
    $('xsAll').textContent = $('xsAll').title = text;
  }
  /** 大きさで変わる所（縦断図・横断図・断面一覧）を描き直す */
  function renderXsView() {
    if (!$('dlgXs').open || !xsDet()) return;
    renderXsLong();
    if (XSV.tab === 'detail') renderXsDetail(); else renderXsGrid();
  }
  function renderXsLong() {
    const r = routeById(XSV.rid), { e } = xsDet(), box = $('xsLong');
    const w = box.clientWidth, h = Math.round(clamp($('dlgXs').clientHeight * 0.21, 160, 200));
    const main = XSV.rows.filter((x) => !x.spur);
    const out = XSView.longChart({ w, h, p: r.result.profile, st: main.map((x) => x.s), cum: main.map((x) => x.cum), bal: lowDz(e.low) == null ? null : main.map((x) => x.bal), sel: XSV.rows[XSV.sel] ? XSV.rows[XSV.sel].at : null });
    $('xsLongSvg').innerHTML = out.svg;
    XSV.chart = out;
  }
  const xsOpts = (compact) => { const { e } = xsDet(); return { hw: e.width / 2, W: e.xsW, step: E.XS.GR_STEP, dz: lowDz(e.low), compact }; };
  function renderXsDetail() {
    const x = XSV.rows[XSV.sel];
    if (!x) return;
    const s = x.s, box = $('xsSec');
    const manual = s.tags.includes('任意');
    const o = xsOpts(false);
    $('xsSecHead').innerHTML = `<b>${escapeHtml(s.name)}</b><span class="xs-tags">${escapeHtml(x.spur ? '踊り場（スイッチバックの行き止まり）' : tagText(s))}</span><span class="xs-type ${typeCls(s.type)}">${s.type}</span>` +
      (o.dz && !s.skip ? `<span class="xs-legbal"><i class="ln ln-dash"></i>路面を下げる目安（${signed(-o.dz, 2)} m）</span>` : '') +
      (manual ? `<button class="btn btn-small" data-del="${s.d}">✕ この測点を削除</button>` : '');
    const side = (q) => {
      if (!q || !q.kind) return 'なし';
      return `${q.kind === 'cut' ? '切土' : '盛土'} 幅 ${fmt(q.e, 2)} m・高さ ${fmt(q.h, 2)} m（1:${q.m}${q.m === E.XS.FILL_LIM ? ' 限界勾配' : ''}）` + (q.clip ? '・ほかの道まで' : !q.reach ? `・${E.XS.REACH} m 以内で地盤に届かない（構造物を検討）` : '');
    };
    const at = ['追加距離', x.spur ? `踊り場 +${fmt(s.d, 1)} m` : `${fmt(s.d, 2)} m`], cum = ['累加土量', `${signed(x.cum)} m³（地山）`];
    const pair = ([k, v, rest]) => `<dt>${k}</dt><dd${rest ? ' class="xs-rest"' : ''}>${v}</dd>`;   // rest：行の残りの幅を使う
    $('xsSecInfo').innerHTML = s.skip ? pair(at) + pair([...cum, true]) + '<div class="xs-sides">分岐点・折り返し・既設路網と重なるため、この横断は数えません</div>' : [
      at, ['地盤高', `${fmt(s.ground, 2)} m`], ['計画路面高', `${fmt(s.road, 2)} m`],
      ['中心の切盛高', `${signed(s.center, 2)} m（${s.center >= 0 ? '切土' : '盛土'}）`], ['切土断面積', `${fmt(s.cut, 2)} m²`], ['盛土断面積', `${fmt(s.fill, 2)} m²`],
      cum, ['区間の土量', s.vCut || s.vFill ? `切土 ${fmt(s.vCut, 1)}・盛土 ${fmt(s.vFill, 1)} m³（前の測点から${s.corr ? '・急な曲線で修正' : ''}）` : '—', true],
    ].map(pair).join('') + `<div class="xs-sides"><div>${pair(['左ののり面', side(s.L)])}</div><div>${pair(['右ののり面', side(s.R)])}</div></div>` +
      `<div class="xs-sides"><div>${pair(['盛土高', !s.fillH ? 'なし' : (([lv, t]) => (lv ? `<span class="tag ${FILL_CLS[lv]}">${t}</span> <span class="fl${lv}">${fillAdvice(s)}</span>` : t))([E.fillLevel(s.fillH), fillText(s.fillH, s.fillOpen)])])}</div></div>`;
    box.innerHTML = XSView.section(s, Object.assign({ w: box.clientWidth, h: box.clientHeight }, o));   // 下の欄を入れてから、残りの大きさで描く
    if (XSV.nav === 'map') { followXsMap(); renderXsMap(); } else markXsRow();
  }
  /** 測点の表：選んでいる行に印を付け、表の中だけをスクロールして見える所へ（上に貼り付く見出しの下に隠れないように） */
  function markXsRow() {
    const box = $('xsTable'), tr = $('xsTbody').rows[XSV.sel], head = box.querySelector('thead').offsetHeight;
    $('xsTbody').querySelectorAll('tr.sel').forEach((q) => q.classList.remove('sel'));
    if (!tr) return;
    tr.classList.add('sel');
    box.scrollTop = clamp(box.scrollTop, tr.offsetTop + tr.offsetHeight - box.clientHeight, tr.offsetTop - head);
  }
  /** 断面一覧の列の数と札の幅（幅いっぱいに並べる） */
  const xsCols = () => { const W = $('xsGrid').clientWidth, { w, gap } = XS_CARD, cols = Math.max(1, Math.floor((W + gap) / (w + gap))); return { cols, w: Math.floor((W + gap) / cols) - gap }; };
  /** 断面一覧：札を格子に並べ、見えている行（と前後1行）だけ描く（数百の断面でも重くならないように） */
  function renderXsGrid() {
    const box = $('xsGrid'), inner = $('xsGridInner'), n = XSV.rows.length, { h, gap } = XS_CARD, { cols, w } = xsCols(), rh = h + gap, nr = Math.ceil(n / cols);
    if (XSV.memoW !== w) { XSV.memo.clear(); XSV.memoW = w; }   // 札の幅が変わったら図を描き直す
    inner.style.height = `${nr * rh}px`;
    const r0 = Math.max(0, Math.floor(box.scrollTop / rh) - 1), r1 = Math.min(nr - 1, Math.ceil((box.scrollTop + box.clientHeight) / rh) + 1);
    let html = '';
    for (let r = r0; r <= r1; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        if (i >= n) break;
        const x = XSV.rows[i], s = x.s;
        if (!XSV.memo.has(i)) XSV.memo.set(i, XSView.section(s, Object.assign({ w: w - 2, h: h - 46 }, xsOpts(true))));
        html += `<div class="xs-card${i === XSV.sel ? ' sel' : ''}" data-i="${i}" style="left:${c * (w + gap)}px;top:${r * rh}px;width:${w}px">` +
          `<div class="xs-card-h"><b>${escapeHtml(s.name)}</b><span class="xs-tags">${escapeHtml(x.spur ? '踊り場' : tagText(s))}</span><span class="xs-type ${typeCls(s.type)}">${s.type}</span></div>` +
          `${XSV.memo.get(i)}<div class="xs-card-f">${s.skip ? '数えない' : `<span>切土 ${fmt(s.cut, 2)}・盛土 ${fmt(s.fill, 2)} m²</span>${E.fillLevel(s.fillH) ? `<span class="tag ${FILL_CLS[E.fillLevel(s.fillH)]}">盛土高 ${s.fillOpen ? `${fmt(s.fillH, 1)}〜` : fmt(s.fillH, 2)}</span>` : ''}`}</div></div>`;
      }
    }
    inner.innerHTML = html;
  }
  /* 位置図（「選んだ測点」の左の枠と、印刷の1ページ目）。等高線・沢筋は Worker の planLines で路線ごとに1回求める */
  const PLAN_CELLS = 500;       // 位置図の等高線を取り直す格子の数（長辺）
  const PLAN_ASPECT = [1.2, 3]; // 位置図の縦横比（横÷縦）の範囲。等高線はこの範囲のどの図でも足りるよう広めに求める
  /** 位置図に描く範囲：路線の外枠＋まわり（長辺の 15%・最低 25m） */
  const planBox = (r) => {
    const [x0, y0, x1, y1] = bboxOf(routeLines(r)), m = Math.max(25, 0.15 * Math.max(x1 - x0, y1 - y0));
    return { x0: x0 - m, y0: y0 - m, x1: x1 + m, y1: y1 + m };
  };
  /** 路線の位置図の等高線・沢筋（覚えておき、路線の形が変わったら求め直す） */
  async function planBase(r) {
    const have = XSV.plan.get(r.id);
    if (have && have.res === r.result) return have.base;
    const b = planBox(r), cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2, w = b.x1 - b.x0, h = b.y1 - b.y0;
    const hx = Math.max(w, h * PLAN_ASPECT[1]) / 2, hy = Math.max(h, w / PLAN_ASPECT[0]) / 2;
    const box = { x0: cx - hx, y0: cy - hy, x1: cx + hx, y1: cy + hy }, base = await call('planLines', { box, cells: PLAN_CELLS });
    XSV.plan.set(r.id, { res: r.result, base, box, step: 2 * Math.max(hx, hy) / PLAN_CELLS });
    return base;
  }
  /** XSView.plan に渡す形（e＝earthwork の結果。測点の位置と、路線の進む向き） */
  function planOpts(r, e, base, w, h, compact) {
    const p = r.result.profile, L = p.dist[p.dist.length - 1];
    const st = e.stations.map((s) => {
      const i = profileIndex(p, Math.max(0, s.d - 2)), j = profileIndex(p, Math.min(L, s.d + 2));
      const dx = p.x[j] - p.x[i], dy = p.y[j] - p.y[i], n = Math.hypot(dx, dy) || 1, m = s.tags.find((t) => /^No\.\d+$/.test(t));
      return { x: s.x, y: s.y, tx: dx / n, ty: dy / n, name: s.name, no: m ? +m.slice(3) : null, end: s.tags.includes('終点') };
    });
    return {
      w, h, box: planBox(r), base, compact, pitch: E.XS.PITCH, st,
      dem: { x0: S.meta.x0, y0: S.meta.y1, x1: S.meta.x1, y1: S.meta.y0 },   // meta の y0 は上端
      nets: netLines(),
      others: S.routes.filter((q) => q !== r && q.result).flatMap(routeLines),
      route: { lines: routeLines(r), color: KIND[r.kind].color },
    };
  }
  /** 位置図の凡例（印刷）：等高線の間隔・沢筋・既設路網・ほかの路線・DEM の範囲外 */
  function planLegend(r, base) {
    const it = [];
    if (base) it.push(`等高線 ${base.interval} m（太線 ${base.interval * 5} m）`, `<i style="background:${XSView.COL.stream}"></i>沢筋`);
    it.push(`<i style="background:${KIND[r.kind].color}"></i>この路線（短い線＝測点）`);
    if (S.routes.some((q) => q !== r && q.result)) it.push(`<i style="background:${XSView.COL.other}"></i>ほかの路線`);
    if (S.networks.length) it.push('<i class="dash net"></i>既設路網');
    it.push('<i class="box"></i>DEM の範囲外');
    return it.join(' ');
  }
  /*
   * 画面の位置図（Ver.1.45 でマウスで動かせるように）。ホイール＝カーソルの所を中心に拡大・縮小、ドラッグ＝移動。
   * 路線から XS_MAP.near 以内では指差しカーソルになり、選ばれる測点に輪と名前の札が出て、動かさずに離すとその測点を選ぶ（Ver.1.46。離れた所では選ばない）。
   * 「⤢ 全体」で路線の全体に戻る。選んだ測点が枠の外に出たら、そこへ寄せる。
   * 拡大・移動のあと XS_MAP.settle 待って、見えている範囲の2倍の等高線を細かく求め直す（XSV.mapZoom）。印刷の位置図は常に全体
   */
  const XS_MAP = { click: 4, near: 12, kMax: 6, settle: 300, pad: 28 };   // クリックとみなす動き px・測点を選べる路線からの近さ px・最大の拡大（1m＝6px）・待ち ms・測点を追う枠の余白 px
  const xsMapView = (tf, w, h) => ({ x0: tf.cx - w / 2 / tf.k, x1: tf.cx + w / 2 / tf.k, y0: tf.cy - h / 2 / tf.k, y1: tf.cy + h / 2 / tf.k });   // 見えている範囲 m
  const boxIn = (a, b) => a.x0 >= b.x0 && a.x1 <= b.x1 && a.y0 >= b.y0 && a.y1 <= b.y1;
  /** 画面の位置図（路線・大きさ・表示・等高線が変わったときだけ描き直し、測点の印は毎回） */
  function renderXsMap() {
    const r = routeById(XSV.rid), box = $('xsMap'), w = box.clientWidth, h = box.clientHeight, pl = XSV.plan.get(r.id), v = XSV.mapView, z = XSV.mapZoom;
    if (!w || !h) return;
    const zoomed = v && z && z.rid === r.id && z.res === r.result && boxIn(xsMapView(v, w, h), z.box) ? z.base : null;
    const base = zoomed || (pl && pl.res === r.result ? pl.base : null), key = `${r.id}:${w}x${h}:${oid(base)}:${v ? `${v.cx},${v.cy},${v.k}` : 'fit'}`;
    if (XSV.mapKey !== key) {
      // keep：文字を置かない所（右上の「⤢ 全体」）
      const out = XSView.plan(Object.assign(planOpts(r, xsDet().e, base, w, h, true), { view: v, keep: [[w - 118, 0, w - 40, 32]] }));
      $('xsMapSvg').innerHTML = out.svg;
      $('xsMapInt').textContent = base ? `等高線 ${base.interval} m` : '';
      XSV.mapTf = out.tf; XSV.mapKey = key;
    }
    renderXsPins();
    $('xsMapFit').disabled = !v;
  }
  /** 位置図の測点の印：選んでいる測点（橙の丸と札）と、マウスの所で選ばれる測点（輪と札。カーソルも指差しに） */
  function renderXsPins() {
    const map = $('xsMap'), hit = XSV.mapMouse ? xsMapHit(XSV.mapMouse) : -1;
    const at = (i) => { const x = XSV.rows[i]; return x ? { x: x.s.x, y: x.s.y, name: x.s.name } : null; };
    map.classList.toggle('pick', hit >= 0);
    $('xsMapPin').innerHTML = XSView.planPins(map.clientWidth, map.clientHeight, XSV.mapTf, at(XSV.sel), hit === XSV.sel ? null : at(hit));
  }
  /** 位置図の上のマウスの所：枠の左上からの px（mx, my）と、平面直角座標（x, y） */
  function xsMapAt(ev) {
    const map = $('xsMap'), b = map.getBoundingClientRect(), tf = XSV.mapTf, mx = ev.clientX - b.left - map.clientLeft, my = ev.clientY - b.top - map.clientTop;
    return { mx, my, x: tf.cx + (mx - tf.ox) / tf.k, y: tf.cy - (my - tf.oy) / tf.k };
  }
  /** マウスの所で選ばれる測点の行：路線から XS_MAP.near 以内なら、いちばん近い路線の点の最寄りの測点。離れていれば -1 */
  function xsMapHit(ev) {
    const r = routeById(XSV.rid);
    if (!XSV.mapTf || !r || !r.result) return -1;
    const { x, y } = xsMapAt(ev), p = r.result.profile;
    let best = -1, bd = (XS_MAP.near / XSV.mapTf.k) ** 2;
    for (let i = 0; i < p.dist.length; i++) { const d = (p.x[i] - x) ** 2 + (p.y[i] - y) ** 2; if (d <= bd) { bd = d; best = i; } }
    return best < 0 ? -1 : xsNearest(p.dist[best]);
  }
  /** 位置図の表示を変える（v＝{ cx, cy, k }、null＝全体）。描き直しは1コマに1回 */
  function setXsMapView(v) {
    XSV.mapView = v;
    cancelAnimationFrame(XSV.mapRaf);
    XSV.mapRaf = requestAnimationFrame(() => { if ($('dlgXs').open && xsDet()) renderXsMap(); });
    queueXsRefine();
  }
  function queueXsRefine() {
    clearTimeout(XSV.mapTimer);
    if (XSV.mapView) XSV.mapTimer = setTimeout(refineXsMap, XS_MAP.settle);
  }
  /** 選んだ測点が位置図の枠の外（余白の内側）にあれば、そこを真ん中にする（拡大はそのまま） */
  function followXsMap() {
    const v = XSV.mapView, x = XSV.rows[XSV.sel], box = $('xsMap'), w = box.clientWidth, h = box.clientHeight, p = XS_MAP.pad;
    if (!v || !x || !w) return;
    const sx = w / 2 + (x.s.x - v.cx) * v.k, sy = h / 2 - (x.s.y - v.cy) * v.k;
    if (sx < p || sx > w - p || sy < p || sy > h - p) { XSV.mapView = { cx: x.s.x, cy: x.s.y, k: v.k }; queueXsRefine(); }
  }
  /** 拡大した所の等高線を細かく求め直す（見えている範囲の2倍。今ある等高線で足りれば求めない） */
  async function refineXsMap() {
    const v = XSV.mapView, r = routeById(XSV.rid), box = $('xsMap'), w = box.clientWidth, h = box.clientHeight;
    if (!v || !r || !r.result || !$('dlgXs').open || !w) return;
    const vb = xsMapView(v, w, h), vw = vb.x1 - vb.x0, vh = vb.y1 - vb.y0, need = 2 * Math.max(vw, vh) / PLAN_CELLS;
    const fine = (q) => q && q.res === r.result && boxIn(vb, q.box) && q.step <= need * 1.5;
    if (fine(XSV.plan.get(r.id)) || (XSV.mapZoom && XSV.mapZoom.rid === r.id && fine(XSV.mapZoom))) return;
    const req = { x0: vb.x0 - vw / 2, x1: vb.x1 + vw / 2, y0: vb.y0 - vh / 2, y1: vb.y1 + vh / 2 }, seq = ++XSV.mapSeq;
    try {
      const base = await call('planLines', { box: req, cells: PLAN_CELLS });
      if (seq !== XSV.mapSeq || XSV.rid !== r.id || !$('dlgXs').open) return;
      XSV.mapZoom = { rid: r.id, res: r.result, box: req, step: need, base };
      renderXsMap();
    } catch (e) { /* 今の等高線のまま */ }
  }
  /** 全体の切り替え（XSV.tab：選んだ測点／断面一覧）と、詳細の左の枠（XSV.nav：位置図／測点の表）を画面に反映する */
  function renderXsTab() {
    document.querySelectorAll('#dlgXs .xs-tab').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.xtab === XSV.tab)));
    $('xsDetail').hidden = XSV.tab !== 'detail';
    $('xsGrid').hidden = XSV.tab !== 'grid';
    pressSeg('xsNav', XSV.nav);
    $('xsMap').hidden = $('xsMapH').hidden = XSV.nav !== 'map';
    $('xsTable').hidden = $('xsTableH').hidden = XSV.nav !== 'table';
  }
  /** 測点（行 i）を選ぶ。tab・nav を渡すと、画面も切り替える */
  function selectXs(i, tab = XSV.tab, nav = XSV.nav) {
    if (!XSV.rows.length) return;
    Object.assign(XSV, { sel: clamp(i, 0, XSV.rows.length - 1), tab, nav });
    renderXsTab();
    if (tab === 'grid') {   // 選んだ札が見えるようにスクロールする
      const box = $('xsGrid'), top = Math.floor(XSV.sel / xsCols().cols) * (XS_CARD.h + XS_CARD.gap);
      if (top < box.scrollTop || top + XS_CARD.h > box.scrollTop + box.clientHeight) box.scrollTop = top - XS_CARD.gap;
    }
    renderXsView();
  }
  function setXsAdding(on) {
    XSV.adding = on;
    $('xsAddMode').setAttribute('aria-pressed', String(on));
    $('xsLong').classList.toggle('adding', on);
  }
  /** 起点から d m に最も近い本線の測点の行 */
  const xsNearest = (d) => { let b = -1; XSV.rows.forEach((q, i) => { if (!q.spur && (b < 0 || Math.abs(q.s.d - d) < Math.abs(XSV.rows[b].s.d - d))) b = i; }); return b; };
  /** 縦断図の横位置 → 起点からの距離 */
  const xsDistAt = (clientX) => { const c = XSV.chart, r = $('xsLong').getBoundingClientRect(); return clamp((clientX - r.left - c.x0) / (c.x1 - c.x0), 0, 1) * c.length; };
  /** 手で足した測点を増やす・消す（路線の xsExtra。プロジェクトに保存し、「元に戻す」で戻せる） */
  async function addXsStation(d) {
    const r = routeById(XSV.rid), { e } = xsDet();
    d = Math.round(d * 10) / 10;
    if (!(d > 0 && d < e.length)) { toast(`起点から 0〜${fmt(e.length, 1)} m の間の距離を入れてください。`, true); return; }
    const near = XSV.rows.findIndex((x) => !x.spur && Math.abs(x.s.d - d) < 0.05);
    if (near >= 0) { selectXs(near, 'detail'); toast(`${XSV.rows[near].s.name} にはもう測点があります。`); return; }
    remember('横断の測点の追加');
    r.xsExtra = [...(r.xsExtra || []), d].sort((a, b) => a - b);
    XSV.det.delete(r.id);
    XSV.tab = 'detail'; renderXsTab();
    await loadXs(d);
    const x = XSV.rows[XSV.sel];
    toast(`${x ? x.s.name + ' に' : ''}測点を追加しました（プロジェクトの保存ファイルにも入ります）。`);
  }
  async function removeXsStation(d) {
    const r = routeById(XSV.rid);
    remember('横断の測点の削除');
    r.xsExtra = (r.xsExtra || []).filter((x) => Math.abs(x - d) > 0.05);
    XSV.det.delete(r.id);
    await loadXs(d);
    toast('手で足した測点を削除しました。');
  }
  function bindXs() {
    const dlg = $('dlgXs');
    $('btnXs').onclick = openXs;
    $('xsLowTip').title = $('expLowTip').title = LOW_NOTE;
    $('xsClose').onclick = () => dlg.close();
    dlg.addEventListener('close', () => { setXsAdding(false); $('xsTip').hidden = $('xsCursor').hidden = true; if (XSV.ro) XSV.ro.disconnect(); });
    // Esc：測点を足すモードの間は、モードだけやめる（小窓は閉じない）
    dlg.addEventListener('cancel', (e) => { if (XSV.adding) { e.preventDefault(); setXsAdding(false); } });
    $('xsRoute').onchange = () => { XSV.rid = +$('xsRoute').value; XSV.sel = 0; XSV.mapView = XSV.mapZoom = null; $('xsGrid').scrollTop = 0; dlg.focus(); loadXs(); };   // フォーカスを外す：続けて ← → を押したとき、路線ではなく測点が動くように
    $('xsC').onchange = () => { const x = XSV.rows[XSV.sel]; setCompaction($('xsC').value); loadXs(x && !x.spur ? x.s.d : null); };
    const relow = (type, v) => { const x = XSV.rows[XSV.sel]; setLowGoal(type, v); loadXs(x && !x.spur ? x.s.d : null); };
    $('xsGoal').querySelectorAll('button').forEach((b) => { b.onclick = () => relow(b.dataset.k, $('xsV').value); });
    $('xsV').onchange = () => relow('surplus', $('xsV').value);
    $('xsCsv').onclick = () => exportEarthwork([routeById(XSV.rid)], 'sel');
    $('xsPrint').onclick = () => openPrint([routeById(XSV.rid)]);
    $('dlgPrint').addEventListener('close', () => { if ($('dlgPrint').returnValue === 'print') doPrint(); XSV.print = null; });
    $('xsAddMode').onclick = () => setXsAdding(!XSV.adding);
    const addTyped = () => { const v = parseFloat($('xsAddD').value); if (v === v) addXsStation(v); else toast('起点からの距離（m）を入れてください。', true); };
    $('xsAddBtn').onclick = addTyped;
    $('xsAddD').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); addTyped(); } };
    dlg.querySelectorAll('.xs-tab').forEach((b) => { b.onclick = () => selectXs(XSV.sel, b.dataset.xtab); });
    $('xsNav').querySelectorAll('button').forEach((b) => { b.onclick = () => selectXs(XSV.sel, 'detail', b.dataset.k); });
    // 縦断図：マウスの所の距離・高さ・累加土量を出し、クリックで最寄りの測点を選ぶ（測点を足すモードではその地点に足す）
    const long = $('xsLong');
    long.addEventListener('mousemove', (ev) => {
      if (!XSV.chart || !xsDet()) return;
      const d = xsDistAt(ev.clientX), c = XSV.chart, x = c.x0 + (c.x1 - c.x0) * d / c.length, p = routeById(XSV.rid).result.profile, i = profileIndex(p, d);
      const near = XSV.rows[xsNearest(d)];
      $('xsCursor').style.left = `${x}px`; $('xsCursor').hidden = false;
      const tip = $('xsTip');
      tip.innerHTML = `${fmt(d, 1)} m　地盤 ${fmt(p.elev[i], 1)} m・路面 ${fmt(p.road[i], 1)} m<br>${XSV.adding ? 'クリックでここに測点を追加' : `クリックで ${escapeHtml(near.s.name)} を表示`}`;
      tip.hidden = false;
      tip.style.left = `${clamp(x + 10, 0, long.clientWidth - tip.offsetWidth)}px`;
    });
    long.addEventListener('mouseleave', () => { $('xsTip').hidden = $('xsCursor').hidden = true; });
    long.addEventListener('click', (ev) => {
      if (!XSV.chart || !xsDet()) return;
      const d = xsDistAt(ev.clientX);
      if (XSV.adding) { setXsAdding(false); addXsStation(d); return; }
      selectXs(xsNearest(d));
    });
    $('xsTbody').addEventListener('click', (ev) => {
      const del = ev.target.closest('[data-del]');
      if (del) { removeXsStation(+del.dataset.del); return; }
      const tr = ev.target.closest('tr[data-i]');
      if (tr) selectXs(+tr.dataset.i);   // 表はそのまま、右の横断図がその測点に変わる
    });
    $('xsSecHead').addEventListener('click', (ev) => { const del = ev.target.closest('[data-del]'); if (del) removeXsStation(+del.dataset.del); });
    $('xsGrid').addEventListener('click', (ev) => { const c = ev.target.closest('.xs-card'); if (c) selectXs(+c.dataset.i, 'detail', 'map'); });   // 詳細へ：左に位置図、右にその測点の横断図
    // 位置図：ドラッグで移動・ホイールで拡大縮小（路線の近くで動かさずに離したら、その測点を選ぶ）。「⤢ 全体」で路線の全体に戻る
    const map = $('xsMap');
    let drag = null;
    const hover = (ev) => { XSV.mapMouse = ev && ev.pointerType !== 'touch' && !ev.target.closest('button') ? { clientX: ev.clientX, clientY: ev.clientY } : null; if (XSV.mapTf) renderXsPins(); };
    map.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || !XSV.mapTf || ev.target.closest('button')) return;
      drag = { x: ev.clientX, y: ev.clientY, tf: XSV.mapTf, moved: false };
      map.setPointerCapture(ev.pointerId);
    });
    map.addEventListener('pointermove', (ev) => {
      if (!drag) { hover(ev); return; }
      const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y, tf = drag.tf;
      if (!drag.moved && Math.hypot(dx, dy) < XS_MAP.click) return;
      drag.moved = true;
      XSV.mapMouse = null;
      map.classList.add('dragging');
      setXsMapView({ k: tf.k, cx: tf.cx - dx / tf.k, cy: tf.cy + dy / tf.k });
    });
    const endDrag = (up) => (ev) => {
      if (!drag) return;
      const hit = up && !drag.moved ? xsMapHit(ev) : -1;
      drag = null;
      map.classList.remove('dragging');
      if (hit >= 0) selectXs(hit);
      hover(up ? ev : null);
    };
    map.addEventListener('pointerup', endDrag(true));
    map.addEventListener('pointercancel', endDrag(false));
    map.addEventListener('pointerleave', () => { if (!drag) hover(null); });
    map.addEventListener('wheel', (ev) => {
      const tf = XSV.mapTf, r = routeById(XSV.rid);
      if (!tf || !r || !r.result) return;
      ev.preventDefault();
      const { mx, my, x, y } = xsMapAt(ev);
      const fit = XSView.planFit(map.clientWidth, map.clientHeight, planBox(r), true), dy = ev.deltaMode === 1 ? ev.deltaY * 16 : ev.deltaY;
      const k = clamp(tf.k * Math.exp(-dy * 0.002), fit.k, Math.max(fit.k, XS_MAP.kMax));
      if (k <= fit.k * 1.001) { setXsMapView(null); return; }   // いちばん縮めたら全体の表示に戻す
      setXsMapView({ k, cx: x - (mx - tf.ox) / k, cy: y + (my - tf.oy) / k });   // カーソルの所の地点を動かさない
    }, { passive: false });
    $('xsMapFit').onclick = () => setXsMapView(null);
    let gridRaf = 0;
    $('xsGrid').addEventListener('scroll', () => { cancelAnimationFrame(gridRaf); gridRaf = requestAnimationFrame(renderXsGrid); });
    // ← → ↑ ↓：前後の測点。押せなくなったボタン・消えたボタンからフォーカスが外れても効くよう document で受ける（文字を入れる欄・プルダウンと、印刷の小窓では使わない）
    document.addEventListener('keydown', (e) => {
      if (!dlg.open || $('dlgPrint').open || !XSV.rows.length || e.altKey || e.ctrlKey || e.metaKey || e.target.matches('input, select, textarea')) return;
      const k = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
      if (k) { e.preventDefault(); selectXs(XSV.sel + k); }
    });
  }

  /* ------------------------------------------------------------------ *
   * 横断図・土量の印刷・PDF（Ver.1.38。横断・土量の段階③）
   *  A4 縦の印刷用の文書を作り、見えない iframe で印刷する（印刷の画面で「PDF に保存」を選べば PDF になる）。
   *  路線ごとに、1ページ目に集計・路面を下げる目安・位置図・縦断図と土積曲線・注記、続くページに測点ごとの横断図を縮尺どおりに並べる
   *  （CSS の 1px は印刷で 1/96 インチなので、1/100 なら 1m＝37.8px）。2路線以上はその前に表紙（全路線の集計と各路線のページ）
   * ------------------------------------------------------------------ */
  const PX_MM = 96 / 25.4;   // 印刷の 1mm の px
  const PAGE = { w: 210, h: 297, m: 10, head: 30, foot: 30 };   // A4 縦（mm）・余白（mm）・見出しと脚注の高さ（px）
  const PAGE_IW = Math.floor((PAGE.w - 2 * PAGE.m) * PX_MM);                                // 中身の幅 px
  const PAGE_BODY = Math.floor((PAGE.h - 2 * PAGE.m) * PX_MM) - PAGE.head - PAGE.foot - 8;  // 中身の高さ px（見出し・脚注を除く）
  const CELL = { head: 18, foot: 16, gx: 16, gy: 12, minW: 226 };   // 横断図の札：上の名前・下の数値の高さ、札の間隔、最小の幅（px）
  const COVER_ROWS = 36;     // 表紙の路線の表の、1ページの行数
  const PRINT_NOTE = '図上の概算です（DEM と図上の線形から計算）。測量に基づく設計・積算の数量に代わるものではありません。';
  /** 印刷する路線の計算（横断図の地盤の形・路面を下げる目安つき）と位置図の等高線を用意する。onStep(i, n)：進み具合 */
  async function printPrepare(routes, onStep) {
    const C = compaction(), goal = S.lowGoal, have = routes.map((r) => { const d = XSV.det.get(r.id); return d && d.C === C && d.goal === goal ? d.e : null; });
    const need = routes.filter((r, i) => !have[i]);
    const byKey = new Map((need.length ? await calcEarthwork(need, { C, goal, sections: true }) : []).map((e) => [e.key, e]));
    const items = [];
    for (const [i, r] of routes.entries()) {
      onStep(i, routes.length);
      const e = have[i] || byKey.get(r.id);
      items.push({ r, e, rows: xsRowsOf(e, C), base: await planBase(r) });
    }
    return { C, goal, items };
  }
  /** 横断図を縮尺どおりに A4 のページへ詰める（測点の順に、左から右・上から下。行は左右の中央に）→ ページごとの札の配置 */
  function xsPagesOf(it, scale) {
    const o = { hw: it.e.width / 2, W: it.e.xsW, step: E.XS.GR_STEP, dz: lowDz(it.e.low), k: 1000 / scale * PX_MM, maxW: PAGE_IW, maxH: PAGE_BODY - CELL.head - CELL.foot, area: false };
    const lines = [];
    let cur = null;
    for (const x of it.rows) {
      const f = XSView.sectionFrame(x.s, o), c = { x: 0, w: Math.max(f.w, CELL.minW), h: CELL.head + f.h + CELL.foot, row: x, o };
      if (!cur || cur.w + CELL.gx + c.w > PAGE_IW) { cur = { cells: [], w: -CELL.gx, h: 0 }; lines.push(cur); }
      c.x = cur.w + CELL.gx; cur.w = c.x + c.w; cur.h = Math.max(cur.h, c.h); cur.cells.push(c);
    }
    const pages = [];
    let pg = null, y = 0;
    for (const l of lines) {
      if (!pg || y + l.h > PAGE_BODY) { pg = []; pages.push(pg); y = 0; }
      for (const c of l.cells) { c.x += (PAGE_IW - l.w) / 2; c.y = y; pg.push(c); }
      y += l.h + CELL.gy;
    }
    return pages;
  }
  /** 印刷の段取り：表紙・路線ごとの1ページ目と横断図のページ（ページ数を数える・文書を作るのに使う） */
  function printPlan(data, scale) {
    const n = data.items.length, cover = n > 1 ? Math.ceil(n / COVER_ROWS) : 0;
    let page = cover;
    const routes = data.items.map((it) => { const pages = xsPagesOf(it, scale), start = page + 1; page += 1 + pages.length; return { it, pages, start }; });
    return { cover, routes, total: page };
  }
  /** 印刷用の文書（HTML）。1ページは section.page */
  function printHtml(data, scale) {
    const plan = printPlan(data, scale), total = plan.total, ver = $('brandVer').textContent, made = new Date().toLocaleString('ja-JP');
    const sc = `縮尺 1/${scale}（A4 縦）`;
    const page = (no, title, body, scaleText = '') => `<section class="page"><header class="ph"><span class="pt">${title}</span><span>${scaleText}</span><span>${no} / ${total} ページ</span></header>` +
      `<div class="pb">${body}</div><footer class="pf"><span>${PRINT_NOTE}${DISCLAIMER}。</span><span class="pv">作業道NAVI ${escapeHtml(ver)}<br>${made} 作成</span></footer></section>`;
    const judgeCls = (j) => (j === '残土' ? 'j-out' : j === '不足' ? 'j-short' : 'j-even');
    const out = [];
    // 表紙（2路線以上）：全路線の集計と、各路線の1ページ目のページ番号
    if (plan.cover) {
      let tc = 0, tf = 0, tl = 0;
      for (const { it } of plan.routes) { tc += it.e.cut; tf += it.e.fill; tl += it.e.length; }
      const tv = ewNet(tc, tf, data.C), tj = ewJudge(tv);
      for (let k = 0; k < plan.cover; k++) {
        const rows = plan.routes.slice(k * COVER_ROWS, (k + 1) * COVER_ROWS).map(({ it, start }) => {
          const v = ewNet(it.e.cut, it.e.fill, data.C), q = it.e.low;
          return `<tr><td>${escapeHtml(it.r.name)}</td><td>${KIND[it.r.kind].label}</td><td>${fmt(it.e.length)}</td><td>${fmt(it.e.cut)}</td><td>${fmt(it.e.fill)}</td><td>${signed(v, 0)}</td><td>${ewJudge(v)}</td><td>${it.e.tally.fillOver || '—'}</td><td>${q.reach ? fmt(q.dz, 2) : '届かない'}</td><td>${start}</td></tr>`;
        }).join('');
        out.push(page(k + 1, `横断図・土量（概算）　全 ${plan.routes.length} 路線`, (k ? '' : `<h1>横断図・土量（概算）<span>全 ${plan.routes.length} 路線</span></h1>` +
          `<p class="tot">延長 計 <b>${fmt(tl)}</b> m　切土 <b>${fmt(tc)}</b> m³　盛土 <b>${fmt(tf)}</b> m³　差引（地山換算） <b>${signed(tv, 0)}</b> m³ <i class="jd ${judgeCls(tj)}">${tj}</i>　土量の変化率 C ${data.C.toFixed(2)}</p>` +
          `<p class="tot">路面を下げる目安の条件：<b>${goalText(data.goal)}</b>（${LOW_LEVEL}）</p>`) +
          `<table class="tbl"><thead><tr><th>路線</th><th>種類</th><th>延長 m</th><th>切土 m³</th><th>盛土 m³</th><th>差引 m³</th><th>判定</th><th>盛土高2m超</th><th>路面の下げ m</th><th>ページ</th></tr></thead><tbody>${rows}</tbody></table>`, sc));
      }
    }
    for (const { it, pages, start } of plan.routes) {
      const { r, e, rows } = it, v = ewNet(e.cut, e.fill, data.C), j = ewJudge(v), name = escapeHtml(r.name);
      // 1ページ目：集計・路面を下げる目安・位置図・縦断図と土積曲線・注記
      const mapH = 345, longH = 215, main = rows.filter((x) => !x.spur);
      const map = XSView.plan(planOpts(r, e, it.base, PAGE_IW, mapH, false)).svg;
      const long = XSView.longChart({ w: PAGE_IW, h: longH, p: r.result.profile, st: main.map((x) => x.s), cum: main.map((x) => x.cum), bal: lowDz(e.low) == null ? null : main.map((x) => x.bal), sel: null }).svg;
      const cells = [['延長', `${fmt(e.length, 1)} m`], ['幅員', `${fmt(e.width, 1)} m`], ['測点', `${rows.length}`], ['切土量', `${fmt(e.cut)} m³`], ['盛土量', `${fmt(e.fill)} m³`],
        ['差引（地山換算）', `${signed(v, 0)} m³ <i class="jd ${judgeCls(j)}">${j}</i>`], ['土量の変化率 C', data.C.toFixed(2)], ['推定カーブ', `${e.curves.length}`], ['スイッチバック', `${e.spurs.length}`], ['盛土高（測点の数）', fillCount(e.tally)]];
      out.push(page(start, `横断図・土量（概算）　${name}`, `<h1>横断図・土量（概算）<span>${name}</span></h1>` +
        `<table class="sum"><tr>${cells.map(([k]) => `<th>${k}</th>`).join('')}</tr><tr>${cells.map(([, x]) => `<td>${x}</td>`).join('')}</tr></table>` +
        `<p class="bal"><span>路面を下げる目安〔${goalText(data.goal)}〕</span>${lowHtml(e, data.C)}</p>` +
        `<h2>位置図 <span class="leg">${planLegend(r, it.base)}</span></h2><div class="fig">${map}</div>` +
        `<h2>縦断図・土積曲線 <span class="leg"><i style="background:#9aa39e"></i>地盤 <i style="background:#2e7d4f"></i>計画路面 <i style="background:#8a5420"></i>累加土量（地山換算。0 より上＝残土側・下＝不足側） <i class="dash"></i>路面を下げた場合</span></h2><div class="fig">${long}</div>` +
        `<div class="notes"><p><b>計算の方法</b>　${EW_METHOD}</p><p><b>縦断計画</b>　${EW_PLAN}</p><p><b>盛土高</b>　${FILL_RULE}。</p>` +
        `<p><b>路面を下げる目安</b>　${LOW_NOTE_SHORT}。${data.goal.type === 'surplus' ? LOW_SURPLUS + '。' : ''}</p>` +
        `<p><b>横断図</b>　次のページから、測点ごとの横断図を${sc.replace('（A4 縦）', '')}で並べます（左が路線の進む向きに見て左。切土＝土色・盛土＝茶色、青緑の点線＝路面を下げた場合。盛土高が 1m を超えるのり面は橙、2m を超えるのり面は赤）。印刷の倍率は 100% のままにしてください。</p></div>`, sc));
      // 横断図のページ
      pages.forEach((pg, k) => {
        const body = pg.map((c) => {
          const s = c.row.s, tags = c.row.spur ? '踊り場' : tagText(s);
          const foot = s.skip ? '重複（数えない）' : `切土 ${fmt(s.cut, 2)}・盛土 ${fmt(s.fill, 2)} m²　中心 ${signed(s.center, 2)} m`;
          return `<div class="cell" style="left:${Math.round(c.x)}px;top:${Math.round(c.y)}px;width:${Math.round(c.w)}px"><div class="ch"><b>${escapeHtml(s.name)}</b> ${escapeHtml(tags)} <span class="ty ${typeCls(s.type)}">${s.type}</span></div>` +
            `${XSView.section(s, c.o)}<div class="cf">${foot}</div></div>`;
        }).join('');
        out.push(page(start + 1 + k, `横断図　${name}（延長 ${fmt(e.length)} m）`, body, sc));
      });
    }
    return `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><title>横断図・土量</title><style>${PRINT_CSS}</style></head><body>${out.join('')}</body></html>`;
  }
  /** 印刷用の文書の見た目（xs-* の色は画面の CSS と同じ。SVG の文字の大きさは px＝1/96 インチ） */
  const PRINT_CSS = `@page { size: A4 portrait; margin: 0; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body { font-family: ${FONT}; line-height: 1.5; color: #1f2a24; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.page { width: ${PAGE.w}mm; height: ${PAGE.h}mm; padding: ${PAGE.m}mm; position: relative; overflow: hidden; break-after: page; }
.page:last-child { break-after: auto; }
.ph { height: ${PAGE.head}px; display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; padding-bottom: 5px; border-bottom: 1.5px solid #2f6b4f; font-size: 11px; color: #3b4741; }
.ph .pt { font-size: 13px; font-weight: 700; color: #1f4d36; }
.pb { position: relative; height: ${PAGE_BODY}px; margin-top: 8px; }
.pf { position: absolute; left: ${PAGE.m}mm; right: ${PAGE.m}mm; bottom: ${PAGE.m}mm; height: ${PAGE.foot}px; display: flex; justify-content: space-between; gap: 16px; padding-top: 4px; border-top: 1px solid #c9d3cd; font-size: 8.5px; line-height: 1.4; color: #5b665f; }
.pf .pv { text-align: right; white-space: nowrap; }
h1 { margin: 0 0 8px; font-size: 18px; color: #1f4d36; } h1 span { margin-left: 12px; font-size: 14px; color: #1f2a24; }
h2 { margin: 10px 0 4px; font-size: 12.5px; color: #1f4d36; }
.leg { margin-left: 10px; font-size: 10px; font-weight: 400; color: #3b4741; } .leg i { display: inline-block; width: 16px; height: 2.5px; margin: 0 3px 2px 8px; vertical-align: middle; }
.leg i.dash { background: repeating-linear-gradient(90deg, #1f7a8c 0 5px, transparent 5px 8px); } .leg i.net { background: repeating-linear-gradient(90deg, ${XSView.COL.net} 0 5px, transparent 5px 8px); }
.leg i.box { width: 12px; height: 9px; background: #e3e6e3; border: 1px solid #c9d3cd; }
table { border-collapse: collapse; font-variant-numeric: tabular-nums; }
table.sum { width: 100%; font-size: 11px; } .sum th { background: #eef4f0; font-weight: 600; color: #3b4741; } .sum th, .sum td { border: 1px solid #c9d3cd; padding: 4px 3px; text-align: center; white-space: nowrap; }
table.tbl { width: 100%; font-size: 10.5px; margin-top: 8px; } .tbl th { background: #eef4f0; } .tbl th, .tbl td { border: 1px solid #c9d3cd; padding: 3px 6px; text-align: right; white-space: nowrap; } .tbl td:nth-child(-n+2), .tbl th:nth-child(-n+2) { text-align: left; }
.tot { font-size: 12px; margin: 0 0 4px; }
.bal span { display: inline-block; margin-right: 14px; } .bal .low-ng { color: #a51140; } .bal .low-up { color: #a04e00; }
.tag { font-size: 10px; font-weight: 700; padding: 0 6px; border-radius: 9px; margin: 0 2px; } .tag.ok { background: #d3f9d8; } .tag.warn { background: #fff0d4; color: #8a4b00; } .tag.ng { background: #ffe0e8; color: #a51140; }
.bal { margin: 8px 0 0; padding: 5px 10px; font-size: 11.5px; background: #e7f3f5; border-left: 3px solid #1f7a8c; color: #134e5a; }
.fig { border: 1px solid #c9d3cd; } .fig svg { display: block; }
.notes { margin-top: 8px; font-size: 8.5px; line-height: 1.45; color: #3b4741; } .notes p { margin: 0 0 2px; }
.jd { font-style: normal; font-size: 10px; padding: 0 6px; border-radius: 9px; } .j-out { background: #fbe6cc; } .j-short { background: #dcebf6; } .j-even { background: #e3f1e8; }
.cell { position: absolute; } .cell svg { display: block; margin: 0 auto; }
.ch { height: ${CELL.head}px; font-size: 11px; white-space: nowrap; overflow: hidden; } .ch b { font-size: 12px; }
.cf { height: ${CELL.foot}px; font-size: 10px; white-space: nowrap; text-align: center; color: #3b4741; }
.ty { font-size: 9.5px; padding: 0 5px; border-radius: 8px; background: #eceeed; }
.ty-cut { background: #f6dcb8; } .ty-half { background: #f8ead6; } .ty-fill { background: #e6d6c2; } .ty-skip { color: #7a847f; }
.xs-svg .xs-ax { font-size: 10px; fill: #5f6a64; } .xs-svg .xs-lb { font-size: 10.5px; fill: #3b4741; } .xs-svg .xs-area { font-size: 11.5px; font-weight: 700; fill: #3b2a14; }
.xs-svg .xs-cz { font-size: 9px; fill: #8a6f4a; } .xs-svg .xs-ps { font-size: 10px; font-weight: 600; fill: #3b4741; }
.xs-svg .xs-nt { font-size: 10.5px; font-weight: 700; fill: #c92a2a; } .xs-svg .xs-sb { font-size: 10.5px; font-weight: 700; fill: #1f2a24; }
.xs-svg .xs-halo, .xs-svg .xs-area { paint-order: stroke; stroke: #fff; stroke-width: 3px; stroke-linejoin: round; }`;
  /** 印刷の小窓を開く（routes：印刷する路線）。開いてから計算し、縮尺ごとのページ数を出す */
  async function openPrint(list) {
    const routes = ewRoutes().filter((r) => list.includes(r));   // 数える順（幹線 → 支線 → 支線（自動））
    if (!routes.length) return;
    const job = { routes, data: null };
    XSV.print = job;
    $('prtTarget').textContent = routes.length > 1 ? `全 ${routes.length} 路線` : `${routes[0].name}（${fmt(routes[0].result.stats.length)} m）`;
    $('prtN100').textContent = $('prtN200').textContent = '';
    $('prtState').textContent = '準備中…';
    $('prtGo').disabled = true;
    $('dlgPrint').returnValue = '';
    $('dlgPrint').showModal();
    try {
      job.data = await printPrepare(routes, (i, n) => { if (n > 1) $('prtState').textContent = `準備中…（${i + 1} / ${n} 路線）`; });
    } catch (err) {
      if (XSV.print === job) { $('dlgPrint').close(); toast('印刷の準備ができませんでした（' + err.message + '）。', true); }
      return;
    }
    if (XSV.print !== job || !$('dlgPrint').open) return;   // 準備の間に閉じた
    for (const sc of [100, 200]) $(`prtN${sc}`).textContent = `（${printPlan(job.data, sc).total} ページ）`;
    $('prtState').textContent = '';
    $('prtGo').disabled = false;
  }
  /** 印刷用の文書を見えない iframe に入れて印刷する（印刷の画面で PDF にも保存できる） */
  function doPrint() {
    const job = XSV.print, scale = +radioValue('prtScale');
    if (!job || !job.data) return;
    const n = printPlan(job.data, scale).total;
    if (n > 100 && !confirm(`${n} ページになります。印刷の準備に時間がかかることがあります。続けますか？`)) return;
    const html = printHtml(job.data, scale);
    if (window.__navi) window.__navi.printHtml = html;   // 試験用（#debug）
    const old = $('printFrame');
    if (old) old.remove();
    const f = document.createElement('iframe');
    f.id = 'printFrame';
    f.setAttribute('aria-hidden', 'true');
    f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
    f.onload = async () => {
      const w = f.contentWindow;
      try { await w.document.fonts.ready; } catch (e) { /* フォントの読込を待てなくても印刷する */ }
      w.addEventListener('afterprint', () => setTimeout(() => f.remove(), 500));
      w.focus();
      w.print();
    };
    f.srcdoc = html;
    document.body.append(f);
    toast(`印刷の画面を開きます（${n} ページ・縮尺 1/${scale}）。PDF にするときは、送信先で「PDF に保存」を選んでください。`);
  }

  /* ------------------------------------------------------------------ *
   * プロジェクトファイル（新規・開く・保存。Ver.1.15）
   *  作業途中のデータ一式を JSON（.json）に保存し、開いて続きから編集する。DEM は大きいので含めず、
   *  ファイル名・範囲・メッシュ・座標系を記録して、開くときに同じ DEM を読み込んでもらう（サンプルは自動で読む）。
   *  路線は探索し直さず、保存した線形をそのまま評価し直す（保存時と同じ形で開け、アプリの版が上がっても変わらない）
   * ------------------------------------------------------------------ */
  const PROJ_FORMAT = 'sagyodo-navi-project', PROJ_VERSION = 2;   // 2：事業エリアと境界から離す距離（Ver.1.47）
  let projDirty = false;        // 保存していない変更がある（保存ボタンの印・ページを閉じるときの確認）
  let pendingProject = null;    // DEM の読み込みを待っているプロジェクト
  let leaving = false;          // 「新規」で読み込み直すとき（閉じるときの確認を出さない）
  const hasWork = () => S.routes.length > 0 || S.areas.length > 0 || S.networks.length > 0 || !!S.guides;
  function markDirty() { projDirty = true; renderFileBtns(); }
  function renderFileBtns() {
    $('btnSave').disabled = !S.meta;
    $('btnSave').classList.toggle('dirty', projDirty && hasWork());
    $('btnSave').title = !S.meta ? 'DEMデータを読み込むと保存できます'
      : projDirty && hasWork() ? '保存していない変更があります。作業中のデータ一式をプロジェクトファイル（.json）に保存します（Ctrl+S / ⌘S）'
        : '作業中のデータ一式をプロジェクトファイル（.json）に保存します（Ctrl+S / ⌘S）';
  }
  /** 座標は cm、そのほかの小数も 2 桁に丸める（ファイルを小さくする。ID などの整数は変わらない） */
  const roundNum = (k, v) => (typeof v === 'number' && !Number.isInteger(v) ? Math.round(v * 100) / 100 : v);
  function buildProject() {
    const m = S.meta;
    return {
      format: PROJ_FORMAT, version: PROJ_VERSION, app: `作業道NAVI ${$('brandVer').textContent}`, saved: new Date().toISOString(),
      note: 'DEM（地形データ）はこのファイルに含まれません。開くときに、下の dem と同じ DEM を読み込んでください。' + DISCLAIMER,
      dem: { name: m.name, sample: m.sample || null, x0: m.x0, y0: m.y0, x1: m.x1, y1: m.y1, res: m.res, w: m.w, h: m.h, epsg: m.epsg || null },
      epsg: S.epsg,
      params: S.paramsSet ? JSON.parse(S.paramsSet) : readParams(),   // 路線を探索した探索条件
      guideUi: { spacing: +$('guideS').value },
      display: { drainSoil: drainSoil(), compaction: compaction(), lowGoal: S.lowGoal },
      networks: S.networks,
      areas: S.areas.map(({ id, cat, name, rings, dem }) => ({ id, cat, name, rings, dem })),
      siteBuffer: S.siteBuf,
      guides: S.guides,
      autoFails: S.autoFails,
      routes: S.routes.map((r) => ({
        id: r.id, kind: r.kind, name: r.name, parent: r.parent, pts: r.pts, guide: r.guide || null, gid: r.gid,
        result: r.result ? { line: r.result.line, switchbacks: r.result.switchbacks || [], gridRes: r.result.gridRes } : null,
        xsExtra: r.xsExtra && r.xsExtra.length ? r.xsExtra : undefined,   // 手で足した横断の測点（Ver.1.37）
        partial: r.partial || null, fail: r.fail ? { reason: r.fail.reason } : null,
      })),
    };
  }
  /** 保存するファイル名の頭（DEM の名前。サンプルは「サンプル」） */
  const demStem = () => (S.meta.sample ? 'サンプル' : String(S.meta.name || 'dem').replace(/\.[^.]*$/, '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40));
  const projFileName = () => `${demStem()}_作業道NAVI_${timeStamp()}.json`;
  async function saveProject() {
    if (!S.meta) { toast('DEMデータを読み込んでから保存してください。', true); return; }
    if (S.busy || routeQueue.size) { toast('探索中は保存できません。終わってからもう一度押してください。', true); return; }
    const text = JSON.stringify(buildProject(), roundNum);
    let name = projFileName();
    try {
      // 保存先を選べるブラウザ（Chrome・Edge）では「名前を付けて保存」、ほかはダウンロード
      if (window.showSaveFilePicker) {
        const h = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: '作業道NAVI プロジェクト', accept: { 'application/json': ['.json'] } }] });
        const w = await h.createWritable();
        await w.write(text); await w.close();
        name = h.name;
      } else download(text, name, 'application/json');
    } catch (e) {
      if (e && e.name === 'AbortError') return;   // 保存先の選択をやめた
      download(text, name, 'application/json');
    }
    projDirty = false;
    renderFileBtns();
    toast(`プロジェクトを保存しました（${name}・${fmt(text.length / 1024)} KB）。DEMデータはファイルに含まれないので、DEM のファイルも一緒に残してください。`);
  }
  /** 開いた DEM が保存時の DEM と同じか（範囲が格子 2 つ分・1m 以内で一致） */
  function demMatches(d) {
    const m = S.meta;
    if (!m || !d) return false;
    const tol = Math.max(1, 2 * Math.max(m.res, d.res || 0));
    return ['x0', 'y0', 'x1', 'y1'].every((k) => Math.abs(m[k] - d[k]) <= tol);
  }
  async function openProjectFile(file) {
    if (!file || S.busy) return;
    let P;
    try { P = JSON.parse(await file.text()); } catch (e) { P = null; }
    if (!P || P.format !== PROJ_FORMAT || !P.dem) { toast('作業道NAVI のプロジェクトファイル（「保存」で作った .json）を選んでください。', true); return; }
    if (hasWork() && !confirm('プロジェクトを開くと、今の作業（路線・エリア・既設路網・目安ライン）は開いたファイルの内容に置き換わります。よろしいですか？' +
      (projDirty ? '\n※ 保存していない変更があります。残すときは「キャンセル」を押して、先に「保存」してください。' : ''))) return;
    P.fileName = file.name;
    if (P.version > PROJ_VERSION) toast('新しい版の作業道NAVI で保存されたファイルです。一部の内容を読めない場合があります。', true);
    if (S.meta && demMatches(P.dem)) { await applyProject(P); return; }
    if (P.dem.sample) {   // サンプルで作ったプロジェクトは、サンプルを自動で読み込む
      pendingProject = P;
      await runBusy('サンプル地形を準備中…', async (progress) => applyDem(await call('loadSample', {}, progress)));
      await afterDemLoaded();
      return;
    }
    pendingProject = P;
    const d = P.dem, c = CRS.BY_EPSG[P.epsg];
    $('pdName').textContent = d.name || '（不明）';
    $('pdExtent').innerHTML = `${fmt(d.x1 - d.x0)} m × ${fmt(d.y0 - d.y1)} m<br><span class="muted nowrap">X ${fmt(d.x0)}〜${fmt(d.x1)}</span>　<span class="muted nowrap">Y ${fmt(d.y1)}〜${fmt(d.y0)}</span>`;
    $('pdRes').textContent = `${fmt(d.res, 2)} m`;
    $('pdCrs').textContent = c ? c.label : P.epsg ? `EPSG:${P.epsg}` : '未設定';
    $('dlgProjDem').returnValue = '';
    $('dlgProjDem').showModal();
  }
  /** DEM の読み込みが終わったら、待っているプロジェクトを開く */
  async function afterDemLoaded() {
    const P = pendingProject;
    if (!P || !S.meta) return;
    pendingProject = null;
    if (!demMatches(P.dem) && !confirm(`読み込んだDEMの範囲が、プロジェクトを保存したときのDEM（${P.dem.name}）と一致しません。\nこのまま開くと、路線が地形とずれたり、評価が保存時と変わったりします。開きますか？`)) {
      toast('プロジェクトを開くのをやめました。正しいDEMを読み込んでから、もう一度「開く」を押してください。', true);
      return;
    }
    await applyProject(P);
  }
  async function applyProject(P) {
    setMode(null);
    if (!S.meta.epsg && P.epsg) setCrs(P.epsg, false);   // DEM に座標系がなければ保存時の設定を使う
    if (P.params) { writeParams(Object.assign(readParams(), P.params)); saveParams(); }
    S.paramsSet = JSON.stringify(readParams());
    if (P.display && P.display.drainSoil) $('selDrainSoil').value = P.display.drainSoil === 'soft' ? 'soft' : 'normal';
    if (P.display && P.display.lowGoal) setLowGoal(P.display.lowGoal.type, P.display.lowGoal.v);
    if (P.display && P.display.compaction) $('expC').value = clamp(+P.display.compaction || 0.9, 0.5, 1.5).toFixed(2);
    if (P.guideUi && P.guideUi.spacing) { $('guideS').value = P.guideUi.spacing; $('guideSVal').textContent = `${$('guideS').value} m`; }
    resetRoutes();
    S.networks = Array.isArray(P.networks) ? P.networks : [];
    const areas = Array.isArray(P.areas) ? P.areas : [];
    S.areas = areas.filter((a) => CAT[a.cat] && Array.isArray(a.rings)).map(({ id, cat, name, rings, dem }) => (dem ? Object.assign(demArea(), { id }) : { id, cat, name, rings }));
    S.siteBuf = clamp(+P.siteBuffer || 0, 0, SITE_BUF_MAX);
    S.guides = null;   // 目安ラインは路線を復元してから戻す（基線の道がないと消されるため）
    const src = Array.isArray(P.routes) ? P.routes : [];
    const routes = src.map((q) => ({
      id: q.id, kind: KINDS.includes(q.kind) ? q.kind : 'branch', name: q.name, parent: q.parent ?? null,
      pts: { start: q.pts.start || null, vias: q.pts.vias || [], goal: q.pts.goal || null },
      result: null, partial: q.partial || null, fail: q.fail || null, guide: q.guide || null, gid: q.gid,
      xsExtra: Array.isArray(q.xsExtra) ? q.xsExtra.filter((d) => d > 0) : undefined,
    }));
    nextId = 1 + Math.max(0, ...routes.map((r) => r.id), ...S.areas.map((a) => a.id), ...S.networks.map((n) => n.id));
    S.routes = routes;
    const dropped = areas.length > S.areas.length, notes = P.version >= 2 ? [] : addSiteForOld(src);
    if (dropped) notes.push('ブラシで塗ったエリアは、機能の廃止に伴い読み込んでいません。必要なら「多角形で囲う」で指定し直してください。');
    let bad = 0;
    await runBusy('路線を復元中…', async (progress) => {
      const params = readParams();
      for (let i = 0; i < src.length; i++) {
        const q = src[i].result;
        if (!q || !Array.isArray(q.line) || q.line.length < 2) continue;
        progress(`路線を復元中…（${i + 1}/${src.length}）`, i / src.length);
        try {
          const ev = await call('evaluate', { line: q.line, params, switchbacks: q.switchbacks || [] });
          routes[i].result = Object.assign({ ok: true, line: q.line, switchbacks: q.switchbacks || [], gridRes: q.gridRes, expanded: 0 }, ev);
        } catch (e) { bad++; routes[i].fail = { reason: 'outside' }; }
      }
    });
    S.guides = P.guides && Array.isArray(P.guides.lines) ? P.guides : null;
    if (S.guides && !(P.version >= 2) && S.guides.sig === S.areas.filter((a) => a.cat === 'target').map((a) => a.id).join(',')) S.guides.sig = areaSig();   // Ver.1.46 まで：対象エリアだけの印
    if (S.guides) delete S.guides.baseLines;   // Ver.1.44 までの保存ファイル：基線の線そのもの（使った道の印 base はない）
    S.autoFails = P.autoFails && Array.isArray(P.autoFails.list) ? P.autoFails : null;
    clearHistory();
    projDirty = false;
    renderFileBtns();
    renderDataPanel();
    setTab(routes.length ? 'design' : 'data');
    renderRoutePanel();
    view.requestRender();
    const nr = routes.length;
    toast(`プロジェクト「${P.fileName}」を開きました（路線 ${nr} 本・エリア ${S.areas.length} 件・既設路網 ${S.networks.length} 件${S.guides ? '・目安ライン' : ''}）。続きから編集できます。${notes.join('')}` +
      (bad ? `（${bad} 本はDEMの範囲外のため復元できませんでした）` : ''), bad > 0);
  }
  /**
   * Ver.1.46 までの保存ファイル（事業エリアがない）を開いたとき：保存時の路線がそのまま使える範囲を、事業エリアに補う。
   *  約400ha までの DEM は「DEMデータの範囲」。それより広い DEM は、対象エリアと路線を囲む四角（まわり 100m）。どちらもなければ補わない。
   *  境界から離す距離は 0 m（保存した路線・目安ラインが、開いただけで外れることのないように）
   */
  function addSiteForOld(src) {
    if (!needsFocus()) {
      S.areas.push(Object.assign(demArea(), { id: nextId++ }));
      return ['事業エリアは「DEMデータの範囲」にしました（境界から離す距離は 0 m）。'];
    }
    const pts = areasOf('target').flatMap((a) => a.rings).concat(src.flatMap((q) => [q.result && q.result.line, [q.pts.start, ...(q.pts.vias || []), q.pts.goal].filter(Boolean)]).filter((l) => l && l.length));
    if (!pts.length) return [];
    const m = S.meta, M = 100, [x0, y0, x1, y1] = bboxOf(pts);
    const a = Math.max(x0 - M, m.x0), b = Math.max(y0 - M, m.y1), c = Math.min(x1 + M, m.x1), d = Math.min(y1 + M, m.y0);
    if (!(c > a && d > b)) return [];
    S.areas.push({ id: nextId++, cat: 'site', name: areaName('site'), rings: [[[a, d], [c, d], [c, b], [a, b]]] });
    return ['事業エリアは、対象エリアと路線を囲む四角にしました（境界から離す距離は 0 m）。必要なら指定し直してください。'];
  }
  function newProject() {
    if (S.busy) return;
    if (!confirm('新しいプロジェクトを始めますか？\n読み込んだDEM・既設路網・エリア・路線・目安ライン・探索条件がすべて消え、起動直後の状態に戻ります（元に戻せません）。' +
      (projDirty && hasWork() ? '\n※ 保存していない変更があります。残すときは「キャンセル」を押して、先に「保存」してください。' : ''))) return;
    try { for (const k of [PARAM_KEY, DRAIN_SOIL_KEY, COMPACT_KEY, LOW_KEY]) localStorage.removeItem(k); } catch (e) { /* 無視 */ }
    leaving = true;
    location.reload();
  }

  /** 画面下のドック：選んだ路線の評価（左）と縦断面図（右） */
  function showRouteResult() {
    const box = $('resultBox');
    const r = selRoute();
    const res = r && r.result;
    $('btnXs').disabled = !res;
    $('dockRoute').innerHTML = r ? `<i class="rsw" style="background:${colorOf(r)}"></i>${escapeHtml(r.name)}` : '';
    if (!res && !(r && r.fail)) {
      box.className = 'eval-pane muted small';
      box.innerHTML = r || !S.routes.length
        ? 'ルートを探索すると、延長・勾配・危険箇所などの評価がここに表示されます。'
        : '地図上の路線か「② 探索結果」の一覧をクリックして選ぶと、その路線の評価がここに表示されます。';
      chart.setData(null);
      $('profileEmpty').textContent = r || !S.routes.length
        ? 'ルートを探索すると、距離と標高・勾配のグラフがここに表示されます。グラフにマウスを重ねると地図上の位置が示されます。'
        : '路線を選ぶと、その路線の縦断面図がここに表示されます。';
      $('profileEmpty').hidden = false;
      view.requestRender();
      return;
    }
    box.className = 'eval-pane';
    if (!res) {
      const f = r.fail;
      const hints = f.reason === 'timeout'
        ? ['起点と終点の距離を縮める', '経由点を置いて区間を分ける']
        : f.reason === 'inArea' ? ['点を回避エリアの外へドラッグする', '「1 地形・エリア」タブで回避エリアを削除する']
        : f.reason === 'outSite' ? ['点を事業エリア（赤い線）の中へドラッグする', '「1 地形・エリア」タブで事業エリアを広げる']
        : f.reason === 'siteEdge' ? ['経由点を、赤い点線より内側へドラッグする', '「1 地形・エリア」タブで「境界から離す」距離を小さくする']
          : ['途中に経由点を置いて、通したい斜面を指定する', 'ほかの路線にふさがれていないか確認する（路線どうしは交差できません）', '「探索条件」で縦断勾配の上限や最小回転半径を見直す', `「${unitText('傾斜35°以上', { bare: true })}」を「なるべく避ける」にする`, '終点を緩やかな場所へ動かす', '回避エリアで道がふさがれていないか確認する', '事業エリアを広げるか、「境界から離す」距離を小さくする'];
      box.innerHTML = `<div class="result-msg ng"><b>${unitText(FAIL[f.reason] || 'ルートを作成できませんでした。')}</b>` +
        (r.partial ? '<br>破線は、条件を守って到達できた最も近い地点までの経路です。' : '') +
        `<ul>${hints.map((h) => `<li>${h}</li>`).join('')}</ul></div>`;
      chart.setData(null);
      $('profileEmpty').hidden = false;
      view.requestRender();
      return;
    }
    const s = res.stats, drains = drainsOf(r);
    const share = (v) => (s.length ? ` <small>(${fmt(v / s.length * 100)}%)</small>` : '');
    // 評価の札：緑＝基準どおり、橙＝指針が認める範囲だが配慮が要る点、赤＝指針の上限・目安を超える点（要確認）。
    // いずれも図上の目安で、「通行不可」「失敗」の意味ではない（画面の「ⓘ 色の意味」と凡例に明記）
    const TAG_TIP = { ok: '基準どおり', warn: '指針の範囲内だが、構造物・排水・地盤などの配慮が必要な点（注意）', ng: '指針の上限・目安を超える点。現地で線形・路面の高さ・構造物を確認（要確認。通行不可という意味ではありません）' };
    const tag = (cls, t, tip = TAG_TIP[cls]) => `<span class="tag ${cls}" title="${tip}">${t}</span>`;
    const fillTip = `想定盛土高（法尻から路肩までの高低差）が 1m を超える区間 計 ${fmt(s.fillNote)} m、うち 2m を超える区間 計 ${fmt(s.fillOver)} m。\n${FILL_ADVICE[1]}。\n${FILL_ADVICE[2]}（通行不可という意味ではありません）`;
    const rows = [
      ['高低差・平均勾配', `${s.elevEnd >= s.elevStart ? '+' : ''}${fmt(s.elevEnd - s.elevStart, 1)} m・${slopeText(s.avgGrade, 1)}`],
      ['最大縦断勾配', slopeText(s.maxGrade, 1) + (s.over14 >= MIN_LEN ? tag('ng', '上限超') : s.maxGrade > s.gradeStd ? tag('warn', '標準超') : tag('ok', 'OK'))],
      [`${slopeText(s.gradeStd, 1)}超の区間`, `${fmt(s.over10)} m${share(s.over10)}` + (s.over10 >= MIN_LEN ? tag('warn', '短区間に') : '')],
      [`${slopeText(s.gradeMax, 1)}超の区間`, `${fmt(s.over14)} m` + (s.over14 >= MIN_LEN ? tag('ng', '要確認') : tag('ok', 'なし'))],
      [unitText('傾斜30〜35°の通過', { bare: true }), `${fmt(s.steep30)} m`],
      [unitText('傾斜35°以上の通過', { bare: true }), `${fmt(s.steep35)} m` + (s.steep35 >= MIN_LEN ? tag('ng', '構造物検討') : tag('ok', 'なし'))],
      ['想定切土高（最大）', `${fmt(s.maxCut, 1)} m` + (s.cutOver >= MIN_LEN ? tag('warn', `超過 ${fmt(s.cutOver)}m`) : tag('ok', 'OK'))],
      ['想定盛土高（最大）', `${fmt(s.maxFill, 1)} m` + (s.fillOver >= MIN_LEN ? tag('ng', `2m超 ${fmt(s.fillOver)}m`, fillTip) : s.fillNote >= MIN_LEN ? tag('warn', `1m超 ${fmt(s.fillNote)}m`, fillTip) : tag('ok', 'OK'))],
      [`<span title="${escapeHtml(drainTip(drains))}">排水施設（推奨）</span>`, `<span title="${escapeHtml(drainTip(drains))}">横断溝 ${drains.counts.cross}・洗い越し ${drains.counts.ford}</span>` +
        (drains.flat >= 40 ? tag('warn', `平坦 ${fmt(drains.flat)}m`) : '')],
      ['ヘアピンカーブ', `${s.hairpins} 箇所` + (s.hairpins > 0 ? tag('warn', '地盤を確認') : '')],
      ['スイッチバック', s.switchbacks ? `${s.switchbacks} 箇所` + tag('warn', '踊り場の地盤を確認') : '0 箇所'],
      ['急勾配とカーブの重なり', `${fmt(s.steepCurve)} m` + (s.steepCurve >= MIN_LEN ? tag('warn', '拡幅・減速') : tag('ok', 'なし'))],
    ];
    const note = `縦断勾配は地盤高を路線に沿って約15mで均した「路面高の目安」から算出。想定切土高は、1m ごとの横断で、幅員 ${fmt(s.width, 1)} m の路面（路面高の目安の高さで水平）から切土のり面（6分）が元の地盤にすり付くまでの高さ、想定盛土高は、同じ横断の盛土の法尻から路肩までの高低差（地盤は読み込んだ DEM。横断・土量と同じ計算）。盛土のり面は標準 1:1.2（2m を超える所だけ限界勾配 1:1 を試し、2m 以内に収まれば 1:1）。「${slopeText(s.gradeStd, 1)}超の区間」のかっこの中は、延長に対する割合。路面と地盤の差は最大 ${fmt(s.maxDev, 2)} m。探索格子 ${fmt(res.gridRes, 1)} m。探索方針：${MODE_LABEL[s.sbMode] || '標準（自動切替）'}。`;
    box.innerHTML =
      `<div class="result-head"><span class="big">${fmt(s.length)} m</span><span class="muted small">延長（斜距離 ${fmt(s.length3D)} m${s.sbSpur ? `・別に踊り場 ${fmt(s.sbSpur)} m` : ''}）</span>` +
      `<span class="info-dot" title="${escapeHtml(unitText(COLOR_NOTE))}">ⓘ 色の意味</span><span class="info-dot sub" title="${escapeHtml(note)}">ⓘ 算出方法</span></div>` +
      `<div class="stat-grid">${rows.map(([k, v]) => `<div class="st"><span class="k">${k}</span><span class="v">${v}</span></div>`).join('')}</div>`;
    chart.setData(res.profile, s, $('lyDrain').checked ? drains : null);
    $('profileEmpty').hidden = true;
    view.requestRender();
  }

  /** 「排水施設（推奨）」の内訳と考え方（評価表の吹き出し） */
  function drainTip(plan) {
    const by = plan.counts.by || {};
    const T = E.DRAIN_TYPE, line = (t) => (by[t] ? `・${T[t]}：${by[t]} 箇所\n` : '');
    return `地図・縦断面図の青い印の位置に、排水施設を置くことをおすすめします（図上の目安）。\n` +
      Object.keys(T).map(line).join('') +
      (plan.soil === 'soft'
        ? '横断溝の間隔の目安（侵食されやすい土質）：縦断勾配 10%（約5.7°）未満 15 m・それ以上 10 m。'
        : '横断溝の間隔の目安：縦断勾配 10%（約5.7°）未満 20 m・10〜15% 15 m・15%（約8.5°）以上 10 m。') +
      '兵庫県「森林作業道開設の手引き」が例示する静岡県の基準によります。土質は「表示・凡例」で切り替えられます。\n' +
      (plan.flat >= 40 ? `縦断勾配 ${unitText('1°')}未満が 40m 以上続く平坦区間が計 ${fmt(plan.flat)} m あります。波形勾配にならず滞水しやすいので、路面の高さに緩い起伏を付けるか、側溝・横断溝を検討してください。\n` : '') +
      '根拠：国の指針 第2-3・仕様書 第6条6、兵庫県 森林作業道作設指針 第2-3、開設の手引き（尾根と谷で排水する）。指針自体は間隔の数値を示していないため、図上の目安です。現地の土質・湧水・集水を確認して決めてください。';
  }

  /** 評価・縦断勾配の色の意味（「ⓘ 色の意味」） */
  const COLOR_NOTE = '色と⚠は図上の目安・注意です。「通行不可」「失敗」の意味ではありません。\n' +
    '・緑（OK・なし）：指針の基準どおり。\n' +
    '・橙（標準超・短区間に・洗い越し等 など）：指針が認める範囲だが、短い区間に限る・構造物や排水・地盤の確認など、配慮が必要な点。\n' +
    `・想定盛土高の橙＝${FILL_ADVICE[1]}。赤＝${FILL_ADVICE[2]}。\n` +
    '・赤（上限超・要確認・構造物検討）／一覧の⚠：指針の特例上限や目安を超える点。現地踏査で、線形・路面の高さの調整や構造物の要否を確認してください。\n' +
    '※ 縦断勾配の標準・上限は「③ 探索条件」の値（初期値 10°・14°）。';
  chart.onHover = (i) => { S.hoverIdx = i; view.requestRender(); };

  /* ------------------------------------------------------------------ *
   * 共通 UI
   * ------------------------------------------------------------------ */
  function setControlsDisabled(dis) {
    document.querySelectorAll('#tab-data .tool').forEach((b) => (b.disabled = dis));
    ['btnOpenNetwork', 'btnSiteDem', 'siteBuf', ...CATS.map((c) => `btnOpen${CAT[c].Cap}`), 'btnRemoveDem', 'btn3d'].forEach((id) => ($(id).disabled = dis));
    syncGoDesign();
    renderRoutePanel();
  }
  /**
   * 時間のかかる処理の間、地図に「処理中」の札を出して操作を止める。fn(progress) の progress(文, 割合, 2行目) で札を更新する。
   * onStop を渡すと札に「中止」ボタンを出す（押すと onStop を呼ぶ。fn は区切りのよい所で止める。Ver.1.42）
   */
  async function runBusy(text, fn, onStop) {
    S.busy = true;
    $('busy').hidden = false; $('busyText').textContent = text; $('busyBar').style.width = '0%'; $('busySub').textContent = '';
    const stop = $('busyStop');
    stop.hidden = !onStop; stop.disabled = false; stop.textContent = '中止';
    stop.onclick = onStop && (() => {
      stop.disabled = true; stop.textContent = '中止しています…';
      $('busySub').textContent = 'いま探索中の1本が終わったら止めます。';
      onStop();
    });
    setControlsDisabled(true);
    const progress = (t, r, sub) => {
      if (t) $('busyText').textContent = t;
      if (r != null) $('busyBar').style.width = `${Math.round(r * 100)}%`;
      if (sub != null && !stop.disabled) $('busySub').textContent = sub;
    };
    try { await fn(progress); }
    catch (e) { console.error(e); toast(e.message || String(e), true); }
    finally {
      S.busy = false;
      $('busy').hidden = true; stop.hidden = true; stop.onclick = null;
      setControlsDisabled(!S.meta);
    }
  }
  let toastTimer = 0;
  const toastHome = $('toast').parentNode;
  function toast(msg, isError) {
    const t = $('toast');
    (document.querySelector('dialog[open]') || toastHome).append(t);   // 小窓を開いている間は小窓の中に出す（小窓の後ろに隠れないように。Ver.1.37）
    t.textContent = msg; t.className = 'toast' + (isError ? ' error' : ''); t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), isError ? 7000 : 5500);
  }
  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  /** 補足説明の「ⓘ」（マウスを重ねると説明が出る。画面の文字を減らし、詳しい説明はここへ逃がす。Ver.1.24） */
  function infoDot(text) { return `<span class="info-dot inl" title="${escapeHtml(text)}">ⓘ</span>`; }
  /**
   * 「ⓘ」の説明をマウスを重ねたらすぐ出す（ブラウザ標準の title は出るまで約1秒かかるため・Ver.1.29）。
   * 最初に重ねたときに title を data-tip へ移し（標準の説明と二重に出さない）、黒地の吹き出し .tip を ⓘ の下（入らなければ上）に出す。
   * 「使い方」などの小窓の中では、小窓より手前に出すため小窓の中に置く。
   */
  function bindInfoTips() {
    const tip = document.createElement('div');
    tip.className = 'tip';
    tip.hidden = true;
    tip.setAttribute('role', 'tooltip');
    const hide = () => { tip.hidden = true; }, dotOf = (e) => e.target.closest && e.target.closest('.info-dot');
    document.addEventListener('pointerover', (e) => {
      const d = dotOf(e);
      if (!d) return;
      if (d.title) { d.dataset.tip = d.title; d.removeAttribute('title'); }   // 後から title を書き換えた場合も、ここで取り込む
      if (!d.dataset.tip) return;
      (d.closest('dialog') || document.body).append(tip);
      tip.textContent = d.dataset.tip;
      tip.hidden = false;
      const r = d.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
      tip.style.left = `${clamp(r.left + r.width / 2 - w / 2, 8, innerWidth - w - 8)}px`;
      tip.style.top = `${r.bottom + 6 + h <= innerHeight - 8 ? r.bottom + 6 : Math.max(8, r.top - 6 - h)}px`;
    });
    document.addEventListener('pointerout', (e) => {
      const d = dotOf(e);
      if (d && !d.contains(e.relatedTarget)) hide();
    });
    for (const ev of ['pointerdown', 'scroll', 'keydown']) document.addEventListener(ev, hide, true);
  }

  function buildSlopeLegend() {
    $('slopeLegend').innerHTML = E.SLOPE_CLASSES.map((c) => `<span><i style="background:rgb(${c.rgb.join(',')})"></i>${unitText(c.label.replace('（原則回避）', ''), { bare: true })}</span>`).join('');
  }

  function bindUi() {
    bindInfoTips();
    const openDem = () => $('fileDem').click();
    $('btnOpenDem').onclick = openDem;
    $('btnOpenDem2').onclick = openDem;
    $('fileDem').onchange = (e) => { loadFiles(e.target.files); e.target.value = ''; };
    $('btnSample').onclick = loadSample;
    // 地図中央の案内の［…］：上部バーのボタンを指し示す（マウスを重ねると、そのボタンが光る。押しても同じ動き）
    document.querySelectorAll('.ref-btn').forEach((el) => {
      const b = $(el.dataset.ref), point = (on) => () => b.classList.toggle('pointed', on);
      el.onclick = () => { b.classList.remove('pointed'); b.click(); };
      el.onmouseenter = el.onfocus = point(true);
      el.onmouseleave = el.onblur = point(false);
    });
    $('btnRemoveDem').onclick = removeDem;
    // 目安ライン枠の「基線」の文字：マウスを重ねている間だけ、地図で基線の道を強調する
    const baseHover = (on) => (e) => {
      const el = e.target.closest && e.target.closest('.base-hl');
      if (!el || (!on && el.contains(e.relatedTarget)) || S.baseHover === on) return;
      S.baseHover = on; view.requestRender();
    };
    $('guideInfo').addEventListener('pointerover', baseHover(true));
    $('guideInfo').addEventListener('pointerout', baseHover(false));
    $('btnHelp').onclick = () => $('dlgHelp').showModal();
    // 3D表示
    $('btn3d').onclick = open3D;
    $('v3dBack').onclick = close3D;
    $('v3dFit').onclick = () => V3D.ctl && V3D.ctl.resetView();
    $('v3dSave').onclick = save3D;
    for (const b of $('v3dExag').querySelectorAll('button')) b.onclick = () => { V3D.k = +b.dataset.k; pressSeg('v3dExag', V3D.k); if (V3D.ctl) V3D.ctl.setExaggeration(V3D.k); };
    pressSeg('v3dExag', V3D.k);
    // 走行視点（Ver.1.33）
    $('v3dDrive').onclick = () => (V3D.drive ? exitDrive() : startDrive());
    $('v3dPlay').onclick = togglePlay;
    $('v3dRestart').onclick = () => setDrivePos(0);
    for (const b of $('v3dSpeed').querySelectorAll('button')) b.onclick = () => { V3D.speed = +b.dataset.k; pressSeg('v3dSpeed', V3D.speed); };
    pressSeg('v3dSpeed', V3D.speed);
    $('v3dPos').oninput = () => setDrivePos(+$('v3dPos').value);
    for (const ev of ['change', 'input', 'click']) $('layerPanel').addEventListener(ev, refresh3D);
    tiles.onLoad = refresh3D;
    // 「DEMの広さと解析の細かさ」の表は地図中央の案内カードにだけ書き、「使い方」には写しを入れる（同じ表を二重に持たない）
    for (const n of document.querySelectorAll('#emptyState .dem-size > :not(.ds-h)')) $('helpSize').append(n.cloneNode(true));
    $('dotDemSize').onclick = () => { $('dlgHelp').showModal(); $('helpSize').scrollIntoView({ block: 'center' }); };
    $('selCrs').onchange = (e) => {
      const prev = S.epsg;
      setCrs(e.target.value, false);
      if (hasVectors() && prev && prev !== S.epsg) toast('座標系を変更しました。既設路網・エリアは変更前の座標系で配置されているため、ずれる場合は読み込み直してください。', true);
    };

    // タブ
    document.querySelectorAll('.tab').forEach((b) => (b.onclick = () => setTab(b.dataset.tab)));
    $('btnGoDesign').onclick = () => setTab('design');

    // 表示・凡例パネル
    ['lyShade', 'lySlope', 'lyContour', 'lyStream', 'lyRoads', 'lyNetwork', ...CATS.map((c) => CAT[c].layer), 'lyGuide', 'lyGap', 'lyGrade',
      'opDem', 'opShade', 'opSlope', 'opContour', 'opStream', 'opRoads', 'opNetwork'].forEach((id) => $(id).addEventListener('input', () => view.requestRender()));
    $('btnFocus').onclick = toggleFocus;
    // 排水施設（推奨）・道から遠い場所の表示を覚える。手で切り替えたときだけ（「路網だけ表示」による一時的な切り替えは覚えない）
    for (const [id, key] of Object.entries(SHOW_KEYS)) {
      try { const d = localStorage.getItem(key); if (d) $(id).checked = d === '1'; } catch (e) { /* 保存不可 */ }
      $(id).addEventListener('change', (e) => {
        if (e.isTrusted && !S.focusSaved) try { localStorage.setItem(key, e.target.checked ? '1' : '0'); } catch (er) { /* 保存不可 */ }
      });
    }
    // 排水施設（推奨）：表示と土質（線形は変わらないので、確かめずにすぐ描き直す。土質はブラウザに保存）
    try { const v = localStorage.getItem(DRAIN_SOIL_KEY); if (v) $('selDrainSoil').value = v; } catch (e) { /* 保存不可 */ }
    $('lyDrain').addEventListener('change', () => { renderRoutePanel(); view.requestRender(); });
    $('selDrainSoil').onchange = (e) => {
      try { localStorage.setItem(DRAIN_SOIL_KEY, e.target.value); } catch (er) { /* 保存不可 */ }
      renderRoutePanel(); view.requestRender();
    };
    document.querySelectorAll('input[name="slopeUnit"]').forEach((el) => {
      el.onchange = () => { setSlopeUnit(el.value); try { localStorage.setItem(UNIT_KEY, S.unit); } catch (e) { /* 保存不可 */ } };
    });
    document.querySelectorAll('input[name="contourInt"]').forEach((el) => { el.onchange = () => loadContours().catch((e) => toast(e.message, true)); });
    $('selBase').onchange = (e) => {
      tiles.source = e.target.value || null;
      $('attribution').hidden = !tiles.source;
      if (tiles.source && !S.epsg) toast(S.meta ? '背景地図を重ねるには、画面上部で座標系を選んでください。' : 'DEMデータを読み込むと背景地図が表示されます。', true);
      view.requestRender();
    };
    // 起動時の案内・処理中の札・描画の操作バーは地図の見えている範囲（右の「表示・凡例」の手前まで。--lp-cover）の左右の中央、地図右下の出典はその右端に置く。
    // --lp-pad：起動時の案内の左右の余白（たたんだときは、右上に残る見出しと重ならない幅を左右同じだけ空ける）
    const lpSpace = () => {
      const st = $('mapWrap').style, w = layerPanelW();
      st.setProperty('--lp-cover', `${w}px`);
      st.setProperty('--lp-pad', `${w ? 16 : $('layerPanel').offsetWidth + 24}px`);
    };
    if (window.ResizeObserver) new ResizeObserver(lpSpace).observe($('layerPanel'));
    lpSpace();
    // ロゴの2段目（DEM線形検討支援ツール）を、1段目（作業道NAVI）と左右の端がそろう大きさにする（字の幅は環境のフォントで変わるため測って合わせる。
    //  2段目は CSS で両端そろえ〔text-align-last: justify〕なので、1段目の幅を超えない大きさにすれば端がそろう）
    const fitBrand = () => {
      const n = document.querySelector('.brand-name'), sub = document.querySelector('.brand-sub');
      if (!sub.offsetWidth) return;   // 狭い画面では2段目を隠している
      const r = document.createRange(), cs = getComputedStyle(sub);
      r.selectNodeContents(n);
      const nw = r.getBoundingClientRect().width - parseFloat(getComputedStyle(n).letterSpacing);   // 最後の字の後ろの字間は数えない
      sub.style.textAlignLast = 'auto';
      r.selectNodeContents(sub);
      const sw = r.getBoundingClientRect().width;
      sub.style.textAlignLast = '';
      sub.style.fontSize = `${clamp(parseFloat(cs.fontSize) * (nw - 0.5) / sw, 9, 12)}px`;
    };
    fitBrand();
    if (document.fonts) document.fonts.ready.then(fitBrand);
    window.addEventListener('resize', fitBrand);
    $('btnLayerToggle').onclick = () => {
      const p = $('layerPanel');
      const collapsed = p.classList.toggle('collapsed');
      $('btnLayerToggle').setAttribute('aria-expanded', !collapsed);
      p.querySelector('.lp-caret').textContent = collapsed ? '▸' : '▾';
      lpSpace();
    };

    // 既設路網・エリア
    $('btnOpenNetwork').onclick = () => $('fileNetwork').click();
    $('fileNetwork').onchange = (e) => { loadNetwork(e.target.files); e.target.value = ''; };
    $('btnClearNetwork').onclick = () => { if (confirm(`読み込んだ既設路網をすべて（${S.networks.length} 件）削除しますか？`)) removeNetwork(null); };
    $('networkList').onclick = (e) => { const b = e.target.closest('button[data-net]'); if (b) removeNetwork(+b.dataset.net); };
    for (const cat of CATS) {
      const { Cap } = CAT[cat];
      $(`btnOpen${Cap}`).onclick = () => $(`file${Cap}`).click();
      $(`file${Cap}`).onchange = (e) => { loadAreaFile(cat, e.target.files); e.target.value = ''; };
      $(`btnClear${Cap}`).onclick = () => clearAreas(cat);
      $(`${cat}List`).onclick = (e) => {
        const b = e.target.closest('button[data-area]');
        if (b && !S.busy) removeAreas([+b.dataset.area]);
      };
    }
    $('btnSiteDem').onclick = useDemAsSite;
    // 事業エリアの境界から離す距離
    $('siteBuf').onchange = () => {
      const v = clamp(Math.round(+$('siteBuf').value) || 0, 0, SITE_BUF_MAX);
      $('siteBuf').value = v;
      if (v === S.siteBuf) return;
      remember('境界から離す距離の変更');
      S.siteBuf = v;
      if (hasSite()) siteChanged();
    };
    $('drawUndo').onclick = undoPolyVertex;
    $('drawDone').onclick = finishPolygon;
    $('drawExit').onclick = () => setMode(null);

    // ① 探索：種類のタブ・点の配置
    document.querySelectorAll('.tool').forEach((b) => {
      b.disabled = true;
      b.onclick = () => setMode(S.mode === b.dataset.mode ? null : b.dataset.mode);
    });
    document.querySelectorAll('.kind-tab').forEach((b) => (b.onclick = () => { if (S.kind !== b.dataset.kind || S.sel) setKind(b.dataset.kind); }));
    $('btnNewRoute').onclick = beginNewRoute;
    $('pointList').onclick = (e) => {
      const b = e.target.closest('button[data-kind]');
      const r = selRoute();
      if (b && r && !S.busy) removePoint(r, b.dataset.kind, +b.dataset.idx);
    };
    $('btnRoute').onclick = () => { const r = selRoute(); if (r) requestRoutes([r.id]); };
    $('chkAuto').onchange = () => {
      renderPointList();
      // オンにしたら、まだ探索していない路線をすぐ探索する
      if ($('chkAuto').checked) rerunRoutes((r) => !r.result && !r.fail);
    };
    // 目安ライン・支線（自動）
    $('guideS').addEventListener('input', () => { $('guideSVal').textContent = `${$('guideS').value} m`; if (!S.guides) renderGapLegend(); });
    $('guideS').addEventListener('change', () => { if (S.guides) computeGuides(); });
    $('btnGuide').onclick = computeGuides;
    $('btnGuideEye').onclick = () => setGuideVisible(!$('lyGuide').checked);
    $('lyGuide').addEventListener('change', renderGuidePanel);
    for (const k of KINDS) $(KIND_LAYER[k]).addEventListener('change', () => setKindShown(k, $(KIND_LAYER[k]).checked));
    $('kindLead').onclick = (e) => { const b = e.target.closest('[data-goto]'); if (b && !b.disabled) setKind(b.dataset.goto); };
    // 元に戻す
    $('btnUndo').onclick = undo;
    // ファイル（新規・開く・保存）
    $('btnNew').onclick = newProject;
    $('btnOpenProj').onclick = () => { if (!S.busy) $('fileProj').click(); };
    $('fileProj').onchange = (e) => { openProjectFile(e.target.files[0]); e.target.value = ''; };
    $('btnSave').onclick = saveProject;
    $('dlgProjDem').addEventListener('close', () => {
      if ($('dlgProjDem').returnValue === 'pick') $('fileDem').click();
      else { pendingProject = null; toast('プロジェクトを開くのをやめました。'); }
    });
    window.addEventListener('beforeunload', (e) => { if (!leaving && projDirty && hasWork()) { e.preventDefault(); e.returnValue = ''; } });
    $('btnGuideClear').onclick = clearGuides;
    $('btnGuideRoutes').onclick = createGuideRoutes;
    $('btnGuideRoutesClear').onclick = () => deleteKind('auto');
    // ② 探索結果
    $('routeGroups').onclick = (e) => {
      if (S.busy) return;
      const del = e.target.closest('button[data-del]');
      if (del) { deleteRoute(+del.dataset.del); return; }
      const eye = e.target.closest('button[data-eye]');
      if (eye) { setKindShown(eye.dataset.eye, !kindShown(eye.dataset.eye)); return; }
      const dk = e.target.closest('button[data-delkind]');
      if (dk) { deleteKind(dk.dataset.delkind); return; }
      const li = e.target.closest('li[data-route]');
      if (li) { selectRoute(+li.dataset.route); view.requestRender(); }
    };
    $('routeGroups').onmouseover = (e) => { const li = e.target.closest('li[data-route]'); setHover(li ? +li.dataset.route : null, false); };
    $('routeGroups').onmouseleave = () => setHover(null, false);
    $('btnDeselect').onclick = deselect;
    $('btnExport').onclick = openExport;
    document.querySelectorAll('input[name="expFmt"]').forEach((el) => { el.onchange = syncExportFmt; });
    // 土量の変化率（締固め）C：ブラウザに保存（「新規」で初期値 0.90 に戻る）
    try { const v = localStorage.getItem(COMPACT_KEY); if (v) $('expC').value = clamp(+v || 0.9, 0.5, 1.5).toFixed(2); } catch (e) { /* 保存不可 */ }
    $('expC').onchange = () => setCompaction($('expC').value);
    {
      let g = null;
      try { g = JSON.parse(localStorage.getItem(LOW_KEY)); } catch (e) { /* 初期の条件 */ }
      setLowGoal(g && g.type, g && g.v);
      $('expGoal').onchange = $('expV').onchange = () => setLowGoal($('expGoal').value, $('expV').value);
    }
    bindXs();
    $('dlgExport').addEventListener('close', () => { if ($('dlgExport').returnValue === 'export') doExport(); });
    $('btnClear').onclick = () => {
      if (S.busy || !S.routes.length) return;
      const orphan = S.guides && !S.networks.length;   // 基線が既設路網なしなら、目安ラインも意味がなくなる
      if (S.routes.some((r) => r.result || r.pts.start) && !confirm('幹線・支線・支線（自動）のすべての路線を削除しますか？' +
        (orphan ? '\n基線になる道がなくなるため、目安ラインも一緒に消えます。' : '（エリア・既設路網・目安ラインは残ります）') + '\n「元に戻す」で取り消せます。')) return;
      remember('路線をすべて削除');
      resetRoutes();
      setMode(null);
      setKind('main');
      view.requestRender();
    };

    // 探索条件（ブラウザに保存）
    const paramInputs = ['pWidth', 'pGradeStd', 'pGradeMax', 'pRadius', 'pSteep', 'pWater', 'pCrossNet', 'pSbSlope', 'pSbCut', 'pSbLanding'].map($)
      .concat([...document.querySelectorAll('input[name="pSb"]')]);
    /**
     * 探索条件の変更：路線があるときは、すぐには探索し直さず、小窓で確かめる（誤操作で路線が変わらないように）。
     *  変更して再探索 … すべての路線を新しい条件で探索し直す（「元に戻す」で条件と路線を一緒に戻せる）
     *  キャンセル（Esc も同じ） … 条件を元に戻す。路線もそのまま
     * こうして、画面の探索条件と路線の線形が常にそろう（だから「すべて再探索」ボタンは置かない）。
     */
    const onParamChange = async () => {
      syncSbParams();
      const now = JSON.stringify(readParams());
      if (now === S.paramsSet) return;
      const n = S.routes.filter((r) => r.pts.start && r.pts.goal).length;
      if (n && S.routes.some((r) => r.result || r.fail)) {
        if (await askParamRerun(n) !== 'rerun') {
          writeParams(JSON.parse(S.paramsSet));
          syncSbParams();
          toast('探索条件の変更をキャンセルしました。条件も路線も元のままです。');
          return;
        }
        remember('探索条件の変更');   // 変更前の条件（S.paramsSet）と路線を記録
        S.paramsSet = now;
        saveParams();
        rerunRoutes();
        return;
      }
      S.paramsSet = now;
      saveParams();
    };
    for (const q of Object.values(SLOPE_IN)) q.el.addEventListener('change', () => takeSlopeIn(q));   // onParamChange より先に、書き換えた数字を ° に直す
    paramInputs.forEach((el) => el.addEventListener('change', onParamChange));
    $('btnResetParams').onclick = () => { writeParams(E.DEFAULT_PARAMS); onParamChange(); };
    try {
      const saved = JSON.parse(localStorage.getItem(PARAM_KEY));
      if (saved && saved.sbMode == null && saved.sbAllow === false) saved.sbMode = 'off';   // v0.4.0 の保存値「ヘアピンカーブのみ」を引き継ぐ
      if (saved) writeParams(Object.assign({}, E.DEFAULT_PARAMS, saved));
    } catch (e) { /* 無視 */ }
    syncSbParams();
    S.paramsSet = JSON.stringify(readParams());   // 今の路線を探索した（＝画面に出ている）探索条件

    $('zoomIn').onclick = () => view.zoomAt(view.w / 2, view.h / 2, 1.5);
    $('zoomOut').onclick = () => view.zoomAt(view.w / 2, view.h / 2, 1 / 1.5);
    $('zoomFit').onclick = fitDem;
    $('btnProfileToggle').onclick = () => {
      const p = $('profilePanel');
      p.classList.toggle('collapsed');
      $('btnProfileToggle').textContent = p.classList.contains('collapsed') ? '▴' : '▾';
    };
    document.addEventListener('keydown', (e) => {
      // 保存（Ctrl+S / ⌘S）は、ブラウザの「ページを保存」の代わりに、どこからでもプロジェクトを保存する
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 's' || e.key === 'S')) { e.preventDefault(); if (!document.querySelector('dialog[open]')) saveProject(); return; }
      // 小窓（使い方・探索条件の変更・データ出力）を開いている間と、文字を入力する欄ではキー操作を横取りしない
      if (document.querySelector('dialog[open]') || e.target.matches('input:not([type=checkbox]):not([type=radio]):not([type=range]), select, textarea')) return;
      const poly = !!S.draft;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) { e.preventDefault(); undo(); return; }
      // Esc：点の配置待ち（エリアの描画）を取り消す → 走行視点から鳥瞰へ戻る → 3D表示を閉じる → 選択を外す の順
      if (e.key === 'Escape') { if (S.mode) setMode(null); else if (V3D.drive) exitDrive(); else if (V3D.ctl) close3D(); else if (S.sel) deselect(); }
      // スペースキー：走行視点の走行／一時停止（ボタンにフォーカスがあっても、そのボタンは押さない）
      else if (e.key === ' ' && V3D.drive && !e.target.matches('input[type=checkbox], input[type=radio]')) { e.preventDefault(); togglePlay(); }
      else if (poly && e.key === 'Enter') { e.preventDefault(); finishPolygon(); }
      else if (poly && e.key === 'Backspace') { e.preventDefault(); undoPolyVertex(); }
    });

    // ドラッグ＆ドロップ（GeoTIFF はDEMデータ、Shapefile/GeoJSON は既設路網として読込）
    const wrap = $('mapWrap');
    let depth = 0;
    wrap.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; $('dropHint').hidden = false; });
    wrap.addEventListener('dragover', (e) => e.preventDefault());
    wrap.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; $('dropHint').hidden = true; } });
    wrap.addEventListener('drop', (e) => { e.preventDefault(); depth = 0; $('dropHint').hidden = true; loadFiles(e.dataTransfer.files); });
  }

  /* ------------------------------------------------------------------ *
   * 起動
   * ------------------------------------------------------------------ */
  function init() {
    buildCrsSelect();
    bindUi();
    resetRoutes();
    setMode(null);
    renderDataPanel();
    let unit = null;
    try { unit = localStorage.getItem(UNIT_KEY); } catch (e) { /* 無視 */ }
    setSlopeUnit(unit);   // 前に選んだ傾斜の単位（路線の欄・傾斜区分図の凡例もここで描く）
    updateScaleBar();
    updateUndo();
    if (location.protocol === 'file:') {
      document.querySelector('.empty-card').innerHTML =
        '<div class="empty-icon">⚠</div><h3>このままでは動作しません</h3>' +
        '<p>ブラウザの安全機能により、index.html をダブルクリックで直接開くと解析処理が動きません。<br>' +
        'GitHub Pages で公開した URL から開くか、ローカルサーバー経由（例: http://localhost:8000/）で開いてください。</p>';
      return;
    }
    try { startWorker(); } catch (e) { toast('解析処理を開始できませんでした: ' + e.message, true); return; }
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => { /* オフライン機能なしで続行 */ });
    try { if (!localStorage.getItem('sagyodo-navi.seen')) { localStorage.setItem('sagyodo-navi.seen', '1'); $('dlgHelp').showModal(); } } catch (e) { /* 無視 */ }
  }
  init();
  // 動作確認用（URL の末尾に #debug を付けたときだけ。通常の利用には影響しない）
  if (location.hash === '#debug') window.__navi = { S, V3D, countCrossings, toScreen: (x, y) => view.toScreen(x, y) };   // 試験用
})();
