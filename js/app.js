/*
 * 作業道NAVI メイン（画面操作・描画・Worker との連携）
 *  - 路線は複数（幹線＋支線）を持ち、一覧で選んだ路線を編集・評価する
 *  - 既設路網（読込データ）・既設作業道の候補（DEMから推定）・設計済み路線へ点をスナップできる
 *  - 通行禁止エリア（多角形・ブラシ・ファイル）を避けて探索する
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const E = window.SDEngine;
  const fmt = (v, d = 0) => (v == null || v !== v ? '-' : Number(v).toLocaleString('ja-JP', { minimumFractionDigits: d, maximumFractionDigits: d }));
  const PARAM_KEY = 'sagyodo-navi.params.v1';
  const ROUTE_COLORS = ['#1c64d6', '#8a3ffc', '#00897b', '#c2185b', '#6d4c41', '#e67700', '#3b5bdb', '#2b8a3e'];
  const SNAP_PX = 14;      // スナップの吸着距離（画面ピクセル）
  const MIN_LEN = 1;       // これ未満の延長（m）は評価の警告に数えない（計算上の端数）
  const AREA_STYLE = { fill: 'rgba(214, 51, 108, .28)', stroke: '#c2255c' };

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
    img: { shade: null, slope: null, stream: null, roads: null }, // {bmp, x0, y0, w, h, res}
    roads: null,            // 既設作業道の候補 {mask, w, h, res, x0, y0, count, length}
    contour: null,          // {minor: Path2D, major: Path2D, x0, y0}
    network: null,          // 既設路網 {lines:[{pts, name}], name}
    areas: [],              // 回避エリア {id, type:'polygon', rings, name} | {id, type:'brush', pts, r, name}
    routes: [],             // 路線 {id, name, color, parent, pts:{start, vias, goal}, result, partial, fail}
    sel: null,              // 選択中の路線 id
    mode: null,             // 'start' | 'via' | 'goal' | 'branch' | 'poly' | 'brush' | null
    draft: null,            // 描画中のエリア {type:'polygon', pts} | {type:'brush', pts, r}
    snap: null,             // カーソル位置のスナップ候補 {p, kind, routeId, label}
    cursor: null,           // カーソルの world 座標
    hoverIdx: -1,
    busy: false,
  };
  let nextId = 1;

  const view = new MapView($('map'));
  const tiles = new TileLayer(view);
  const chart = new ProfileChart($('profileCanvas'));

  const selRoute = () => S.routes.find((r) => r.id === S.sel) || null;
  const routeById = (id) => S.routes.find((r) => r.id === id) || null;

  /* ------------------------------------------------------------------ *
   * 幾何ユーティリティ
   * ------------------------------------------------------------------ */
  /** 折れ線上の最近傍点 → {p, d, t(累積距離)} */
  function nearestOnLine(pts, x, y) {
    let best = null, acc = 0;
    for (let i = 0; i + 1 < pts.length; i++) {
      const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
      const t = L2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L2)) : 0;
      const px = ax + t * dx, py = ay + t * dy, d = Math.hypot(x - px, y - py);
      if (!best || d < best.d) best = { p: [px, py], d, t: acc + t * Math.sqrt(L2) };
      acc += Math.sqrt(L2);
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
  function pointInArea(a, x, y) {
    if (a.type === 'polygon') return pointInRings(a.rings, x, y);
    if (a.pts.length === 1) return Math.hypot(x - a.pts[0][0], y - a.pts[0][1]) <= a.r;
    const n = nearestOnLine(a.pts, x, y);
    return n && n.d <= a.r;
  }
  function areaBBox(a) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const pad = a.type === 'brush' ? a.r : 0;
    for (const ring of a.type === 'polygon' ? a.rings : [a.pts]) for (const [x, y] of ring) {
      x0 = Math.min(x0, x - pad); x1 = Math.max(x1, x + pad); y0 = Math.min(y0, y - pad); y1 = Math.max(y1, y + pad);
    }
    return [x0, y0, x1, y1];
  }
  function areaSize(a) {
    if (a.type === 'brush') {
      let L = 0;
      for (let i = 1; i < a.pts.length; i++) L += Math.hypot(a.pts[i][0] - a.pts[i - 1][0], a.pts[i][1] - a.pts[i - 1][1]);
      return L * 2 * a.r + Math.PI * a.r * a.r;
    }
    let A = 0;
    for (const ring of a.rings) {
      let s = 0;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) s += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
      A += s / 2;
    }
    return Math.abs(A);
  }
  const lineOf = (r) => (r.result ? r.result.line : null);
  function lineHitsArea(line, a) {
    if (!line) return false;
    const [x0, y0, x1, y1] = areaBBox(a);
    return line.some(([x, y]) => x >= x0 && x <= x1 && y >= y0 && y <= y1 && pointInArea(a, x, y));
  }
  function insideDem(x, y) {
    const m = S.meta;
    return m && x >= m.x0 && x <= m.x1 && y <= m.y0 && y >= m.y1;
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

  /* ------------------------------------------------------------------ *
   * スナップ（設計済み路線 → 既設路網 → 既設作業道の候補 の順に優先）
   * ------------------------------------------------------------------ */
  function findSnap(x, y, exclude) {
    const tol = SNAP_PX / view.scale;
    let best = null;
    for (const r of S.routes) {
      const line = lineOf(r);
      if (!line || (exclude && exclude.has(r.id))) continue;
      const n = nearestOnLine(line, x, y);
      if (n && n.d <= tol && (!best || n.d < best.d)) best = { p: n.p, d: n.d, kind: 'route', routeId: r.id, label: `${r.name}から分岐` };
    }
    if (best) return best;
    if (S.network && $('lyNetwork').checked) {
      for (const l of S.network.lines) {
        const n = nearestOnLine(l.pts, x, y);
        if (n && n.d <= tol && (!best || n.d < best.d)) best = { p: n.p, d: n.d, kind: 'network', label: l.name ? `既設路網（${l.name}）に接続` : '既設路網に接続' };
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
        if (d <= tol) return { p, d, kind: 'cand', label: '既設作業道の候補に接続' };
      }
    }
    return null;
  }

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
  function pathOf(ctx, v, pts, close) {
    ctx.beginPath();
    pts.forEach(([x, y], i) => { const [sx, sy] = v.toScreen(x, y); i ? ctx.lineTo(sx, sy) : ctx.moveTo(sx, sy); });
    if (close) ctx.closePath();
  }

  view.layers.push(
    (ctx, v) => tiles.draw(ctx, v),
    (ctx, v) => { if ($('lyShade').checked) drawRaster(ctx, v, S.img.shade, opac('opShade') * (tiles.source ? 0.5 : 1), true); },
    (ctx, v) => { if ($('lySlope').checked) drawRaster(ctx, v, S.img.slope, opac('opSlope'), false); },
    (ctx, v) => { if ($('lyStream').checked) drawRaster(ctx, v, S.img.stream, opac('opStream'), false); },
    drawContours,
    (ctx, v) => { if ($('lyRoads').checked) drawRaster(ctx, v, S.img.roads, opac('opRoads'), false); },
    drawNetwork,
    drawAreas,
    drawRoutes,
    drawMarkers,
    drawOverlay,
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

  function drawNetwork(ctx, v) {
    if (!S.network || !$('lyNetwork').checked) return;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    for (const [w, col] of [[6, 'rgba(255,255,255,.9)'], [3, '#3b2a1a']]) {
      ctx.lineWidth = w; ctx.strokeStyle = col;
      for (const l of S.network.lines) { pathOf(ctx, v, l.pts); ctx.stroke(); }
    }
  }

  function brushPath(ctx, v, a) {
    pathOf(ctx, v, a.pts.length > 1 ? a.pts : [a.pts[0], a.pts[0]]);
  }
  function drawAreas(ctx, v) {
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    const list = S.draft && S.draft.type === 'brush' ? S.areas.concat([S.draft]) : S.areas;
    // ブラシは重なりで濃くならないよう別キャンバスに描いてから重ねる（輪郭線 → 塗り）
    const brushes = list.filter((a) => a.type === 'brush');
    if (brushes.length) {
      const off = offscreen(ctx.canvas);
      const oc = off.getContext('2d');
      oc.setTransform(v.dpr, 0, 0, v.dpr, 0, 0);
      oc.clearRect(0, 0, v.w, v.h);
      oc.lineCap = 'round'; oc.lineJoin = 'round';
      oc.strokeStyle = AREA_STYLE.stroke;
      for (const a of brushes) { brushPath(oc, v, a); oc.lineWidth = 2 * a.r * v.scale + 3; oc.stroke(); }
      oc.globalCompositeOperation = 'destination-out';
      for (const a of brushes) { brushPath(oc, v, a); oc.lineWidth = 2 * a.r * v.scale; oc.stroke(); }
      oc.globalCompositeOperation = 'source-over';
      ctx.drawImage(off, 0, 0, v.w, v.h);
      oc.clearRect(0, 0, v.w, v.h);
      oc.strokeStyle = 'rgba(214, 51, 108, 1)';
      for (const a of brushes) { brushPath(oc, v, a); oc.lineWidth = 2 * a.r * v.scale; oc.stroke(); }
      ctx.globalAlpha = 0.28;
      ctx.drawImage(off, 0, 0, v.w, v.h);
      ctx.globalAlpha = 1;
    }
    for (const a of list) {
      if (a.type !== 'polygon') continue;
      ctx.beginPath();
      for (const ring of a.rings) {
        ring.forEach(([x, y], i) => { const [sx, sy] = v.toScreen(x, y); i ? ctx.lineTo(sx, sy) : ctx.moveTo(sx, sy); });
        ctx.closePath();
      }
      ctx.fillStyle = AREA_STYLE.fill; ctx.fill('evenodd');
      ctx.strokeStyle = AREA_STYLE.stroke; ctx.lineWidth = 1.8; ctx.setLineDash([6, 4]); ctx.stroke(); ctx.setLineDash([]);
    }
  }
  let offCanvas = null;
  function offscreen(main) {
    if (!offCanvas) offCanvas = document.createElement('canvas');
    if (offCanvas.width !== main.width || offCanvas.height !== main.height) { offCanvas.width = main.width; offCanvas.height = main.height; }
    return offCanvas;
  }

  function gradeColor(g, st) {
    const a = Math.abs(g);
    return a <= st.gradeStd ? '#2e9d5b' : a <= st.gradeMax ? '#f08c00' : '#d6336c';
  }
  function drawRoutes(ctx, v) {
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    const sel = selRoute();
    // 非選択の路線（路線色）→ 選択中の路線（勾配で色分け）の順に描く
    for (const r of S.routes) {
      if (r === sel) continue;
      if (r.partial) drawPartial(ctx, v, r.partial, r.color);
      const line = lineOf(r);
      if (!line) continue;
      pathOf(ctx, v, line);
      ctx.strokeStyle = 'rgba(255,255,255,.95)'; ctx.lineWidth = 6.5; ctx.stroke();
      ctx.strokeStyle = r.color; ctx.lineWidth = 3.5; ctx.stroke();
    }
    if (!sel) return;
    if (sel.partial) drawPartial(ctx, v, sel.partial, '#d6336c');
    if (!sel.result) return;
    const p = sel.result.profile, n = p.x.length, st = sel.result.stats;
    ctx.beginPath();
    for (let i = 0; i < n; i++) { const [sx, sy] = v.toScreen(p.x[i], p.y[i]); i ? ctx.lineTo(sx, sy) : ctx.moveTo(sx, sy); }
    ctx.strokeStyle = 'rgba(255,255,255,.95)'; ctx.lineWidth = 8; ctx.stroke();
    ctx.strokeStyle = 'rgba(0,0,0,.28)'; ctx.lineWidth = 9.5; ctx.globalCompositeOperation = 'destination-over'; ctx.stroke();
    ctx.globalCompositeOperation = 'source-over';
    ctx.lineWidth = 4.5;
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
      const isSel = r === sel, P = r.pts;
      const small = !isSel;
      if (P.start) list.push({ route: r, kind: 'start', idx: 0, p: P.start, color: '#1f9d55', label: r.parent != null ? '分' : '起', small });
      if (isSel) P.vias.forEach((p, i) => list.push({ route: r, kind: 'via', idx: i, p, color: '#2b6cd6', label: String(i + 1) }));
      if (P.goal) list.push({ route: r, kind: 'goal', idx: 0, p: P.goal, color: '#d9480f', label: '終', small });
    }
    // 選択中の路線を最前面に
    return list.filter((m) => m.small).concat(list.filter((m) => !m.small));
  }
  function drawMarkers(ctx, v) {
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const m of markerList()) {
      const [sx, sy] = v.toScreen(m.p[0], m.p[1]);
      const rad = m.small ? 7.5 : 11;
      ctx.beginPath(); ctx.arc(sx, sy, rad, 0, Math.PI * 2);
      ctx.fillStyle = m.color; ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = 4; ctx.fill();
      ctx.shadowBlur = 0; ctx.lineWidth = m.small ? 2 : 2.5; ctx.strokeStyle = m.small ? m.route.color : '#fff'; ctx.stroke();
      ctx.font = `bold ${m.small ? 9 : 11}px system-ui, sans-serif`;
      ctx.fillStyle = '#fff'; ctx.fillText(m.label, sx, sy + 0.5);
    }
  }

  /** スナップ候補・描画中の多角形・ブラシのプレビュー */
  function drawOverlay(ctx, v) {
    const d = S.draft;
    if (d && d.type === 'polygon' && d.pts.length) {
      const pts = S.cursor ? d.pts.concat([S.cursor]) : d.pts;
      pathOf(ctx, v, pts, pts.length > 2);
      ctx.fillStyle = 'rgba(214, 51, 108, .15)'; if (pts.length > 2) ctx.fill();
      ctx.strokeStyle = AREA_STYLE.stroke; ctx.lineWidth = 2; ctx.setLineDash([6, 4]); ctx.stroke(); ctx.setLineDash([]);
      d.pts.forEach(([x, y], i) => {
        const [sx, sy] = v.toScreen(x, y);
        ctx.beginPath(); ctx.arc(sx, sy, i === 0 ? 6 : 4, 0, Math.PI * 2);
        ctx.fillStyle = i === 0 ? '#fff' : AREA_STYLE.stroke; ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = AREA_STYLE.stroke; ctx.stroke();
      });
    }
    if (S.mode === 'brush' && S.cursor && !d) {
      const [sx, sy] = v.toScreen(S.cursor[0], S.cursor[1]);
      ctx.beginPath(); ctx.arc(sx, sy, Math.max(2, +$('brushR').value * v.scale), 0, Math.PI * 2);
      ctx.strokeStyle = AREA_STYLE.stroke; ctx.lineWidth = 1.5; ctx.setLineDash([4, 3]); ctx.stroke(); ctx.setLineDash([]);
    }
    const sn = S.snap;
    if (sn) {
      const [sx, sy] = v.toScreen(sn.p[0], sn.p[1]);
      ctx.beginPath(); ctx.arc(sx, sy, 9, 0, Math.PI * 2);
      ctx.lineWidth = 4; ctx.strokeStyle = 'rgba(0,0,0,.35)'; ctx.stroke();
      ctx.lineWidth = 2.5; ctx.strokeStyle = '#fff'; ctx.stroke();
      ctx.font = 'bold 12px system-ui, sans-serif';
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      const tw = ctx.measureText(sn.label).width;
      ctx.fillStyle = 'rgba(31, 42, 36, .88)';
      ctx.beginPath(); ctx.roundRect(sx + 14, sy - 11, tw + 14, 22, 6); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.fillText(sn.label, sx + 21, sy);
    }
  }

  /* ------------------------------------------------------------------ *
   * 地図操作
   * ------------------------------------------------------------------ */
  view.hitTest = (sx, sy) => {
    if (S.mode === 'poly' || S.mode === 'brush') return null;
    const list = markerList();
    for (let i = list.length - 1; i >= 0; i--) {
      const [mx, my] = view.toScreen(list[i].p[0], list[i].p[1]);
      if (Math.hypot(mx - sx, my - sy) <= (list[i].small ? 10 : 13)) return list[i];
    }
    return null;
  };
  view.onDragHandle = (m, x, y, phase) => {
    if (S.sel !== m.route.id) selectRoute(m.route.id, true);
    let p = [x, y], snap = null;
    if (m.kind === 'start' || m.kind === 'goal') {
      snap = findSnap(x, y, descendants(m.route));
      if (snap) p = snap.p;
    }
    S.snap = phase === 'end' ? null : snap;
    setPoint(m.route, m.kind, m.idx, p);
    if (m.kind === 'start' && phase === 'end') m.route.parent = snap && snap.kind === 'route' ? snap.routeId : null;
    view.requestRender();
    if (phase === 'end') pointsChanged(m.route);
  };
  view.onClick = (x, y, ev) => {
    if (!S.meta || S.busy) return;
    if (S.mode === 'poly') { addPolyVertex(x, y, ev); return; }
    if (S.mode === 'brush') return;
    if (!S.mode) { pickRouteAt(x, y); return; }
    if (!insideDem(x, y)) { toast('データの範囲外です。地形データのある場所をクリックしてください。', true); return; }
    if (S.mode === 'branch') {
      const snap = findSnap(x, y);
      const r = addRoute(snap && snap.kind === 'route' ? snap.routeId : null);
      r.pts.start = snap ? snap.p : [x, y];
      S.snap = null;
      setMode('goal');
      pointsChanged(r);
      return;
    }
    let r = selRoute();
    if (!r) r = addRoute(null);
    if (S.mode === 'start') {
      const snap = findSnap(x, y, descendants(r));
      r.pts.start = snap ? snap.p : [x, y];
      r.parent = snap && snap.kind === 'route' ? snap.routeId : null;
      setMode(r.pts.goal ? null : 'goal');
    } else if (S.mode === 'goal') {
      const snap = findSnap(x, y, descendants(r));
      r.pts.goal = snap ? snap.p : [x, y];
      setMode(null);
    } else if (S.mode === 'via') r.pts.vias.push([x, y]);
    S.snap = null;
    pointsChanged(r);
  };
  view.onContext = (x, y, sx, sy) => {
    if (S.busy) return;
    if (S.mode === 'poly' && S.draft) { undoPolyVertex(); return; }
    const m = view.hitTest(sx, sy);
    if (m) { removePoint(m.route, m.kind, m.idx); return; }
    for (let i = S.areas.length - 1; i >= 0; i--) {
      const a = S.areas[i];
      if (pointInArea(a, x, y)) {
        if (confirm(`回避エリア「${a.name}」を削除しますか？`)) removeArea(a.id);
        return;
      }
    }
  };
  view.onViewChange = updateScaleBar;

  function pickRouteAt(x, y) {
    const tol = 8 / view.scale;
    let best = null;
    for (const r of S.routes) {
      const line = lineOf(r) || r.partial;
      if (!line || line.length < 2) continue;
      const n = nearestOnLine(line, x, y);
      if (n.d <= tol && (!best || n.d < best.d)) best = { r, d: n.d };
    }
    if (best && best.r.id !== S.sel) selectRoute(best.r.id);
  }

  function setPoint(r, kind, idx, p) {
    if (kind === 'start') r.pts.start = p; else if (kind === 'goal') r.pts.goal = p; else r.pts.vias[idx] = p;
  }
  function removePoint(r, kind, idx) {
    if (kind === 'start') { r.pts.start = null; r.parent = null; } else if (kind === 'goal') r.pts.goal = null; else r.pts.vias.splice(idx, 1);
    pointsChanged(r);
  }

  // カーソル位置の情報（問い合わせは1件ずつ）＋スナップ候補の表示
  let qBusy = false, qNext = null;
  view.onHover = (x, y) => {
    if (!S.meta) return;
    if (x == null) {
      $('statusInfo').textContent = '—';
      S.cursor = null; S.snap = null; view.requestRender();
      return;
    }
    S.cursor = [x, y];
    const r = selRoute();
    const snapMode = S.mode === 'branch' || ((S.mode === 'start' || S.mode === 'goal') && !S.busy);
    const ns = snapMode ? findSnap(x, y, S.mode === 'branch' || !r ? null : descendants(r)) : null;
    if (ns || S.snap || S.mode === 'poly' || S.mode === 'brush') { S.snap = ns; view.requestRender(); }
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
    if (S.areas.some((a) => pointInArea(a, x, y))) parts.push('回避エリア内');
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
   * 地形データ読込
   * ------------------------------------------------------------------ */
  async function loadFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length || S.busy) return;
    if (!files.some((f) => /\.tiff?$/i.test(f.name))) {
      if (S.meta && files.some((f) => /\.(zip|shp|geojson|json)$/i.test(f.name))) { loadNetwork(files); return; }
      toast('GeoTIFF（.tif / .tiff）ファイルを選んでください。', true);
      return;
    }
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
      toast('サンプル地形（架空の山腹）を読み込みました。紫色は地形から推定した既設作業道の候補です。「起点」「終点」を置いてルートを探索してみましょう。');
    });
  }
  async function toBitmap(buf, w, h) {
    return createImageBitmap(new ImageData(new Uint8ClampedArray(buf.buffer || buf), w, h));
  }
  async function applyDem(v) {
    const m = v.meta;
    S.meta = m;
    const d = v.display, s = v.stream, rd = v.roads;
    const im = (buf, g) => toBitmap(buf, g.w, g.h).then((bmp) => ({ bmp, x0: g.x0, y0: g.y0, w: g.w, h: g.h, res: g.res }));
    S.img.shade = await im(d.shade, d);
    S.img.slope = await im(d.slope, d);
    S.img.stream = await im(s.img, s);
    S.img.roads = await im(rd.img, rd);
    S.roads = { mask: rd.mask, w: rd.w, h: rd.h, res: rd.res, x0: rd.x0, y0: rd.y0, count: rd.count, length: rd.length };
    S.network = null;
    S.areas = [];
    S.draft = null;
    resetRoutes();
    setCrs(m.epsg, !!m.epsg);
    $('emptyState').hidden = true;
    view.fit(m.x0, m.y0, m.x1, m.y1);
    renderDemInfo();
    renderNetworkInfo();
    renderAreaList();
    await loadContours();
    setMode('start');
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
   * 既設路網・回避エリアのファイル読込
   * ------------------------------------------------------------------ */
  /** 地形データに座標系がなく、ファイル側にある場合はそれを採用する（読込が成功してから呼ぶ） */
  function adoptCrs(res) {
    if (S.epsg || !res.suggestedEpsg) return;
    setCrs(res.suggestedEpsg, true);
    const c = CRS.BY_EPSG[res.suggestedEpsg];
    res.notes.push(`座標系をファイルの情報から「${c ? c.label : 'EPSG:' + res.suggestedEpsg}」に設定しました。`);
  }
  function overlapsDem(ptsList) {
    const m = S.meta;
    return ptsList.some((pts) => pts.some(([x, y]) => x >= m.x0 && x <= m.x1 && y <= m.y0 && y >= m.y1));
  }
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
      if (!lines.length) throw new Error(polys ? '線データが見つかりませんでした（面データは「回避エリア」の「ファイルから読み込む」で読み込めます）。' : '線データが見つかりませんでした。');
      if (!overlapsDem(lines.map((l) => l.pts))) throw new Error('読み込んだ路網が地形データの範囲と重なっていません。座標系（系番号）が正しいか確認してください。');
      let len = 0;
      for (const l of lines) for (let i = 1; i < l.pts.length; i++) len += Math.hypot(l.pts[i][0] - l.pts[i - 1][0], l.pts[i][1] - l.pts[i - 1][1]);
      adoptCrs(res);
      S.network = { lines, name: files.length === 1 ? files[0].name : `${files[0].name} ほか`, length: len };
      $('lyNetwork').checked = true;
      renderNetworkInfo();
      view.requestRender();
      toast(`既設路網を読み込みました（${fmt(lines.length)} 本・約 ${fmt(len)} m）。起点を線の近くに置くと線の上に吸い付きます。` + (res.notes.length ? ' ' + res.notes.join(' ') : ''));
    } catch (e) {
      console.error(e);
      toast(e.message || String(e), true);
    }
  }
  async function loadAreaFile(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length || !S.meta || S.busy) return;
    try {
      const res = await VectorIO.readVectorFiles(files, S.epsg);
      const added = [];
      for (const f of res.features) {
        if (f.kind !== 'polygon') continue;
        const name = VectorIO.featureName(f.props) || `読込エリア${S.areas.length + added.length + 1}`;
        added.push({ id: nextId++, type: 'polygon', rings: f.parts, name });
      }
      if (!added.length) throw new Error('面（ポリゴン）データが見つかりませんでした。');
      if (!overlapsDem(added.flatMap((a) => a.rings))) throw new Error('読み込んだエリアが地形データの範囲と重なっていません。座標系（系番号）が正しいか確認してください。');
      adoptCrs(res);
      for (const a of added) S.areas.push(a);
      areasChanged(added, [`回避エリアを ${added.length} 件読み込みました。`].concat(res.notes).join(' '));
    } catch (e) {
      console.error(e);
      toast(e.message || String(e), true);
    }
  }
  function renderNetworkInfo() {
    const n = S.network;
    $('btnClearNetwork').hidden = !n;
    $('networkInfo').innerHTML = n
      ? `<b>${escapeHtml(n.name)}</b>：${fmt(n.lines.length)} 本・約 ${fmt(n.length)} m（黒茶色の線）`
      : '林道・既設作業道の線データを読み込むと、起点をその線の上にぴったり合わせられます（スナップ）。';
    $('networkInfo').classList.toggle('muted', !n);
    const R = S.roads;
    $('roadsInfo').innerHTML = !R ? ''
      : R.count ? `地形（DEM）から <b>既設作業道の候補</b>を ${fmt(R.count)} 箇所・約 ${fmt(Math.round(R.length / 10) * 10)} m 検出しました（紫色）。起点の接続先にも使えます。`
        : '地形（DEM）から既設作業道の候補は検出されませんでした。';
  }

  /* ------------------------------------------------------------------ *
   * 回避エリア（描画・一覧）
   * ------------------------------------------------------------------ */
  function addPolyVertex(x, y) {
    const d = S.draft;
    if (d && d.pts.length >= 3) {
      const [fx, fy] = view.toScreen(d.pts[0][0], d.pts[0][1]), [sx, sy] = view.toScreen(x, y);
      if (Math.hypot(fx - sx, fy - sy) <= 10) { finishPolygon(); return; }
    }
    if (!d) S.draft = { type: 'polygon', pts: [] };
    S.draft.pts.push([x, y]);
    updateModeHint();
    view.requestRender();
  }
  function undoPolyVertex() {
    if (!S.draft) return;
    S.draft.pts.pop();
    if (!S.draft.pts.length) S.draft = null;
    updateModeHint();
    view.requestRender();
  }
  function finishPolygon() {
    const d = S.draft;
    if (!d || d.pts.length < 3) { toast('多角形は3点以上で囲んでください。', true); return; }
    S.draft = null;
    const a = { id: nextId++, type: 'polygon', rings: [d.pts], name: `エリア${S.areas.length + 1}` };
    S.areas.push(a);
    areasChanged([a]);
    updateModeHint();
  }
  function brushPaint(x, y, phase) {
    if (phase === 'start') {
      if (!S.meta || S.busy) return;
      S.draft = { type: 'brush', pts: [[x, y]], r: +$('brushR').value };
    } else if (!S.draft || S.draft.type !== 'brush') {
      return;
    } else if (phase === 'move') {
      const last = S.draft.pts[S.draft.pts.length - 1];
      if (Math.hypot(x - last[0], y - last[1]) >= Math.max(0.5, S.draft.r / 3)) S.draft.pts.push([x, y]);
    } else {
      const d = S.draft;
      S.draft = null;
      if (x === x) d.pts.push([x, y]);
      const a = { id: nextId++, type: 'brush', pts: d.pts, r: d.r, name: `ブラシ${S.areas.length + 1}` };
      S.areas.push(a);
      areasChanged([a]);
    }
    S.cursor = x === x ? [x, y] : null;
    view.requestRender();
  }
  function removeArea(id) {
    const a = S.areas.find((x) => x.id === id);
    if (!a) return;
    S.areas = S.areas.filter((x) => x.id !== id);
    renderAreaList();
    view.requestRender();
    // 削除したエリアの近くを通る路線・探索できなかった路線を引き直す
    const [x0, y0, x1, y1] = areaBBox(a), m = 100;
    const ids = S.routes.filter((r) => !r.result && r.fail
      || (lineOf(r) || []).some(([x, y]) => x > x0 - m && x < x1 + m && y > y0 - m && y < y1 + m)).map((r) => r.id);
    if (ids.length && $('chkAuto').checked) requestRoutes(ids);
  }
  /** エリアの追加後：重なる路線と、エリアの外になった失敗路線を再探索 */
  function areasChanged(added, msg) {
    renderAreaList();
    view.requestRender();
    const hits = S.routes.filter((r) => added.some((a) => lineHitsArea(lineOf(r), a)));
    if (hits.length && $('chkAuto').checked) {
      toast((msg ? msg + ' ' : '') + `回避エリアに重なる路線（${hits.map((r) => r.name).join('・')}）を引き直します。`);
      requestRoutes(hits.map((r) => r.id));
    } else if (hits.length) {
      toast((msg ? msg + ' ' : '') + `回避エリアに重なる路線があります（${hits.map((r) => r.name).join('・')}）。「ルートを探索」で引き直してください。`, true);
    } else if (msg) toast(msg);
  }
  function renderAreaList() {
    $('areaList').innerHTML = S.areas.map((a) => {
      const size = areaSize(a);
      return `<li><i class="area-sw"></i><span class="iname">${escapeHtml(a.name)}</span>` +
        `<span class="imeta">${size >= 10000 ? fmt(size / 10000, 2) + ' ha' : fmt(size) + ' m²'}</span>` +
        `<button class="del" title="削除" data-area="${a.id}">✕</button></li>`;
    }).join('');
  }
  function areasPayload() {
    return S.areas.map((a) => (a.type === 'polygon' ? { type: 'polygon', rings: a.rings } : { type: 'brush', pts: a.pts, r: a.r }));
  }

  /* ------------------------------------------------------------------ *
   * 路線（幹線・支線）
   * ------------------------------------------------------------------ */
  function newRoute(parent) {
    const n = S.routes.length;
    const name = n === 0 ? '幹線' : `支線${S.routes.filter((r) => /^支線\d+$/.test(r.name)).reduce((mx, r) => Math.max(mx, +r.name.slice(2)), 0) + 1}`;
    return { id: nextId++, name, color: ROUTE_COLORS[n % ROUTE_COLORS.length], parent, pts: { start: null, vias: [], goal: null }, result: null, partial: null, fail: null };
  }
  function addRoute(parent) {
    const r = newRoute(parent);
    S.routes.push(r);
    selectRoute(r.id, true);
    return r;
  }
  function resetRoutes() {
    routeQueue.clear();
    S.routes = [];
    S.sel = null;
    addRoute(null);
  }
  function selectRoute(id, keepMode) {
    S.sel = id;
    S.hoverIdx = -1;
    if (!keepMode && S.mode && ['start', 'via', 'goal'].includes(S.mode)) setMode(null);
    renderRoutePanel();
  }
  function deleteRoute(id) {
    const r = routeById(id);
    if (!r) return;
    if ((r.result || r.pts.start) && !confirm(`「${r.name}」を削除しますか？`)) return;
    for (const c of S.routes) if (c.parent === id) c.parent = null;
    S.routes = S.routes.filter((x) => x.id !== id);
    routeQueue.delete(id);
    if (!S.routes.length) { addRoute(null); return; }
    if (S.sel === id) selectRoute(S.routes[0].id);
    else renderRoutePanel();
  }

  const MODE_HINT = {
    null: '「起点」「経由点」「終点」のボタンを押してから地図をクリックすると、選択中の路線に点を置けます。点はドラッグで移動、右クリックで削除。地図上の路線をクリックすると選択できます。',
    start: '地図上で <b>起点</b>（林道・既設道との接続点）をクリックしてください。既設路網や候補の近くでは線の上に吸い付きます。',
    via: '通過させたい <b>経由点</b> をクリックしてください（何点でも追加できます）。終わったら Esc キーかボタンをもう一度押します。',
    goal: '地図上で <b>終点</b>（到達したい場所）をクリックしてください。',
    branch: '<b>分岐点</b>をクリックしてください。設計した路線・既設路網・既設作業道の候補（紫）の近くでは線の上に吸い付きます。続けて支線の終点を指定します。',
    poly: '地図をクリックして <b>回避エリアの頂点</b> を置きます。最初の点をクリックするか Enter で確定、右クリック／Backspace で1つ戻す、Esc で中止。',
    brush: '地図上を <b>ドラッグして回避エリアを塗り</b>ます（地図の移動は描画を解除してから）。太さは下のスライダーで変えられます。',
  };
  function setMode(mode) {
    if (!S.meta) mode = null;
    if (S.mode === 'poly' && mode !== 'poly') S.draft = null;
    S.mode = mode;
    S.snap = null;
    document.querySelectorAll('.tool').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    $('btnAddBranch').classList.toggle('btn-primary', mode === 'branch');
    $('map').classList.toggle('placing', !!mode && mode !== 'brush');
    $('map').classList.toggle('painting', mode === 'brush');
    $('brushRow').hidden = mode !== 'brush';
    view.onPaint = mode === 'brush' ? brushPaint : null;
    updateModeHint();
    view.requestRender();
  }
  function updateModeHint() {
    let h = MODE_HINT[S.mode];
    if (S.mode === 'poly' && S.draft) h += `<br>（現在 ${S.draft.pts.length} 点）`;
    $('modeHint').innerHTML = h;
  }

  function renderRoutePanel() {
    const sel = selRoute();
    $('routeList').innerHTML = S.routes.map((r) => {
      let meta;
      if (r.result) meta = `${fmt(r.result.stats.length)} m` + (r.result.stats.over14 >= MIN_LEN ? ' <span class="ng" title="縦断勾配の上限を超える区間があります">⚠</span>' : '');
      else if (r.fail) meta = '<span class="ng">作成できず</span>';
      else if (routeQueue.has(r.id)) meta = '<span class="wait">探索待ち…</span>';
      else meta = `<span class="wait">${r.pts.start ? (r.pts.goal ? '未探索' : '終点未設定') : '起点未設定'}</span>`;
      const parent = r.parent != null && routeById(r.parent);
      const sub = parent ? `<small class="muted"> ← ${escapeHtml(parent.name)}</small>` : '';
      return `<li class="${r === sel ? 'sel' : ''}" data-route="${r.id}"><i class="rsw" style="background:${r.color}"></i>` +
        `<span class="iname">${escapeHtml(r.name)}${sub}</span><span class="imeta">${meta}</span>` +
        `<button class="del" title="この路線を削除" data-del="${r.id}">✕</button></li>`;
    }).join('');
    const ok = S.routes.filter((r) => r.result);
    const total = ok.reduce((s, r) => s + r.result.stats.length, 0);
    $('networkTotal').textContent = ok.length > 1 ? `路線網 計 ${fmt(total)} m` : '';
    $('btnAddBranch').disabled = !S.meta || S.busy;
    $('selRouteTitle').innerHTML = sel ? `選択中の路線：<span style="color:${sel.color}">■</span> ${escapeHtml(sel.name)}` : '選択中の路線';
    renderPointList();
    showRouteResult();
  }
  function renderPointList() {
    const r = selRoute();
    const items = [];
    const row = (name, p, kind, idx) => `<li><span class="dot dot-${kind}"></span><span class="pname">${name}</span><span class="pcoord">X ${fmt(p[0], 1)} / Y ${fmt(p[1], 1)}</span><button title="削除" data-kind="${kind}" data-idx="${idx}">✕</button></li>`;
    if (r) {
      if (r.pts.start) items.push(row(r.parent != null ? '分岐点' : '起点', r.pts.start, 'start', 0));
      r.pts.vias.forEach((p, i) => items.push(row(`経由点${i + 1}`, p, 'via', i)));
      if (r.pts.goal) items.push(row('終点', r.pts.goal, 'goal', 0));
    }
    $('pointList').innerHTML = items.join('');
    $('btnRoute').disabled = !(r && r.pts.start && r.pts.goal) || S.busy;
  }

  /** 点を変更した路線の結果を破棄し、必要なら再探索 */
  function pointsChanged(r) {
    if (r.result || r.partial || r.fail) { r.result = null; r.partial = null; r.fail = null; }
    renderRoutePanel();
    view.requestRender();
    if ($('chkAuto').checked && r.pts.start && r.pts.goal) requestRoutes([r.id]);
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

  /* ---------- 探索キュー（一覧の順＝親→子の順に1本ずつ処理） ---------- */
  const routeQueue = new Set();
  let pumping = false;
  function requestRoutes(ids) {
    for (const id of ids) routeQueue.add(id);
    renderRoutePanel();
    pumpRoutes();
  }
  async function pumpRoutes() {
    if (pumping) return;
    pumping = true;
    try {
      while (routeQueue.size) {
        const r = S.routes.find((x) => routeQueue.has(x.id));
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
          if (n.d > 0.05 || !c.result) {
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
  async function runRoute(r) {
    const points = [r.pts.start, ...r.pts.vias, r.pts.goal];
    // 一覧で先にある路線との並走を避ける（分岐点付近は除く）
    const idx = S.routes.indexOf(r);
    const avoid = { lines: S.routes.slice(0, idx).map(lineOf).filter(Boolean), start: r.pts.start };
    await runBusy(`${r.name}のルートを探索中…`, async (progress) => {
      const res = await call('route', { points, params: readParams(), areas: areasPayload(), avoid }, progress);
      if (routeById(r.id) !== r) return; // 探索中に削除された
      if (res.ok) { r.result = res; r.partial = null; r.fail = null; }
      else { r.result = null; r.partial = res.partial && res.partial.length > 1 ? res.partial : null; r.fail = res; }
    });
    renderRoutePanel();
    view.requestRender();
  }

  const FAIL = {
    outside: '起点・経由点・終点のいずれかが、データの範囲外または欠測の場所にあります。',
    inArea: '起点・経由点・終点のいずれかが、通行禁止（回避）エリアの中にあります。点を動かすか、エリアを削除してください。',
    blockedPoint: '指定した点が通行できない場所（傾斜35°以上で「通さない」設定の場所 等）にあります。点を少し動かしてください。',
    unreachable: '指定した条件を満たすルートが見つかりませんでした。',
    timeout: '探索に時間がかかりすぎたため中断しました。',
  };
  function showRouteResult() {
    const box = $('resultBox');
    const r = selRoute();
    const ok = S.routes.filter((x) => x.result);
    let head = '';
    if (ok.length > 1) {
      const total = ok.reduce((s, x) => s + x.result.stats.length, 0);
      head = `<div class="net-summary">路線網 全体：<b>${fmt(ok.length)}</b> 路線・総延長 <b>${fmt(total)} m</b><br>以下は選択中の「${escapeHtml(r ? r.name : '')}」の評価です。</div>`;
    }
    const res = r && r.result;
    if (!res && !(r && r.fail)) {
      box.className = 'muted small';
      box.innerHTML = head + 'ルートを探索すると、延長・勾配・危険箇所などの評価がここに表示されます。';
      chart.setData(null);
      $('profileEmpty').hidden = false;
      view.requestRender();
      return;
    }
    box.className = '';
    if (!res) {
      const f = r.fail;
      const hints = f.reason === 'timeout'
        ? ['起点と終点の距離を縮める', '経由点を置いて区間を分ける']
        : f.reason === 'inArea' ? ['点を回避エリアの外へドラッグする', '回避エリアの一覧から削除する']
          : ['途中に経由点を置いて、通したい斜面を指定する', '「探索条件」で縦断勾配の上限や最小回転半径を見直す', '傾斜35°以上を「なるべく避ける」にする', '終点を緩やかな場所へ動かす', '回避エリアで道がふさがれていないか確認する'];
      box.innerHTML = head + `<div class="result-msg ng"><b>${escapeHtml(r.name)}：${FAIL[f.reason] || 'ルートを作成できませんでした。'}</b>` +
        (r.partial ? '<br>破線は、条件を守って到達できた最も近い地点までの経路です。' : '') +
        `<ul>${hints.map((h) => `<li>${h}</li>`).join('')}</ul></div>`;
      chart.setData(null);
      $('profileEmpty').hidden = false;
      view.requestRender();
      return;
    }
    const s = res.stats;
    const pct = (v) => (s.length ? ` <small>(${fmt(v / s.length * 100)}%)</small>` : '');
    const tag = (cls, t) => `<span class="tag ${cls}">${t}</span>`;
    const rows = [
      ['高低差', `${fmt(s.elevStart, 1)} → ${fmt(s.elevEnd, 1)} m <small>(${s.elevEnd >= s.elevStart ? '+' : ''}${fmt(s.elevEnd - s.elevStart, 1)})</small>`],
      ['平均縦断勾配', `${fmt(s.avgGrade, 1)}°`],
      ['最大縦断勾配', `${fmt(s.maxGrade, 1)}°` + (s.over14 >= MIN_LEN ? tag('ng', '上限超') : s.maxGrade > s.gradeStd ? tag('warn', '標準超') : tag('ok', 'OK'))],
      [`${fmt(s.gradeStd, 1)}°超の区間`, `${fmt(s.over10)} m${pct(s.over10)}` + (s.over10 >= MIN_LEN ? tag('warn', '短区間に') : '')],
      [`${fmt(s.gradeMax, 1)}°超の区間`, `${fmt(s.over14)} m` + (s.over14 >= MIN_LEN ? tag('ng', '要確認') : tag('ok', 'なし'))],
      ['傾斜30〜35°の通過', `${fmt(s.steep30)} m`],
      ['傾斜35°以上の通過', `${fmt(s.steep35)} m` + (s.steep35 >= MIN_LEN ? tag('ng', '構造物検討') : tag('ok', 'なし'))],
      ['想定切土高（最大）', `${fmt(s.maxCut, 1)} m` + (s.cutOver >= MIN_LEN ? tag('warn', `1.5m超 ${fmt(s.cutOver)}m`) : tag('ok', 'OK'))],
      ['沢筋・水みちの横断', `${s.crossings} 箇所` + (s.crossings > 0 ? tag('warn', '洗い越し等') : '')],
      ['ヘアピンカーブ', `${s.hairpins} 箇所` + (s.hairpins > 0 ? tag('warn', '地盤を確認') : '')],
      ['急勾配とカーブの重なり', `${fmt(s.steepCurve)} m` + (s.steepCurve >= MIN_LEN ? tag('warn', '拡幅・減速') : tag('ok', 'なし'))],
      ['路面と地盤の差（最大）', `${fmt(s.maxDev, 2)} m`],
    ];
    box.innerHTML = head +
      `<div class="result-head"><span class="big">${fmt(s.length)} m</span><span class="muted small">${escapeHtml(r.name)} の延長（斜距離 ${fmt(s.length3D)} m）</span></div>` +
      `<div class="stat-grid">${rows.map(([k, v]) => `<div>${k}</div><div class="v">${v}</div>`).join('')}</div>` +
      `<p class="note">縦断勾配は地盤高を路線に沿って約15mで均した「路面高の目安」から算出しています。想定切土高は幅員 ${fmt(s.width, 1)} m・片切片盛・切土のり勾配6分での概算です。探索格子 ${fmt(res.gridRes, 1)} m。</p>`;
    chart.setData(res.profile, s);
    $('profileEmpty').hidden = true;
    view.requestRender();
  }

  chart.onHover = (i) => { S.hoverIdx = i; view.requestRender(); };

  /* ------------------------------------------------------------------ *
   * 共通 UI
   * ------------------------------------------------------------------ */
  function setControlsDisabled(dis) {
    document.querySelectorAll('.tool').forEach((b) => (b.disabled = dis));
    ['btnOpenNetwork', 'btnOpenArea', 'btnAddBranch'].forEach((id) => ($(id).disabled = dis));
  }
  async function runBusy(text, fn) {
    S.busy = true;
    $('busy').hidden = false; $('busyText').textContent = text; $('busyBar').style.width = '0%';
    setControlsDisabled(true);
    $('btnRoute').disabled = true;
    const progress = (t, r) => { if (t) $('busyText').textContent = t; if (r != null) $('busyBar').style.width = `${Math.round(r * 100)}%`; };
    try { await fn(progress); }
    catch (e) { console.error(e); toast(e.message || String(e), true); }
    finally {
      S.busy = false;
      $('busy').hidden = true;
      setControlsDisabled(!S.meta);
      renderPointList();
    }
  }
  let toastTimer = 0;
  function toast(msg, isError) {
    const t = $('toast');
    t.textContent = msg; t.className = 'toast' + (isError ? ' error' : ''); t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), isError ? 7000 : 5000);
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

    ['lyShade', 'lySlope', 'lyContour', 'lyStream', 'lyRoads', 'lyNetwork', 'opShade', 'opSlope', 'opStream', 'opRoads'].forEach((id) => $(id).addEventListener('input', () => view.requestRender()));
    $('selContour').onchange = () => loadContours().catch((e) => toast(e.message, true));
    $('selBase').onchange = (e) => {
      tiles.source = e.target.value || null;
      $('attribution').hidden = !tiles.source;
      if (tiles.source && !S.epsg) toast(S.meta ? '背景地図を重ねるには、画面上部で座標系を選んでください。' : '地形データを読み込むと背景地図が表示されます。', true);
      view.requestRender();
    };

    // 既設路網・回避エリア
    $('btnOpenNetwork').onclick = () => $('fileNetwork').click();
    $('fileNetwork').onchange = (e) => { loadNetwork(e.target.files); e.target.value = ''; };
    $('btnClearNetwork').onclick = () => { S.network = null; renderNetworkInfo(); view.requestRender(); };
    $('btnOpenArea').onclick = () => $('fileArea').click();
    $('fileArea').onchange = (e) => { loadAreaFile(e.target.files); e.target.value = ''; };
    $('brushR').oninput = (e) => { $('brushRVal').textContent = `${e.target.value} m`; view.requestRender(); };
    $('areaList').onclick = (e) => {
      const b = e.target.closest('button[data-area]');
      if (b && !S.busy) removeArea(+b.dataset.area);
    };

    // 路線
    document.querySelectorAll('.tool').forEach((b) => {
      b.disabled = true;
      b.onclick = () => setMode(S.mode === b.dataset.mode ? null : b.dataset.mode);
    });
    $('btnAddBranch').onclick = () => setMode(S.mode === 'branch' ? null : 'branch');
    $('routeList').onclick = (e) => {
      if (S.busy) return;
      const del = e.target.closest('button[data-del]');
      if (del) { deleteRoute(+del.dataset.del); view.requestRender(); return; }
      const li = e.target.closest('li[data-route]');
      if (li) { selectRoute(+li.dataset.route); view.requestRender(); }
    };
    $('pointList').onclick = (e) => {
      const b = e.target.closest('button[data-kind]');
      const r = selRoute();
      if (b && r && !S.busy) removePoint(r, b.dataset.kind, +b.dataset.idx);
    };
    $('btnRoute').onclick = () => { const r = selRoute(); if (r) requestRoutes([r.id]); };
    $('btnClear').onclick = () => {
      if (S.busy) return;
      if (S.routes.some((r) => r.result || r.pts.start) && !confirm('設計したすべての路線を消去しますか？（回避エリアは残ります）')) return;
      resetRoutes();
      setMode(S.meta ? 'start' : null);
      view.requestRender();
    };

    // 探索条件（ブラウザに保存）
    const saveParams = () => { try { localStorage.setItem(PARAM_KEY, JSON.stringify(readParams())); } catch (e) { /* 保存不可 */ } };
    ['pWidth', 'pGradeStd', 'pGradeMax', 'pRadius', 'pSteep', 'pWater'].forEach((id) => $(id).addEventListener('change', () => {
      saveParams();
      if (S.routes.some((r) => r.result || r.fail)) toast('探索条件を変更しました。「ルートを探索」で選択中の路線を再計算できます。');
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
      if ($('dlgHelp').open || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
      if (e.key === 'Escape') setMode(null);
      else if (S.mode === 'poly' && e.key === 'Enter') { e.preventDefault(); finishPolygon(); }
      else if (S.mode === 'poly' && e.key === 'Backspace') { e.preventDefault(); undoPolyVertex(); }
    });

    // ドラッグ＆ドロップ（GeoTIFF は地形データ、Shapefile/GeoJSON は既設路網として読込）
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
    renderRoutePanel();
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
