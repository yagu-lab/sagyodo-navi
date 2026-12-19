/*
 * 作業道NAVI メイン（画面操作・描画・Worker との連携）
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const E = window.SDEngine;
  const fmt = (v, d = 0) => (v == null || v !== v ? '-' : Number(v).toLocaleString('ja-JP', { minimumFractionDigits: d, maximumFractionDigits: d }));
  const PARAM_KEY = 'sagyodo-navi.params.v1';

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
  function call(type, payload, onProgress, transfer) {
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
    img: { shade: null, slope: null, stream: null }, // {bmp, x0, y0, w, h, res}
    contour: null,          // {minor: Path2D, major: Path2D, x0, y0}
    pts: { start: null, vias: [], goal: null },
    mode: null,             // 'start' | 'via' | 'goal' | null
    route: null,            // 探索結果（成功）
    partial: null,          // 失敗時の途中経路
    hoverIdx: -1,
    busy: false,
  };

  const view = new MapView($('map'));
  const tiles = new TileLayer(view);
  const chart = new ProfileChart($('profileCanvas'));

  /* ------------------------------------------------------------------ *
   * 描画レイヤ
   * ------------------------------------------------------------------ */
  function drawRaster(ctx, v, im, alpha, smooth) {
    if (!im || alpha <= 0) return;
    const [sx, sy] = v.toScreen(im.x0, im.y0);
    const sw = im.w * im.res * v.scale, sh = im.h * im.res * v.scale;
    ctx.globalAlpha = alpha;
    ctx.imageSmoothingEnabled = smooth || im.res * v.scale < 3;
    ctx.drawImage(im.bmp, sx, sy, sw, sh);
  }
  const opac = (id) => $(id).value / 100;

  view.layers.push(
    (ctx, v) => tiles.draw(ctx, v),
    (ctx, v) => { if ($('lyShade').checked) drawRaster(ctx, v, S.img.shade, opac('opShade') * (tiles.source ? 0.5 : 1), true); },
    (ctx, v) => { if ($('lySlope').checked) drawRaster(ctx, v, S.img.slope, opac('opSlope'), false); },
    (ctx, v) => { if ($('lyStream').checked) drawRaster(ctx, v, S.img.stream, opac('opStream'), false); },
    drawContours,
    drawRoute,
    drawMarkers,
  );

  function drawContours(ctx, v) {
    const c = S.contour;
    if (!c || !$('lyContour').checked) return;
    v.setWorldTransform(ctx, c.x0, c.y0);
    const px = 1 / (v.scale);
    ctx.strokeStyle = 'rgba(70, 55, 35, .55)';
    ctx.lineWidth = 0.7 * px;
    ctx.stroke(c.minor);
    ctx.strokeStyle = 'rgba(70, 55, 35, .85)';
    ctx.lineWidth = 1.4 * px;
    ctx.stroke(c.major);
  }

  function gradeColor(g) {
    const a = Math.abs(g), st = S.route.stats;
    return a <= st.gradeStd ? '#2e9d5b' : a <= st.gradeMax ? '#f08c00' : '#d6336c';
  }

  function drawRoute(ctx, v) {
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    if (S.partial && S.partial.length > 1) {
      ctx.beginPath();
      S.partial.forEach(([x, y], i) => { const [sx, sy] = v.toScreen(x, y); i ? ctx.lineTo(sx, sy) : ctx.moveTo(sx, sy); });
      ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.lineWidth = 6; ctx.stroke();
      ctx.setLineDash([8, 6]); ctx.strokeStyle = '#d6336c'; ctx.lineWidth = 3; ctx.stroke(); ctx.setLineDash([]);
    }
    const r = S.route;
    if (!r) return;
    const p = r.profile, n = p.x.length;
    // 縁取り
    ctx.beginPath();
    for (let i = 0; i < n; i++) { const [sx, sy] = v.toScreen(p.x[i], p.y[i]); i ? ctx.lineTo(sx, sy) : ctx.moveTo(sx, sy); }
    ctx.strokeStyle = 'rgba(255,255,255,.95)'; ctx.lineWidth = 7; ctx.stroke();
    ctx.strokeStyle = 'rgba(0,0,0,.25)'; ctx.lineWidth = 8.5; ctx.globalCompositeOperation = 'destination-over'; ctx.stroke();
    ctx.globalCompositeOperation = 'source-over';
    // 勾配区分ごとに色分け
    ctx.lineWidth = 4;
    let i0 = 0;
    while (i0 < n - 1) {
      const col = gradeColor(p.grade[i0]);
      let i1 = i0 + 1;
      while (i1 < n - 1 && gradeColor(p.grade[i1]) === col) i1++;
      ctx.beginPath();
      for (let i = i0; i <= i1; i++) { const [sx, sy] = v.toScreen(p.x[i], p.y[i]); i === i0 ? ctx.moveTo(sx, sy) : ctx.lineTo(sx, sy); }
      ctx.strokeStyle = col; ctx.stroke();
      i0 = i1;
    }
    // 縦断面図のホバー位置
    const h = S.hoverIdx;
    if (h >= 0 && h < n) {
      const [sx, sy] = v.toScreen(p.x[h], p.y[h]);
      ctx.beginPath(); ctx.arc(sx, sy, 8, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,255,255,.9)'; ctx.fill();
      ctx.lineWidth = 3; ctx.strokeStyle = '#1f2a24'; ctx.stroke();
    }
  }

  function markerList() {
    const list = [];
    if (S.pts.start) list.push({ kind: 'start', idx: 0, p: S.pts.start, color: '#1f9d55', label: '起' });
    S.pts.vias.forEach((p, i) => list.push({ kind: 'via', idx: i, p, color: '#2b6cd6', label: String(i + 1) }));
    if (S.pts.goal) list.push({ kind: 'goal', idx: 0, p: S.pts.goal, color: '#d9480f', label: '終' });
    return list;
  }
  function drawMarkers(ctx, v) {
    ctx.font = 'bold 11px system-ui, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const m of markerList()) {
      const [sx, sy] = v.toScreen(m.p[0], m.p[1]);
      ctx.beginPath(); ctx.arc(sx, sy, 11, 0, Math.PI * 2);
      ctx.fillStyle = m.color; ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = 4; ctx.fill();
      ctx.shadowBlur = 0; ctx.lineWidth = 2.5; ctx.strokeStyle = '#fff'; ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.fillText(m.label, sx, sy + 0.5);
    }
  }

  /* ------------------------------------------------------------------ *
   * 地図操作
   * ------------------------------------------------------------------ */
  view.hitTest = (sx, sy) => {
    const list = markerList();
    for (let i = list.length - 1; i >= 0; i--) {
      const [mx, my] = view.toScreen(list[i].p[0], list[i].p[1]);
      if (Math.hypot(mx - sx, my - sy) <= 13) return list[i];
    }
    return null;
  };
  view.onDragHandle = (m, x, y, phase) => {
    setPoint(m.kind, m.idx, [x, y]);
    view.requestRender();
    if (phase === 'end') pointsChanged();
  };
  view.onClick = (x, y) => {
    if (!S.meta || !S.mode || S.busy) return;
    if (!insideDem(x, y)) { toast('データの範囲外です。地形データのある場所をクリックしてください。', true); return; }
    if (S.mode === 'start') { S.pts.start = [x, y]; setMode(S.pts.goal ? null : 'goal'); }
    else if (S.mode === 'goal') { S.pts.goal = [x, y]; setMode(null); }
    else if (S.mode === 'via') S.pts.vias.push([x, y]);
    pointsChanged();
  };
  view.onContext = (x, y, sx, sy) => {
    const m = view.hitTest(sx, sy);
    if (!m || S.busy) return;
    removePoint(m.kind, m.idx);
  };
  view.onViewChange = updateScaleBar;

  function setPoint(kind, idx, p) {
    if (kind === 'start') S.pts.start = p; else if (kind === 'goal') S.pts.goal = p; else S.pts.vias[idx] = p;
  }
  function removePoint(kind, idx) {
    if (kind === 'start') S.pts.start = null; else if (kind === 'goal') S.pts.goal = null; else S.pts.vias.splice(idx, 1);
    pointsChanged();
  }
  function insideDem(x, y) {
    const m = S.meta;
    return m && x >= m.x0 && x <= m.x1 && y <= m.y0 && y >= m.y1;
  }

  // カーソル位置の情報（問い合わせは1件ずつ）
  let qBusy = false, qNext = null;
  view.onHover = (x, y) => {
    if (!S.meta) return;
    if (x == null) { $('statusInfo').textContent = '—'; return; }
    qNext = [x, y];
    if (!qBusy) pumpQuery();
  };
  async function pumpQuery() {
    if (!qNext) return;
    const [x, y] = qNext; qNext = null; qBusy = true;
    let r = null;
    try { r = await call('query', { x, y }); } catch (e) { /* 無視 */ }
    qBusy = false;
    showStatus(x, y, r);
    if (qNext) pumpQuery();
  }
  function showStatus(x, y, q) {
    const parts = [`X ${fmt(x, 1)}  Y ${fmt(y, 1)}`];
    if (S.epsg) {
      const [lon, lat] = CRS.toLonLat(S.epsg, x, y);
      parts.push(`緯度 ${lat.toFixed(6)}  経度 ${lon.toFixed(6)}`);
    }
    if (q) {
      parts.push(`標高 ${fmt(q.z, 1)} m`, `傾斜 ${fmt(q.slope, 1)}°`);
      if (q.stream >= 0.45) parts.push('沢筋・水みち');
      else if (q.stream >= 0.12) parts.push('集水地形（0次谷）');
    }
    $('statusInfo').textContent = parts.join('　｜　');
  }

  function updateScaleBar() {
    const target = 110 / view.scale;
    const p = Math.pow(10, Math.floor(Math.log10(target)));
    const m = [1, 2, 5, 10].map((k) => k * p).filter((v) => v <= target).pop() || p;
    $('scaleBar').querySelector('.scale-line').style.width = `${m * view.scale}px`;
    $('scaleBar').querySelector('span').textContent = m >= 1000 ? `${m / 1000} km` : `${m} m`;
  }

  /* ------------------------------------------------------------------ *
   * データ読込
   * ------------------------------------------------------------------ */
  async function loadFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length || S.busy) return;
    if (!files.some((f) => /\.tiff?$/i.test(f.name))) { toast('GeoTIFF（.tif / .tiff）ファイルを選んでください。', true); return; }
    await runBusy('ファイルを読み込み中…', async (progress) => {
      const payload = [];
      for (const f of files) payload.push({ name: f.name, buffer: await f.arrayBuffer() });
      const v = await call('loadFiles', { files: payload }, progress, payload.map((p) => p.buffer));
      await applyDem(v);
    });
  }
  async function loadSample() {
    if (S.busy) return;
    await runBusy('サンプル地形を準備中…', async (progress) => {
      const v = await call('loadSample', {}, progress);
      await applyDem(v);
      toast('サンプル地形（架空の山腹）を読み込みました。「起点」「終点」を置いてルートを探索してみましょう。');
    });
  }
  async function toBitmap(buf, w, h) {
    return createImageBitmap(new ImageData(new Uint8ClampedArray(buf.buffer || buf), w, h));
  }
  async function applyDem(v) {
    const m = v.meta;
    S.meta = m;
    const d = v.display, s = v.stream;
    S.img.shade = { bmp: await toBitmap(d.shade, d.w, d.h), x0: d.x0, y0: d.y0, w: d.w, h: d.h, res: d.res };
    S.img.slope = { bmp: await toBitmap(d.slope, d.w, d.h), x0: d.x0, y0: d.y0, w: d.w, h: d.h, res: d.res };
    S.img.stream = { bmp: await toBitmap(s.img, s.w, s.h), x0: s.x0, y0: s.y0, w: s.w, h: s.h, res: s.res };
    S.pts = { start: null, vias: [], goal: null };
    clearRoute();
    setCrs(m.epsg, !!m.epsg);
    $('emptyState').hidden = true;
    view.fit(m.x0, m.y0, m.x1, m.y1);
    renderDemInfo();
    await loadContours();
    setMode('start');
    pointsChanged(true);
  }
  async function loadContours() {
    if (!S.meta) return;
    const interval = +$('selContour').value;
    const c = await call('contours', { interval });
    const toPath = (a) => { const p = new Path2D(); for (let i = 0; i < a.length; i += 4) { p.moveTo(a[i], a[i + 1]); p.lineTo(a[i + 2], a[i + 3]); } return p; };
    S.contour = { minor: toPath(c.minor), major: toPath(c.major), x0: c.x0, y0: c.y0 };
    view.requestRender();
  }

  function renderDemInfo() {
    const m = S.meta;
    const wM = m.x1 - m.x0, hM = m.y0 - m.y1;
    const rows = [
      ['ファイル', escapeHtml(m.name)],
      ['範囲', `${fmt(wM)} m × ${fmt(hM)} m（有効面積 ${fmt(m.validArea / 10000, 1)} ha）`],
      ['メッシュ', `${fmt(m.res, 2)} m（${fmt(m.w)} × ${fmt(m.h)}）`],
      ['データ型', m.dtype],
      ['標高', `${fmt(m.zmin, 1)} 〜 ${fmt(m.zmax, 1)} m`],
      ['解析格子', `${fmt(m.analysisRes, 2)} m（平滑化して勾配・水系を解析）`],
    ];
    let html = '<table class="info-table">' + rows.map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`).join('') + '</table>';
    if (m.decimated > 1) html += `<div class="info-warn">データが大きいため、${m.decimated} セルごとに間引いて読み込みました（${fmt(m.res, 2)} m メッシュ相当）。範囲を絞ると元の精度で解析できます。</div>`;
    if (!m.epsg) html += '<div class="info-warn">座標系を自動認識できませんでした。画面上部の「座標系」で、データの平面直角座標系（系番号）を選んでください。ルート探索は座標系を選ばなくても使えます。</div>';
    $('demInfo').innerHTML = html;
    $('demInfo').classList.remove('muted');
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
    $('selCrs').value = S.epsg || '';
    const badge = $('crsBadge');
    $('selCrs').classList.toggle('need', !S.epsg && !!S.meta);
    if (!S.meta) { badge.hidden = true; }
    else if (!S.epsg) { badge.hidden = false; badge.className = 'badge'; badge.textContent = '要選択'; }
    else { badge.hidden = false; badge.className = 'badge ok'; badge.textContent = auto ? '自動認識' : '手動設定'; }
    if (S.meta) renderDemInfo();
    view.requestRender();
  }

  /* ------------------------------------------------------------------ *
   * ルート設計
   * ------------------------------------------------------------------ */
  const MODE_HINT = {
    null: '「起点」「経由点」「終点」のボタンを押してから地図をクリックすると点を置けます。点はドラッグで移動、右クリックで削除できます。',
    start: '地図上で <b>起点</b>（林道・既設道との接続点）をクリックしてください。',
    via: '通過させたい <b>経由点</b> をクリックしてください（何点でも追加できます）。終わったら Esc キーかボタンをもう一度押します。',
    goal: '地図上で <b>終点</b>（到達したい場所）をクリックしてください。',
  };
  function setMode(mode) {
    if (!S.meta) mode = null;
    S.mode = mode;
    document.querySelectorAll('.tool').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    $('map').classList.toggle('placing', !!mode);
    $('modeHint').innerHTML = MODE_HINT[mode];
  }

  function pointsChanged(silent) {
    const list = $('pointList');
    const items = [];
    const row = (name, p, kind, idx) => `<li><span class="dot dot-${kind}"></span><span class="pname">${name}</span><span class="pcoord">X ${fmt(p[0], 1)} / Y ${fmt(p[1], 1)}</span><button title="削除" data-kind="${kind}" data-idx="${idx}">✕</button></li>`;
    if (S.pts.start) items.push(row('起点', S.pts.start, 'start', 0));
    S.pts.vias.forEach((p, i) => items.push(row(`経由点${i + 1}`, p, 'via', i)));
    if (S.pts.goal) items.push(row('終点', S.pts.goal, 'goal', 0));
    list.innerHTML = items.join('');
    $('btnRoute').disabled = !(S.pts.start && S.pts.goal) || S.busy;
    view.requestRender();
    if (silent) return;
    if (S.route || S.partial) { S.route = null; S.partial = null; showRouteResult(null); }
    if ($('chkAuto').checked && S.pts.start && S.pts.goal) runRoute();
  }

  function readParams() {
    const num = (id, def) => { const v = parseFloat($(id).value); return isFinite(v) ? v : def; };
    const P = {
      width: num('pWidth', 3.0),
      gradeStd: num('pGradeStd', 10),
      gradeMax: num('pGradeMax', 14),
      minRadius: num('pRadius', 6),
      steep35: $('pSteep').value,
      water: $('pWater').value,
    };
    if (P.gradeMax < P.gradeStd) P.gradeMax = P.gradeStd;
    return P;
  }
  function writeParams(P) {
    $('pWidth').value = Number(P.width).toFixed(1);
    $('pGradeStd').value = P.gradeStd; $('pGradeMax').value = P.gradeMax;
    $('pRadius').value = P.minRadius; $('pSteep').value = P.steep35; $('pWater').value = P.water;
  }

  let routeQueued = false;
  async function runRoute() {
    if (!(S.pts.start && S.pts.goal)) return;
    if (S.busy) { routeQueued = true; return; }
    const points = [S.pts.start, ...S.pts.vias, S.pts.goal];
    const params = readParams();
    await runBusy('ルートを探索中…', async (progress) => {
      const r = await call('route', { points, params }, progress);
      if (r.ok) { S.route = r; S.partial = null; }
      else { S.route = null; S.partial = r.partial && r.partial.length > 1 ? r.partial : null; }
      showRouteResult(r);
    });
    if (routeQueued) { routeQueued = false; runRoute(); }
  }
  function clearRoute() { S.route = null; S.partial = null; showRouteResult(null); }

  const FAIL = {
    outside: '起点・経由点・終点のいずれかが、データの範囲外または欠測の場所にあります。',
    blockedPoint: '指定した点が通行できない場所（傾斜35°以上で「通さない」設定の場所 等）にあります。点を少し動かしてください。',
    unreachable: '指定した条件を満たすルートが見つかりませんでした。',
    timeout: '探索に時間がかかりすぎたため中断しました。',
  };
  function showRouteResult(r) {
    const box = $('resultBox');
    S.hoverIdx = -1;
    if (!r) {
      box.className = 'muted small';
      box.innerHTML = 'ルートを探索すると、延長・勾配・危険箇所などの評価がここに表示されます。';
      chart.setData(null);
      $('profileEmpty').hidden = false;
      view.requestRender();
      return;
    }
    box.className = '';
    if (!r.ok) {
      const hints = r.reason === 'timeout'
        ? ['起点と終点の距離を縮める', '経由点を置いて区間を分ける']
        : ['途中に経由点を置いて、通したい斜面を指定する', '「探索条件」で縦断勾配の上限や最小回転半径を見直す', '傾斜35°以上を「なるべく避ける」にする', '終点を緩やかな場所へ動かす'];
      box.innerHTML = `<div class="result-msg ng"><b>${FAIL[r.reason] || 'ルートを作成できませんでした。'}</b>` +
        (S.partial ? '<br>赤い破線は、条件を守って到達できた最も近い地点までの経路です。' : '') +
        `<ul>${hints.map((h) => `<li>${h}</li>`).join('')}</ul></div>`;
      chart.setData(null);
      $('profileEmpty').hidden = false;
      view.requestRender();
      return;
    }
    const s = r.stats;
    const pct = (v) => (s.length ? ` <small>(${fmt(v / s.length * 100)}%)</small>` : '');
    const tag = (cls, t) => `<span class="tag ${cls}">${t}</span>`;
    const rows = [
      ['高低差', `${fmt(s.elevStart, 1)} → ${fmt(s.elevEnd, 1)} m <small>(${s.elevEnd >= s.elevStart ? '+' : ''}${fmt(s.elevEnd - s.elevStart, 1)})</small>`],
      ['平均縦断勾配', `${fmt(s.avgGrade, 1)}°`],
      ['最大縦断勾配', `${fmt(s.maxGrade, 1)}°` + (s.over14 > 0 ? tag('ng', '上限超') : s.maxGrade > s.gradeStd ? tag('warn', '標準超') : tag('ok', 'OK'))],
      [`${fmt(s.gradeStd, 1)}°超の区間`, `${fmt(s.over10)} m${pct(s.over10)}` + (s.over10 > 0 ? tag('warn', '短区間に') : '')],
      [`${fmt(s.gradeMax, 1)}°超の区間`, `${fmt(s.over14)} m` + (s.over14 > 0 ? tag('ng', '要確認') : tag('ok', 'なし'))],
      ['傾斜30〜35°の通過', `${fmt(s.steep30)} m`],
      ['傾斜35°以上の通過', `${fmt(s.steep35)} m` + (s.steep35 > 0 ? tag('ng', '構造物検討') : tag('ok', 'なし'))],
      ['想定切土高（最大）', `${fmt(s.maxCut, 1)} m` + (s.cutOver > 0 ? tag('warn', `1.5m超 ${fmt(s.cutOver)}m`) : tag('ok', 'OK'))],
      ['沢筋・水みちの横断', `${s.crossings} 箇所` + (s.crossings > 0 ? tag('warn', '洗い越し等') : '')],
      ['ヘアピンカーブ', `${s.hairpins} 箇所` + (s.hairpins > 0 ? tag('warn', '地盤を確認') : '')],
      ['急勾配とカーブの重なり', `${fmt(s.steepCurve)} m` + (s.steepCurve > 0 ? tag('warn', '拡幅・減速') : tag('ok', 'なし'))],
      ['路面と地盤の差（最大）', `${fmt(s.maxDev, 2)} m`],
    ];
    box.innerHTML =
      `<div class="result-head"><span class="big">${fmt(s.length)} m</span><span class="muted small">延長（斜距離 ${fmt(s.length3D)} m）</span></div>` +
      `<div class="stat-grid">${rows.map(([k, v]) => `<div>${k}</div><div class="v">${v}</div>`).join('')}</div>` +
      `<p class="note">縦断勾配は地盤高を路線に沿って約15mで均した「路面高の目安」から算出しています。想定切土高は幅員 ${fmt(s.width, 1)} m・片切片盛・切土のり勾配6分での概算です。探索格子 ${fmt(r.gridRes, 1)} m。</p>`;
    chart.setData(r.profile, s);
    $('profileEmpty').hidden = true;
    view.requestRender();
  }

  chart.onHover = (i) => { S.hoverIdx = i; view.requestRender(); };

  /* ------------------------------------------------------------------ *
   * 共通 UI
   * ------------------------------------------------------------------ */
  async function runBusy(text, fn) {
    S.busy = true;
    $('busy').hidden = false; $('busyText').textContent = text; $('busyBar').style.width = '0%';
    document.querySelectorAll('.tool').forEach((b) => (b.disabled = true));
    $('btnRoute').disabled = true;
    const progress = (t, r) => { if (t) $('busyText').textContent = t; if (r != null) $('busyBar').style.width = `${Math.round(r * 100)}%`; };
    try { await fn(progress); }
    catch (e) { console.error(e); toast(e.message || String(e), true); }
    finally {
      S.busy = false;
      $('busy').hidden = true;
      document.querySelectorAll('.tool').forEach((b) => (b.disabled = !S.meta));
      $('btnRoute').disabled = !(S.pts.start && S.pts.goal);
    }
  }
  let toastTimer = 0;
  function toast(msg, isError) {
    const t = $('toast');
    t.textContent = msg; t.className = 'toast' + (isError ? ' error' : ''); t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), isError ? 7000 : 4500);
  }
  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  function buildSlopeLegend() {
    $('slopeLegend').innerHTML = E.SLOPE_CLASSES.map((c) => `<span><i style="background:rgb(${c.rgb.join(',')})"></i>${c.label.replace('（原則回避）', '')}</span>`).join('');
  }

  function bindUi() {
    $('btnOpenDem').onclick = () => $('fileDem').click();
    $('fileDem').onchange = (e) => { loadFiles(e.target.files); e.target.value = ''; };
    $('btnSample').onclick = loadSample;
    document.querySelector('[data-action=open]').onclick = () => $('fileDem').click();
    document.querySelector('[data-action=sample]').onclick = loadSample;
    $('btnHelp').onclick = () => $('dlgHelp').showModal();
    $('selCrs').onchange = (e) => setCrs(e.target.value, false);

    ['lyShade', 'lySlope', 'lyContour', 'lyStream', 'opShade', 'opSlope', 'opStream'].forEach((id) => $(id).addEventListener('input', () => view.requestRender()));
    $('selContour').onchange = () => loadContours().catch((e) => toast(e.message, true));
    $('selBase').onchange = (e) => {
      tiles.source = e.target.value || null;
      $('attribution').hidden = !tiles.source;
      if (tiles.source && !S.epsg) toast(S.meta ? '背景地図を重ねるには、画面上部で座標系を選んでください。' : '地形データを読み込むと背景地図が表示されます。', true);
      view.requestRender();
    };

    document.querySelectorAll('.tool').forEach((b) => {
      b.disabled = true;
      b.onclick = () => setMode(S.mode === b.dataset.mode ? null : b.dataset.mode);
    });
    $('pointList').onclick = (e) => {
      const b = e.target.closest('button[data-kind]');
      if (b && !S.busy) removePoint(b.dataset.kind, +b.dataset.idx);
    };
    $('btnRoute').onclick = runRoute;
    $('btnClear').onclick = () => { if (S.busy) return; S.pts = { start: null, vias: [], goal: null }; clearRoute(); pointsChanged(true); setMode(S.meta ? 'start' : null); };

    // 探索条件（ブラウザに保存）
    const saveParams = () => { try { localStorage.setItem(PARAM_KEY, JSON.stringify(readParams())); } catch (e) { /* 保存不可 */ } };
    ['pWidth', 'pGradeStd', 'pGradeMax', 'pRadius', 'pSteep', 'pWater'].forEach((id) => $(id).addEventListener('change', () => {
      saveParams();
      if (S.route || S.partial) toast('探索条件を変更しました。「ルートを探索」で再計算できます。');
    }));
    $('btnResetParams').onclick = () => { writeParams(E.DEFAULT_PARAMS); saveParams(); };
    try { const saved = JSON.parse(localStorage.getItem(PARAM_KEY)); if (saved) writeParams(Object.assign({}, E.DEFAULT_PARAMS, saved)); } catch (e) { /* 無視 */ }

    $('zoomIn').onclick = () => view.zoomAt(view.w / 2, view.h / 2, 1.5);
    $('zoomOut').onclick = () => view.zoomAt(view.w / 2, view.h / 2, 1 / 1.5);
    $('zoomFit').onclick = () => { const m = S.meta; if (m) view.fit(m.x0, m.y0, m.x1, m.y1); };
    $('btnProfileToggle').onclick = () => {
      const p = $('profilePanel');
      p.classList.toggle('collapsed');
      $('btnProfileToggle').textContent = p.classList.contains('collapsed') ? '▴' : '▾';
    };
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('dlgHelp').open) setMode(null);
    });

    // ドラッグ＆ドロップ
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
    buildSlopeLegend();
    bindUi();
    setMode(null);
    updateScaleBar();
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
})();
