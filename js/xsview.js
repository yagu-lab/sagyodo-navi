/*
 * 作業道NAVI 横断図・縦断図（土積曲線）の描画（Ver.1.37。横断・土量の段階②）
 *  engine の earthwork の結果（測点の断面・地盤の形 gr）から SVG の文字列を作る。画面の操作は app.js（「横断図・土量」の画面）。
 *  SVG にするのは、拡大しても線がぼけず、段階③で A4 に印刷するときもそのまま使えるため。
 */
'use strict';

const XSView = (() => {
  const COL = {
    cut: 'rgba(226,168,92,.6)', fill: 'rgba(154,111,60,.5)',   // 切土・盛土の面（3D ののり面の色 SLOPE_TINT にそろえる）
    ground: '#6b5a45', plan: '#1f2a24', grid: '#e9eeeb', axis: '#8a948f', text: '#3b4741',
    bal: '#1f7a8c',      // 釣り合わせの参考（路面を下げた高さ）
    clip: '#c2255c',     // ほかの道に当たる所
    sel: '#f08c00',      // 選んでいる測点
    road: '#2e7d4f',     // 縦断図の路面
    mass: '#8a5420',     // 土積曲線
  };
  const n1 = (v) => (Math.round(v * 10) / 10).toFixed(1);
  const n2 = (v) => (Math.round(v * 100) / 100).toFixed(2);
  const px = (v) => Math.round(v * 10) / 10;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const txt = (x, y, s, o = {}) => `<text x="${px(x)}" y="${px(y)}"${o.anchor ? ` text-anchor="${o.anchor}"` : ''}${o.cls ? ` class="${o.cls}"` : ''}${o.fill ? ` style="fill:${o.fill}"` : ''}>${esc(s)}</text>`;
  const line = (x1, y1, x2, y2, st) => `<line x1="${px(x1)}" y1="${px(y1)}" x2="${px(x2)}" y2="${px(y2)}" ${st}/>`;
  const poly = (pts) => pts.map((p) => `${px(p[0])},${px(p[1])}`).join(' ');
  /** 目盛りの間隔（span を n 個ほどに区切る 1・2・5×10^k） */
  const niceStep = (span, n) => {
    const raw = span / Math.max(1, n), p = 10 ** Math.floor(Math.log10(raw || 1)), m = raw / p;
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
  };

  /** 計画の面の高さ（中心から t m。左が正）。路面の端より外はのり面、のり面がすり付いた所より外は null */
  function planZ(s, hw, t) {
    const side = t >= 0 ? s.L : s.R, a = Math.abs(t);
    if (a <= hw) return s.road;
    if (!side || !side.kind || a > hw + side.e + 1e-6) return null;
    return side.kind === 'cut' ? s.road + (a - hw) / side.m : s.road - (a - hw) / side.m;
  }
  /** 地盤の形 gr（t＝−W から step 刻み）の t の高さ（直線補間） */
  function groundZ(s, W, step, t) {
    const f = (t + W) / step, i = Math.floor(f), g = s.gr;
    if (i < 0 || i >= g.length - 1) return g[clampI(i, g.length)];
    return g[i] + (g[i + 1] - g[i]) * (f - i);
  }
  const clampI = (i, n) => Math.max(0, Math.min(n - 1, i));

  /**
   * 横断図（SVG の文字列）。縦横同じ縮尺。左右は、路線の進む向きに見て左が図の左。
   * @param s  測点（earthwork の stations の1つ。gr が要る）
   * @param o  { w, h, hw: 幅員/2, W: gr の片側の幅, step: gr の刻み, dz: 釣り合わせの参考で路面を下げる m（青緑の点線。null なら描かない）, compact: 一覧の小さな図 }
   */
  function section(s, o) {
    const { w, h, hw, W, step, compact } = o;
    const L = s.L || { kind: null, e: 0 }, R = s.R || { kind: null, e: 0 };
    const eL = L.kind ? L.e : 0, eR = R.kind ? R.e : 0;
    const lim = s.lim || [Infinity, Infinity];
    const TL = Math.min(hw + eL, lim[0]), TR = Math.min(hw + eR, lim[1]);   // 数えた範囲
    // 図の範囲：のり面の先から少し外まで（最低でも路面の端から 3m）。縦は範囲内の地盤と計画の面
    const xl = Math.min(W, Math.max(hw + eL + 1.5, hw + 3)), xr = Math.min(W, Math.max(hw + eR + 1.5, hw + 3));
    const zs = [s.road];
    for (let t = -xr; t <= xl + 1e-9; t += step) { const g = groundZ(s, W, step, t); if (g === g) zs.push(g); }
    for (const t of [-(hw + eR), hw + eL]) { const z = planZ(s, hw, t); if (z != null) zs.push(z); }
    if (o.dz) zs.push(s.road - o.dz);
    const mz = compact ? 0.3 : 0.6;
    let z0 = Math.min(...zs) - mz, z1 = Math.max(...zs) + mz;
    if (z1 - z0 < 2.5) { const c = (z0 + z1) / 2; z0 = c - 1.25; z1 = c + 1.25; }
    const pad = compact ? { l: 4, r: 4, t: 4, b: 4 } : { l: 46, r: 12, t: 18, b: 26 };
    const k = Math.min((w - pad.l - pad.r) / (xl + xr), (h - pad.t - pad.b) / (z1 - z0));
    const ox = pad.l + ((w - pad.l - pad.r) - (xl + xr) * k) / 2, oy = pad.t + ((h - pad.t - pad.b) - (z1 - z0) * k) / 2;
    const X = (t) => ox + (xl - t) * k, Y = (z) => oy + (z1 - z) * k;   // 左（t>0）が図の左
    const out = [];
    // 方眼（1m。縮尺が小さいときは 2m・5m）
    const gs = k < 5 ? 5 : k < 12 ? 2 : 1;
    for (let t = Math.ceil(-xr / gs) * gs; t <= xl + 1e-9; t += gs) out.push(line(X(t), Y(z1), X(t), Y(z0), `stroke="${COL.grid}" stroke-width="1"`));
    for (let z = Math.ceil(z0 / gs) * gs; z <= z1 + 1e-9; z += gs) {
      out.push(line(X(xl), Y(z), X(-xr), Y(z), `stroke="${COL.grid}" stroke-width="1"`));
      if (!compact) out.push(txt(ox - 6, Y(z) + 4, Math.round(z), { anchor: 'end', cls: 'xs-ax' }));
    }
    if (!compact) {
      for (let t = Math.ceil(-xr / gs) * gs; t <= xl + 1e-9; t += gs) out.push(txt(X(t), Y(z0) + 15, t ? `${Math.abs(t)}` : '0', { anchor: 'middle', cls: 'xs-ax' }));
      out.push(txt(X(xl) + 2, oy - 5, '← 左', { anchor: 'start', cls: 'xs-ax' }), txt(X(-xr) - 2, oy - 5, '右 →', { anchor: 'end', cls: 'xs-ax' }));
    }
    // 切土・盛土の面：数えた範囲で、地盤と計画の面の間を符号の同じ区間ごとに多角形にする（境は交点で分ける）
    if (!s.skip) {
      const ts = [];
      for (let t = -TR; t < TL; t += step / 2) ts.push(t);
      ts.push(TL);
      for (const b of [-hw, hw]) if (b > -TR && b < TL) ts.push(b);
      ts.sort((a, b) => a - b);
      const pts = ts.map((t) => { const g = groundZ(s, W, step, t), z = planZ(s, hw, t); return { t, g, z: z == null ? g : z }; }).filter((p) => p.g === p.g);
      const runs = [];
      let cur = null, touch = null;   // touch＝地盤と計画の面が接した点（次の区間の始まりにも使う）
      const push = (p, sg) => { if (!cur || cur.sg !== sg) { cur = { sg, a: touch ? [touch] : [] }; runs.push(cur); } cur.a.push(p); touch = null; };
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i], d = p.g - p.z, sg = Math.abs(d) < 1e-4 ? 0 : Math.sign(d);
        if (i && cur && sg && cur.sg && sg !== cur.sg) {   // 符号が変わる：交点で区切る
          const q = pts[i - 1], dq = q.g - q.z, u = dq / (dq - d), c = { t: q.t + (p.t - q.t) * u, g: q.g + (p.g - q.g) * u };
          c.z = c.g;
          cur.a.push(c);
          cur = { sg, a: [c] };
          runs.push(cur);
        }
        if (sg) push(p, sg); else { if (cur) cur.a.push(p); touch = p; }
      }
      for (const r of runs) {
        if (r.a.length < 2) continue;
        const ring = [...r.a.map((p) => [X(p.t), Y(p.z)]), ...r.a.slice().reverse().map((p) => [X(p.t), Y(p.g)])];
        out.push(`<polygon points="${poly(ring)}" fill="${r.sg > 0 ? COL.cut : COL.fill}"/>`);
      }
    }
    // 地盤（現況）
    const gp = [];
    for (let t = -xr; t <= xl + 1e-9; t += step) { const g = groundZ(s, W, step, t); if (g === g) gp.push([X(t), Y(g)]); }
    out.push(`<polyline points="${poly(gp)}" fill="none" stroke="${COL.ground}" stroke-width="${compact ? 1.2 : 1.6}"/>`);
    // 中心線
    out.push(line(X(0), Y(z1), X(0), Y(z0), `stroke="${COL.axis}" stroke-width="1" stroke-dasharray="4 3"`));
    if (!compact) out.push(txt(X(0), oy - 5, 'CL', { anchor: 'middle', cls: 'xs-ax' }));
    // 釣り合わせの参考（路面を dz 下げた高さ）
    if (o.dz && !s.skip) {
      out.push(line(X(hw), Y(s.road - o.dz), X(-hw), Y(s.road - o.dz), `stroke="${COL.bal}" stroke-width="${compact ? 1.2 : 1.6}" stroke-dasharray="5 3"`));
    }
    // 計画の面（路面＋のり面）
    const pp = [];
    if (R.kind) pp.push([X(-(hw + eR)), Y(planZ(s, hw, -(hw + eR)))]);
    pp.push([X(-hw), Y(s.road)], [X(hw), Y(s.road)]);
    if (L.kind) pp.push([X(hw + eL), Y(planZ(s, hw, hw + eL))]);
    out.push(`<polyline points="${poly(pp)}" fill="none" stroke="${s.skip ? COL.axis : COL.plan}" stroke-width="${compact ? 1.8 : 2.4}"${s.skip ? ' stroke-dasharray="5 3"' : ''} stroke-linejoin="round"/>`);
    // ほかの道に当たる所（ここまで数えた）
    lim.forEach((lt, i) => {
      if (!(lt < Infinity) || s.skip) return;
      const t = i ? -lt : lt, x = X(t);
      out.push(line(x, Y(z1), x, Y(z0), `stroke="${COL.clip}" stroke-width="1.2" stroke-dasharray="3 3"`));
      if (!compact) out.push(txt(x + (i ? -3 : 3), oy + 11, 'ほかの道', { anchor: i ? 'end' : 'start', cls: 'xs-lb', fill: COL.clip }));
    });
    if (!compact && !s.skip) {
      // のり勾配と、地盤に届かないのり面
      for (const [side, sg] of [[L, 1], [R, -1]]) {
        if (!side.kind) continue;
        const tm = sg * (hw + side.e / 2), zm = planZ(s, hw, tm);
        // のり勾配の文字は面の外側（切土はのり面の下、盛土はのり面の上。左右は中心から外へ）
        out.push(txt(X(tm) + (sg > 0 ? -8 : 8), Y(zm) + (side.kind === 'cut' ? 14 : -6), `1:${n1(side.m)}`, { anchor: sg > 0 ? 'end' : 'start', cls: 'xs-lb xs-halo' }));
        if (!side.reach) out.push(txt(X(sg * (hw + side.e)), Y(planZ(s, hw, sg * (hw + side.e))) + (side.kind === 'cut' ? -6 : 16), '地盤に届かない', { anchor: 'middle', cls: 'xs-lb', fill: COL.clip }));
      }
      // 面積（重心の位置に）
      for (const [a, c, label] of [[s.cut, s.cutC, '切土'], [s.fill, s.fillC, '盛土']]) {
        if (a < 0.01) continue;
        const g = groundZ(s, W, step, c), z = planZ(s, hw, c);
        out.push(txt(X(c), Y(((z == null ? g : z) + g) / 2) + 4, `${label} ${n2(a)} m²`, { anchor: 'middle', cls: 'xs-area' }));
      }
    }
    if (s.skip && !compact) out.push(txt(w / 2, oy + 14, '分岐点・折り返し・既設路網と重なるため数えない', { anchor: 'middle', cls: 'xs-lb', fill: COL.clip }));
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" class="xs-svg">${out.join('')}</svg>`;
  }

  /**
   * 縦断図（上：地盤・路面と測点）と土積曲線（下：累加土量）。SVG の文字列と、距離⇔横位置の換算。
   * @param o { w, h, p: 縦断プロファイル {dist, elev, road}, st: 測点 [{d, tags, name}], cum: 測点ごとの累加土量（地山 m³）,
   *            bal: 釣り合わせた場合の累加土量（null 可）, sel: 選んでいる測点の d（null 可） }
   */
  function longChart(o) {
    const { w, h, p, st, cum, bal } = o;
    const n = p.dist.length, Lm = p.dist[n - 1] || 1;
    const pad = { l: 64, r: 14 }, top = [8, Math.round(h * 0.48)], bot = [Math.round(h * 0.48) + 32, h - 22];
    const X = (d) => pad.l + (w - pad.l - pad.r) * d / Lm;
    const out = [];
    // 上：縦断（地盤・路面）
    let e0 = Infinity, e1 = -Infinity;
    for (let i = 0; i < n; i++) for (const v of [p.elev[i], p.road[i]]) if (v === v) { e0 = Math.min(e0, v); e1 = Math.max(e1, v); }
    const em = Math.max(1, (e1 - e0) * 0.08); e0 -= em; e1 += em;
    const YE = (z) => top[0] + (top[1] - top[0]) * (e1 - z) / (e1 - e0);
    const es = niceStep(e1 - e0, 3);
    for (let z = Math.ceil(e0 / es) * es; z <= e1; z += es) {
      if (YE(z) < top[0] + 18) continue;   // 「標高 m」の文字と重ねない
      out.push(line(pad.l, YE(z), w - pad.r, YE(z), `stroke="${COL.grid}"`), txt(pad.l - 6, YE(z) + 4, `${Math.round(z)}`, { anchor: 'end', cls: 'xs-ax' }));
    }
    out.push(txt(6, top[0] + 10, '標高 m', { cls: 'xs-ax' }));
    const pl = (arr, Y) => { const a = []; for (let i = 0; i < n; i++) if (arr[i] === arr[i]) a.push([X(p.dist[i]), Y(arr[i])]); return poly(a); };
    out.push(`<polyline points="${pl(p.elev, YE)}" fill="none" stroke="#9aa39e" stroke-width="1.3"/>`);
    out.push(`<polyline points="${pl(p.road, YE)}" fill="none" stroke="${COL.road}" stroke-width="1.8"/>`);
    // 測点の目盛り（種類で色分け）と No. の文字（重ならない間隔で）
    const tagCol = (tags) => (tags.some((t) => t === '任意') ? COL.sel : tags.some((t) => /^SB/.test(t)) ? '#495057' : tags.some((t) => /^(BC|MC|EC)/.test(t)) ? '#7048e8'
      : tags.some((t) => /^沢横断/.test(t)) ? '#1c7ed6' : tags.includes('重複の境') ? '#adb5bd' : '#5c6b64');
    const per = (w - pad.l - pad.r) * 20 / Lm, every = [1, 2, 5, 10, 25, 50, 100].find((m) => m * per >= 42) || 100;
    for (const s of st) {
      const x = X(s.d), c = tagCol(s.tags);
      out.push(line(x, top[1] - 7, x, top[1], `stroke="${c}" stroke-width="${s.tags.includes('任意') ? 2 : 1.2}"`));
      if (s.tags.includes('任意')) out.push(`<polygon points="${poly([[x - 4, top[1] - 13], [x + 4, top[1] - 13], [x, top[1] - 7]])}" fill="${COL.sel}"/>`);
      const m = s.tags.find((t) => /^No\.\d+$/.test(t));
      if (m && +m.slice(3) % every === 0) out.push(txt(x, top[1] + 12, m, { anchor: 'middle', cls: 'xs-ax' }));
    }
    // 下：土積曲線（累加土量。0 より上＝残土側、下＝不足側）
    const vals = [0, ...cum, ...(bal || [])];
    let c0 = Math.min(...vals), c1 = Math.max(...vals);
    const cm = Math.max(5, (c1 - c0) * 0.1); c0 -= cm; c1 += cm;
    const YC = (v) => bot[0] + (bot[1] - bot[0]) * (c1 - v) / (c1 - c0);
    const cs = niceStep(c1 - c0, 3);
    for (let v = Math.ceil(c0 / cs) * cs; v <= c1; v += cs) out.push(line(pad.l, YC(v), w - pad.r, YC(v), `stroke="${COL.grid}"`), txt(pad.l - 6, YC(v) + 4, `${Math.round(v).toLocaleString('ja-JP')}`, { anchor: 'end', cls: 'xs-ax' }));
    out.push(txt(6, bot[0] - 8, '累加土量（地山 m³）', { cls: 'xs-ax' }));
    const cp = st.map((s, j) => [X(s.d), YC(cum[j])]), z0 = YC(0);
    if (cp.length > 1) {
      const area = poly([[cp[0][0], z0], ...cp, [cp[cp.length - 1][0], z0]]);
      out.push(`<clipPath id="xsUp"><rect x="0" y="0" width="${w}" height="${px(z0)}"/></clipPath><clipPath id="xsDn"><rect x="0" y="${px(z0)}" width="${w}" height="${h}"/></clipPath>`);
      out.push(`<polygon points="${area}" fill="rgba(226,168,92,.35)" clip-path="url(#xsUp)"/><polygon points="${area}" fill="rgba(116,169,207,.35)" clip-path="url(#xsDn)"/>`);
    }
    out.push(line(pad.l, z0, w - pad.r, z0, `stroke="${COL.axis}" stroke-width="1"`));
    out.push(txt(pad.l + 6, YC(c1) + 12, '↑ 残土側', { cls: 'xs-ax xs-halo' }), txt(pad.l + 6, YC(c0) - 4, '↓ 不足側', { cls: 'xs-ax xs-halo' }));
    if (bal) out.push(`<polyline points="${poly(st.map((s, j) => [X(s.d), YC(bal[j])]))}" fill="none" stroke="${COL.bal}" stroke-width="1.5" stroke-dasharray="5 3"/>`);
    out.push(`<polyline points="${poly(cp)}" fill="none" stroke="${COL.mass}" stroke-width="2"/>`);
    // 距離の目盛り
    const ds = niceStep(Lm, Math.max(2, Math.round((w - pad.l - pad.r) / 110)));
    for (let d = 0; d <= Lm + 1e-6; d += ds) out.push(line(X(d), bot[1], X(d), bot[1] + 4, `stroke="${COL.axis}"`), txt(X(d), bot[1] + 16, `${Math.round(d)}`, { anchor: 'middle', cls: 'xs-ax' }));
    out.push(txt(6, bot[1] + 16, '距離 m', { cls: 'xs-ax' }));
    // 選んでいる測点
    if (o.sel != null) { const x = X(o.sel); out.push(line(x, top[0], x, bot[1], `stroke="${COL.sel}" stroke-width="2"`)); }
    return {
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" class="xs-svg">${out.join('')}</svg>`,
      x0: pad.l, x1: w - pad.r, length: Lm,
    };
  }

  return { section, longChart, COL };
})();
