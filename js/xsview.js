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
    bal: '#1f7a8c',      // 路面を下げる目安（下げた路面・そのときの累加土量）
    lv: [null, '#e8710a', '#e03131'],   // 盛土高の段階（engine の fillLevel）：1m 超＝橙・2m 超＝赤
    clip: '#c2255c',     // ほかの道に当たる所
    sel: '#f08c00', pick: '#1d4635',   // 選んでいる測点（橙）、位置図でクリックすると選ばれる測点（深緑）
    road: '#2e7d4f',     // 縦断図の路面
    mass: '#8a5420',     // 土積曲線
    map: '#fbfcfa', off: '#e3e6e3', stream: '#5b9bd5', other: '#98a09b',   // 位置図：DEM の中・外の地、沢筋、ほかの路線
    net: '#7b4520',      // 既設路網（読込）の濃い茶色（位置図・地図の線。CSS の --c-net と同じ）
    north: '#c92a2a',    // 位置図の方位記号の北（3D の方位記号と同じ赤）
  };
  const SLOPE_LW = 34;   // 横断図ののり勾配の文字（1:0.6 等）の幅の目安 px
  const n1 = (v) => (Math.round(v * 10) / 10).toFixed(1);
  const n2 = (v) => (Math.round(v * 100) / 100).toFixed(2);
  const px = (v) => Math.round(v * 10) / 10;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const txt = (x, y, s, o = {}) => `<text x="${px(x)}" y="${px(y)}"${o.anchor ? ` text-anchor="${o.anchor}"` : ''}${o.cls ? ` class="${o.cls}"` : ''}${o.fill ? ` style="fill:${o.fill}"` : ''}>${esc(s)}</text>`;
  const line = (x1, y1, x2, y2, st) => `<line x1="${px(x1)}" y1="${px(y1)}" x2="${px(x2)}" y2="${px(y2)}" ${st}/>`;
  const poly = (pts) => pts.map((p) => `${px(p[0])},${px(p[1])}`).join(' ');
  const { niceStep, fillLevel, XS } = SDEngine;   // 目盛りの間隔（縦断面図と共用）・盛土高の段階・のり勾配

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
  let uid = 0;   // SVG の中の id（clipPath）を、1つの文書（印刷）の中で重ならないようにする

  /**
   * 横断図の枠：描く範囲（中心から左 xl・右 xr m、高さ z0〜z1）と縮尺 k（px/m）、図の大きさ w×h。
   *  o.k を与えれば縮尺固定（印刷。1px＝1/96 インチなので k＝37.8 で 1/100）で w・h を決め、幅が o.maxW を超えれば外側を、
   *  高さが o.maxH を超えれば路面の高さを中心に上下を削る（clip）。なければ o.w×o.h に収める
   */
  function sectionFrame(s, o) {
    const { hw, W, step, compact } = o;
    const L = s.L || { kind: null, e: 0 }, R = s.R || { kind: null, e: 0 };
    const eL = L.kind ? L.e : 0, eR = R.kind ? R.e : 0;
    const lim = s.lim || [Infinity, Infinity];
    const TL = Math.min(hw + eL, lim[0]), TR = Math.min(hw + eR, lim[1]);   // 数えた範囲
    const pad = compact ? { l: 4, r: 4, t: 4, b: 4 } : { l: 46, r: 12, t: 18, b: 26 };
    // 図の範囲：のり面の先から少し外まで（画面は 1.5m・最低でも路面の端から 3m。縮尺どおりの印刷は紙に多く並ぶよう 1m・2m）。縦は範囲内の地盤と計画の面
    const [out1, min1] = o.k ? [1, 2] : [1.5, 3];
    let xl = Math.min(W, Math.max(hw + eL + out1, hw + min1)), xr = Math.min(W, Math.max(hw + eR + out1, hw + min1));
    const clipW = !!o.k && (xl + xr) * o.k > o.maxW - pad.l - pad.r;   // 紙の幅に収まらない（外側を削って描く）
    if (clipW) { const f = (o.maxW - pad.l - pad.r) / o.k / (xl + xr); xl *= f; xr *= f; }
    const zs = [s.road];
    for (let t = -xr; t <= xl + 1e-9; t += step) { const g = groundZ(s, W, step, t); if (g === g) zs.push(g); }
    for (const t of [-(hw + eR), hw + eL]) { if (t <= xl && t >= -xr) { const z = planZ(s, hw, t); if (z != null) zs.push(z); } }
    if (o.dz) zs.push(s.road - o.dz);
    const mz = compact ? 0.3 : 0.6;
    let z0 = Math.min(...zs) - mz, z1 = Math.max(...zs) + mz;
    if (z1 - z0 < 2.5) { const c = (z0 + z1) / 2; z0 = c - 1.25; z1 = c + 1.25; }
    let clip = clipW, { w, h } = o, k = o.k, ox = pad.l, oy = pad.t;
    if (k && o.maxH && (z1 - z0) * k > o.maxH - pad.t - pad.b) {   // 紙の高さに収まらない（とても急な斜面）
      const H = (o.maxH - pad.t - pad.b - 1) / k;   // −1：図の大きさの切り上げで超えないように
      z0 = Math.max(z0, Math.min(s.road - H / 2, z1 - H)); z1 = z0 + H; clip = true;
    }
    if (k) { w = Math.ceil((xl + xr) * k + pad.l + pad.r); h = Math.ceil((z1 - z0) * k + pad.t + pad.b); }
    else {
      k = Math.min((w - pad.l - pad.r) / (xl + xr), (h - pad.t - pad.b) / (z1 - z0));
      ox += ((w - pad.l - pad.r) - (xl + xr) * k) / 2; oy += ((h - pad.t - pad.b) - (z1 - z0) * k) / 2;
    }
    return { L, R, eL, eR, lim, TL, TR, xl, xr, z0, z1, k, ox, oy, w, h, clip };
  }

  /**
   * 横断図（SVG の文字列）。縦横同じ縮尺。左右は、路線の進む向きに見て左が図の左。
   * @param s  測点（earthwork の stations の1つ。gr が要る）
   * @param o  { w, h（または縮尺固定の k・maxW・maxH。sectionFrame）, hw: 幅員/2, W: gr の片側の幅, step: gr の刻み,
   *             dz: 路面を下げる目安の m（青緑の点線。null なら描かない）, compact: 一覧の小さな図, area: false で面積の文字を描かない }
   */
  function section(s, o) {
    const { hw, W, step, compact } = o;
    const { L, R, eL, eR, lim, TL, TR, xl, xr, z0, z1, k, ox, oy, w, h, clip } = sectionFrame(s, o);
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
    // 紙に収まらないときは、面と線を図の枠で切る（目盛りの文字は切らない）
    if (clip) { const id = `xsc${++uid}`; out.push(`<clipPath id="${id}"><rect x="${px(X(xl))}" y="${px(oy)}" width="${px((xl + xr) * k)}" height="${px((z1 - z0) * k)}"/></clipPath><g clip-path="url(#${id})">`); }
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
    // 路面を下げる目安（路面を dz 下げた高さ）
    if (o.dz && !s.skip) {
      out.push(line(X(hw), Y(s.road - o.dz), X(-hw), Y(s.road - o.dz), `stroke="${COL.bal}" stroke-width="${compact ? 1.2 : 1.6}" stroke-dasharray="5 3"`));
    }
    // 計画の面（路面＋のり面）
    const pp = [];
    if (R.kind) pp.push([X(-(hw + eR)), Y(planZ(s, hw, -(hw + eR)))]);
    pp.push([X(-hw), Y(s.road)], [X(hw), Y(s.road)]);
    if (L.kind) pp.push([X(hw + eL), Y(planZ(s, hw, hw + eL))]);
    out.push(`<polyline points="${poly(pp)}" fill="none" stroke="${s.skip ? COL.axis : COL.plan}" stroke-width="${compact ? 1.8 : 2.4}"${s.skip ? ' stroke-dasharray="5 3"' : ''} stroke-linejoin="round"/>`);
    // 盛土高が 1m を超えるのり面は橙、2m を超えるのり面は赤で重ねる（Ver.1.49）
    if (!s.skip) for (const [side, sg] of [[L, 1], [R, -1]]) {
      const c = side.kind === 'fill' && COL.lv[fillLevel(side.h)], t = sg * (hw + side.e);
      if (c) out.push(line(X(sg * hw), Y(s.road), X(t), Y(planZ(s, hw, t)), `stroke="${c}" stroke-width="${compact ? 2.2 : 3}" stroke-linecap="round"`));
    }
    if (clip) out.push('</g>');
    // ほかの道に当たる所（ここまで数えた）
    lim.forEach((lt, i) => {
      if (!(lt < Infinity) || s.skip) return;
      const t = i ? -lt : lt, x = X(t);
      out.push(line(x, Y(z1), x, Y(z0), `stroke="${COL.clip}" stroke-width="1.2" stroke-dasharray="3 3"`));
      if (!compact) out.push(txt(x + (i ? -3 : 3), oy + 11, 'ほかの道', { anchor: i ? 'end' : 'start', cls: 'xs-lb', fill: COL.clip }));
    });
    if (!compact && !s.skip) {
      // のり勾配・盛土高と、地盤に届かないのり面（boxes＝文字の枠。面積の文字を重ねない）
      const boxes = [], x0 = ox, x1 = ox + (xl + xr) * k;   // 図の枠の左右
      /** 文字を外側の端 x（左ののり面は右ぞろえ、右ののり面は左ぞろえ。inward で逆＝中心の側へ書く）にそろえ、図の枠の内側に収めて書く。free：ほかの文字に重なるか、枠に当たって free px より中へずれるなら書かない → 書いたか */
      const hit = (b) => boxes.some((q) => b[0] < q[2] && b[2] > q[0] && b[1] < q[3] && b[3] > q[1]);
      const label = (sg, x, y, text, w, o2 = {}) => {
        const end = o2.inward ? sg < 0 : sg > 0, xe = end ? Math.min(x1, Math.max(x, x0 + w)) : Math.max(x0, Math.min(x, x1 - w));
        const b = end ? [xe - w, y - 11, xe, y + 3] : [xe, y - 11, xe + w, y + 3];
        if (o2.free && (hit(b) || Math.abs(xe - x) > o2.free)) return false;
        boxes.push(b);
        out.push(txt(xe, y, text, { anchor: end ? 'end' : 'start', cls: 'xs-lb xs-halo', fill: o2.fill }));
        return true;
      };
      for (const [side, sg] of [[L, 1], [R, -1]]) {
        if (!side.kind) continue;
        const fill = side.kind === 'fill', te = sg * (hw + side.e), tm = sg * (hw + side.e / 2), yr = Y(s.road), lv = fill ? fillLevel(side.h) : 0;
        // のり勾配の文字は面の外側（切土はのり面の下、盛土はのり面の上。左右は中心から外へ）。左の標高の目盛りの数字に重ねない
        let tx = X(tm) - sg * 8, ty = Y(planZ(s, hw, tm)) + (fill ? -6 : 14);
        // 盛土高（法尻から路肩までの高低差）：路肩の高さで法尻の真上まで引き出し、法尻まで下ろす寸法線と数値（1m 超は橙・2m 超は赤。印刷は橙・赤の所だけ）
        if (fill && (lv || (o.area !== false && side.h * k >= 6))) {
          const xe = Math.max(x0, Math.min(x1, X(te))), c = COL.lv[lv] || COL.axis, text = `盛土高 ${side.reach ? `${n2(side.h)} m` : `${n1(side.h)} m 以上`}`;
          out.push(line(X(sg * hw), yr, xe, yr, `stroke="${c}" stroke-width="1" stroke-dasharray="2 2"`), line(xe, yr, xe, Math.min(Y(planZ(s, hw, te)), oy + (z1 - z0) * k), `stroke="${c}" stroke-width="1.2"`));
          label(sg, xe, yr - 5, text, 14 + text.length * 6.4, { inward: true, fill: COL.lv[lv] });
          tx = xe - sg * 5;   // のり勾配の文字は寸法線の外側へ（低い盛土では、盛土高の文字の隣に並べる）
          if (side.h * k < 40) ty = yr - 5;
        }
        const text = `1:${side.m}${fill && side.m === XS.FILL_LIM ? '（限界勾配）' : ''}`;
        const w1 = Math.max(SLOPE_LW, text.length * 8.4);
        if (!label(sg, tx, ty, text, w1, { free: fill && lv ? 8 : 999 })) label(sg, X(te), Y(planZ(s, hw, te)) + (fill ? 14 : -6), text, w1, { inward: true });   // 小さい図で重なるときは、盛土は法尻の下（地盤の中）へ
        if (!side.reach) out.push(txt(X(te), Y(planZ(s, hw, te)) + (fill ? 16 : -6), '地盤に届かない', { anchor: 'middle', cls: 'xs-lb', fill: COL.clip }));
      }
      // 面積（重心の位置に。のり勾配・もう一方の面積の文字に重なるときは、路面の線から離れる側〔切土は上・盛土は下〕を先に、上下へずらす。印刷は図の下に数値を書くので描かない）
      for (const [a, c, label, up] of [[s.cut, s.cutC, '切土', -1], [s.fill, s.fillC, '盛土', 1]]) {
        if (a < 0.01 || o.area === false) continue;
        const g = groundZ(s, W, step, c), z = planZ(s, hw, c), text = `${label} ${n2(a)} m²`, x = X(c), y0 = Y(((z == null ? g : z) + g) / 2) + 4;
        const hwT = (26 + (text.length - 2) * 7.8) / 2, at = (y) => [x - hwT, y - 12, x + hwT, y + 3];
        const free = (b) => b[1] >= oy && b[3] <= h - 2 && !hit(b);
        const y = [0, 16, -16, 30, -30, 44, -44].map((d) => y0 + d * up).find((v) => free(at(v))) ?? y0;
        boxes.push(at(y));
        out.push(txt(x, y, text, { anchor: 'middle', cls: 'xs-area' }));
      }
    }
    if (s.skip && !compact) out.push(txt(w / 2, oy + 14, '分岐点・折り返し・既設路網と重なるため数えない', { anchor: 'middle', cls: 'xs-lb', fill: COL.clip }));
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" class="xs-svg">${out.join('')}</svg>`;
  }

  /**
   * 縦断図（上：地盤・路面と測点）と土積曲線（下：累加土量）。SVG の文字列と、距離⇔横位置の換算。
   * @param o { w, h, p: 縦断プロファイル {dist, elev, road}, st: 測点 [{d, tags, name}], cum: 測点ごとの累加土量（地山 m³）,
   *            bal: 路面を下げた場合の累加土量（null 可）, sel: 選んでいる測点の d（null 可） }
   */
  function longChart(o) {
    const { w, h, p, st, cum, bal } = o;
    const n = p.dist.length, Lm = p.dist[n - 1] || 1;
    const pad = { l: 64, r: 14 }, top = [8, Math.round(h * 0.44)], bot = [Math.round(h * 0.44) + 36, h - 22];
    const ticks = (span) => Math.max(1, Math.floor(span / 20));   // 目盛りの数（文字が重ならないよう、20px に1つまで）
    const X = (d) => pad.l + (w - pad.l - pad.r) * d / Lm;
    const out = [];
    // 上：縦断（地盤・路面）
    let e0 = Infinity, e1 = -Infinity;
    for (let i = 0; i < n; i++) for (const v of [p.elev[i], p.road[i]]) if (v === v) { e0 = Math.min(e0, v); e1 = Math.max(e1, v); }
    const em = Math.max(1, (e1 - e0) * 0.08); e0 -= em; e1 += em;
    const YE = (z) => top[0] + (top[1] - top[0]) * (e1 - z) / (e1 - e0);
    const es = niceStep(e1 - e0, Math.min(3, ticks(top[1] - top[0])));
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
    const cs = niceStep(c1 - c0, Math.min(3, ticks(bot[1] - bot[0])));
    for (let v = Math.ceil(c0 / cs) * cs; v <= c1; v += cs) out.push(line(pad.l, YC(v), w - pad.r, YC(v), `stroke="${COL.grid}"`), txt(pad.l - 6, YC(v) + 4, `${(Math.round(v) || 0).toLocaleString('ja-JP')}`, { anchor: 'end', cls: 'xs-ax' }));
    out.push(txt(6, bot[0] - 8, '累加土量（地山 m³）', { cls: 'xs-ax' }));
    const cp = st.map((s, j) => [X(s.d), YC(cum[j])]), z0 = YC(0);
    if (cp.length > 1) {
      const area = poly([[cp[0][0], z0], ...cp, [cp[cp.length - 1][0], z0]]);
      const id = `xsm${++uid}`;
      out.push(`<clipPath id="${id}u"><rect x="0" y="0" width="${w}" height="${px(z0)}"/></clipPath><clipPath id="${id}d"><rect x="0" y="${px(z0)}" width="${w}" height="${h}"/></clipPath>`);
      out.push(`<polygon points="${area}" fill="rgba(226,168,92,.35)" clip-path="url(#${id}u)"/><polygon points="${area}" fill="rgba(116,169,207,.35)" clip-path="url(#${id}d)"/>`);
    }
    out.push(line(pad.l, z0, w - pad.r, z0, `stroke="${COL.axis}" stroke-width="1"`));
    if (bal) out.push(`<polyline points="${poly(st.map((s, j) => [X(s.d), YC(bal[j])]))}" fill="none" stroke="${COL.bal}" stroke-width="1.5" stroke-dasharray="5 3"/>`);
    out.push(`<polyline points="${poly(cp)}" fill="none" stroke="${COL.mass}" stroke-width="2"/>`);
    // 0 の線の上下どちらが残土・不足か：線で消されないよう、線の後に白い縁取りで描き、0 の線と「累加土量」の文字を避ける
    out.push(txt(pad.l + 44, Math.min(YC(c1) + 12, z0 - 5), '↑ 残土側', { cls: 'xs-ax xs-halo' }), txt(pad.l + 44, Math.max(YC(c0) - 4, z0 + 14), '↓ 不足側', { cls: 'xs-ax xs-halo' }));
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

  /**
   * 平面位置図（SVG の文字列）。北が上・縦横同じ縮尺。等高線・沢筋・既設路網・ほかの路線・この路線と測点。
   * @param o { w, h, box: 描く範囲 {x0, y0, x1, y1}（m。図の縦横比に合わせて広げる）, dem: DEM の範囲（同じ形。外は灰色）,
   *            base: engine の planLines の結果（null 可）, nets: 既設路網の折れ線, others: ほかの路線の折れ線, route: { lines: 線と踊り場, color },
   *            st: 測点 [{ x, y, tx, ty: 進む向き, name, no: No. の番号（ほかは null）, end: 終点か }], pitch: No. の間隔 m,
   *            compact: 画面の図（文字・記号を控えめに）, view: 画面で動かした表示 { cx, cy, k }（null＝box の全体。Ver.1.45）,
   *            keep: 文字を置かない枠 [[x0, y0, x1, y1]]（画面のボタンの所） }
   * → { svg, tf: 世界座標 → 図の変換 { k, ox, oy, cx, cy } }
   */
  function plan(o) {
    const { w, h, base, compact } = o;
    const tf = o.view ? { k: o.view.k, ox: w / 2, oy: h / 2, cx: o.view.cx, cy: o.view.cy } : planFit(w, h, o.box, compact), k = tf.k;
    const X = (x) => tf.ox + (x - tf.cx) * k, Y = (y) => tf.oy - (y - tf.cy) * k;
    const path = (lines) => lines.map((pts) => 'M' + pts.map(([x, y]) => `${px(X(x))} ${px(Y(y))}`).join('L')).join('');
    const stroke = (lines, st) => (lines.length ? `<path d="${path(lines)}" fill="none" stroke-linejoin="round" stroke-linecap="round" ${st}/>` : '');
    const out = [`<rect width="${w}" height="${h}" fill="${o.dem ? COL.off : COL.map}"/>`];
    if (o.dem) out.push(`<rect x="${px(X(o.dem.x0))}" y="${px(Y(o.dem.y1))}" width="${px((o.dem.x1 - o.dem.x0) * k)}" height="${px((o.dem.y1 - o.dem.y0) * k)}" fill="${COL.map}"/>`);
    if (base) {
      out.push(stroke(base.contours.filter((c) => !c.major).map((c) => c.pts), 'stroke="#b49d7d" stroke-width="0.6"'));
      out.push(stroke(base.contours.filter((c) => c.major).map((c) => c.pts), 'stroke="#9a7f5a" stroke-width="1.1"'));
      out.push(stroke(base.streams, `stroke="${COL.stream}" stroke-width="1.4"`));
    }
    out.push(stroke(o.nets || [], `stroke="${COL.net}" stroke-width="1.6" stroke-dasharray="5 3"`));
    out.push(stroke(o.others || [], `stroke="${COL.other}" stroke-width="1.2"`));
    out.push(stroke(o.route.lines, `stroke="#fff" stroke-width="${compact ? 5.5 : 6.5}"`), stroke(o.route.lines, `stroke="${o.route.color}" stroke-width="${compact ? 3 : 3.4}"`));
    // 方位と縮尺の大きさ（g＝枠からの余白。方位＝半径 R の丸、縮尺＝長さ sb m の L字。どちらも本体と同じ形）
    const g = compact ? 12 : 14, R = compact ? 10 : 12, tick = compact ? 7 : 6;
    const tgt = (compact ? 90 : 120) / k, p10 = 10 ** Math.floor(Math.log10(tgt)), sb = [1, 2, 5, 10].map((v) => v * p10).filter((v) => v <= tgt).pop() || p10;
    // 文字は重ならない所にだけ置く（taken＝置いた文字の枠。図の端・方位・縮尺の所も空けておく）
    const fs = compact ? 10 : 10.5, taken = [[w - g - 2 * R - 4, 0, w, g + 2 * R + 18], [0, h - g - tick - 20, g + Math.max(sb * k, 50) + 6, h], ...(o.keep || [])];
    const fits = (x0, y0, x1, y1) => x0 >= 2 && x1 <= w - 2 && y0 >= 2 && y1 <= h - 2 && !taken.some((b) => x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1]);
    const place = (x, y, text, anchor) => {
      const tw = text.length * fs * 0.62, x0 = anchor === 'start' ? x : anchor === 'end' ? x - tw : x - tw / 2, b = [x0 - 2, y - fs, x0 + tw + 2, y + 3];
      if (!fits(...b)) return false;
      taken.push(b);
      return true;
    };
    // 測点：路線に直角な短い線と名前（文字は路線の左側。No. は図の上で間が空く間隔ごと＋終点。終点を先に置く）
    const every = [1, 2, 5, 10, 25, 50, 100].find((n) => n * o.pitch * k >= (compact ? 46 : 30)) || 100;
    const labels = [];
    for (const q of o.st) {
      const label = q.end || (q.no != null && q.no % every === 0);
      const x = X(q.x), y = Y(q.y), nx = -q.ty, ny = -q.tx, t = label ? 6 : 4;   // 図では y が下向き：左の法線は (−ty, −tx)
      out.push(line(x - nx * t, y - ny * t, x + nx * t, y + ny * t, `stroke="${o.route.color}" stroke-width="${label ? 1.6 : 1}"`));
      if (label) labels.push({ x: x + nx * 9, y: y + ny * 9 + 4, name: q.name, end: q.end, anchor: nx > 0.35 ? 'start' : nx < -0.35 ? 'end' : 'middle' });
    }
    labels.sort((a, b) => b.end - a.end);
    for (const l of labels) if (place(l.x, l.y, l.name, l.anchor)) out.push(txt(l.x, l.y, l.name, { anchor: l.anchor, cls: `${compact ? 'xs-pl' : 'xs-ps'} xs-halo` }));
    // 計曲線の標高（路線と測点の名前を避けて、線の途中のどこかに）
    if (base && !compact) {
      const rp = o.route.lines.flat().map(([x, y]) => [X(x), Y(y)]);
      const nearRoute = (sx, sy) => rp.some(([x, y]) => Math.abs(x - sx) < 22 && Math.abs(y - sy) < 12);
      for (const c of base.contours) {
        if (!c.major || c.pts.length < 2) continue;
        for (const f of [0.5, 0.3, 0.7, 0.15, 0.85]) {
          const [x, y] = c.pts[Math.floor((c.pts.length - 1) * f)], sx = X(x), sy = Y(y) + 3, text = `${Math.round(c.z)}`;
          if (!nearRoute(sx, sy - 3) && place(sx, sy, text, 'middle')) { out.push(txt(sx, sy, text, { anchor: 'middle', cls: 'xs-cz xs-halo' })); break; }
        }
      }
    }
    // 方位：3D の方位記号と同じ形（白い丸に赤い北・黒い南、上に赤い N）。縮尺：本体の地図と同じ L字（上に「100 m」、下に下辺と右端の縦線。白い縁取り）
    out.push(`<g transform="translate(${w - g - R} ${g + R + 12})"><circle r="${R}" fill="rgba(255,255,255,.88)" stroke="${COL.plan}" stroke-width="1.2"/>` +
      `<path d="M0 ${px(-0.78 * R)}L${px(0.3 * R)} 0.5H${px(-0.3 * R)}Z" fill="${COL.north}"/><path d="M0 ${px(0.64 * R)}L${px(0.3 * R)} 0.5H${px(-0.3 * R)}Z" fill="${COL.plan}"/>` +
      `${txt(0, -R - 3, 'N', { anchor: 'middle', cls: 'xs-nt xs-halo' })}</g>`);
    const sd = `M${g} ${h - g}H${px(g + sb * k)}V${h - g - tick}`, lw = compact ? 2.5 : 2;
    out.push(`<path d="${sd}" fill="none" stroke="#fff" stroke-width="${lw + 2.5}" stroke-linecap="square"/><path d="${sd}" fill="none" stroke="${COL.plan}" stroke-width="${lw}" stroke-linecap="square"/>`,
      txt(g, h - g - tick - 4, sb >= 1000 ? `${sb / 1000} km` : `${sb} m`, { cls: 'xs-sb xs-halo' }));
    return { svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" class="xs-svg">${out.join('')}</svg>`, tf };
  }
  /** 範囲 box の全体が w×h の図に入る変換（plan の初めの表示。画面で動かせる範囲の基準にもする） */
  function planFit(w, h, box, compact) {
    const m = compact ? 8 : 14, k = Math.min((w - 2 * m) / Math.max(1, box.x1 - box.x0), (h - 2 * m) / Math.max(1, box.y1 - box.y0));
    return { k, ox: w / 2, oy: h / 2, cx: (box.x0 + box.x1) / 2, cy: (box.y0 + box.y1) / 2 };
  }
  /**
   * 位置図の上に重ねる測点の印（tf＝plan の変換。sel・hover＝{ x, y, name } か null）。
   * sel＝選んでいる測点（橙の丸と札）、hover＝マウスの所でクリックすると選ばれる測点（濃い緑の輪と札。sel の札と重なれば、その上か下へずらす）
   */
  function planPins(w, h, tf, sel, hover) {
    const at = (q) => {
      const x = tf.ox + (q.x - tf.cx) * tf.k, y = tf.oy - (q.y - tf.cy) * tf.k, tw = q.name.length * 7 + 12;
      return { x, y, tw, lx: Math.max(2, Math.min(w - tw - 2, x - tw / 2)), ly: y - 30 < 2 ? y + 12 : y - 30, name: q.name };
    };
    const tag = (p, color) => `<rect x="${px(p.lx)}" y="${px(p.ly)}" width="${p.tw}" height="18" rx="4" fill="${color}"/>${txt(p.lx + p.tw / 2, p.ly + 13, p.name, { anchor: 'middle', cls: 'xs-pin' })}`;
    const s = sel && at(sel), q = hover && at(hover), out = [];
    if (s) out.push(`<circle cx="${px(s.x)}" cy="${px(s.y)}" r="9" fill="${COL.sel}" fill-opacity=".25"/><circle cx="${px(s.x)}" cy="${px(s.y)}" r="4.5" fill="${COL.sel}" stroke="#fff" stroke-width="1.6"/>`, tag(s, COL.sel));
    if (q) {
      if (s && Math.abs(q.ly - s.ly) < 20 && q.lx < s.lx + s.tw + 2 && s.lx < q.lx + q.tw + 2) q.ly = s.ly - 20 < 2 ? s.ly + 20 : s.ly - 20;
      out.push(`<circle cx="${px(q.x)}" cy="${px(q.y)}" r="8" fill="none" stroke="#fff" stroke-width="5"/><circle cx="${px(q.x)}" cy="${px(q.y)}" r="8" fill="none" stroke="${COL.pick}" stroke-width="2.4"/>`, tag(q, COL.pick));
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" class="xs-svg">${out.join('')}</svg>`;
  }

  return { section, sectionFrame, longChart, plan, planFit, planPins, COL };
})();
