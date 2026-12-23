/*
 * 作業道NAVI 縦断面図
 *  地盤高（灰）と路面高の目安（勾配区分で色分け）、地盤傾斜の帯、沢筋横断位置、排水施設の推奨位置を表示する。
 *  3D の走行視点（Ver.1.33）では、今いる地点に「現在位置」の印（cursor）を出し、グラフのクリック・ドラッグでその地点へ移れる（onPick）。
 */
(function (G) {
  'use strict';

  const COLORS = { ground: '#9aa59f', ok: '#2e9d5b', warn: '#f08c00', ng: '#d6336c', water: 'rgba(28,110,232,.18)', sb: '#343a40', drain: '#1971c2', grid: '#e6ebe8', axis: '#4c5a52', cursor: '#e8590c' };
  const M = { l: 56, r: 18, t: 14, b: 44 };
  const BAND = 10; // 地盤傾斜帯の高さ
  const FONT = getComputedStyle(document.documentElement).getPropertyValue('--font').trim() || 'sans-serif';   // 文字の書体（CSS の --font）

  function niceStep(range, target) {
    const raw = range / Math.max(1, target);
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const f = raw / p;
    return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * p;
  }

  class ProfileChart {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.p = null; this.stats = null; this.drains = null; this.hover = -1;
      this.cursor = -1;    // 現在位置の点の番号（走行視点。-1＝なし）
      this.onHover = null; // (index | -1)
      this.onPick = null;  // (index)：クリック・ドラッグした地点（設定されている間だけ。走行視点）
      new ResizeObserver(() => this.render()).observe(canvas);
      canvas.addEventListener('pointerdown', (e) => {
        const i = this.onPick && e.button === 0 ? this._indexAt(e, true) : -1;
        if (i < 0) return;
        canvas.setPointerCapture(e.pointerId);
        this.onPick(i);
      });
      canvas.addEventListener('pointermove', (e) => {
        if (this.onPick && canvas.hasPointerCapture(e.pointerId)) { const i = this._indexAt(e, true); if (i >= 0) this.onPick(i); }
        this.setHover(this._indexAt(e), true);
      });
      canvas.addEventListener('pointerleave', () => this.setHover(-1, true));
    }
    /** 同じ路線のデータなら現在位置の印は残す（排水施設の表示の切り替え等で描き直すとき） */
    setData(p, stats, drains) {
      if (p !== this.p) this.cursor = -1;
      this.p = p; this.stats = stats; this.drains = drains || null; this.hover = -1;
      this.render();
    }
    setHover(i, notify) {
      if (i === this.hover) return;
      this.hover = i;
      this.render();
      if (notify && this.onHover) this.onHover(i);
    }
    setCursor(i) {
      if (i === this.cursor) return;
      this.cursor = i;
      this.render();
    }
    _geom() {
      const r = this.canvas.getBoundingClientRect();
      return { W: r.width, H: r.height, pw: r.width - M.l - M.r, ph: r.height - M.t - M.b };
    }
    /** マウスの位置に最も近い点の番号（グラフの外は -1。clamp なら左右の端に寄せる） */
    _indexAt(e, clamp) {
      if (!this.p) return -1;
      const r = this.canvas.getBoundingClientRect();
      const { pw } = this._geom();
      let x = e.clientX - r.left - M.l;
      if (clamp) x = Math.min(pw, Math.max(0, x));
      else if (x < 0 || x > pw) return -1;
      const d = this.p.dist, D = d[d.length - 1];
      const target = x / pw * D;
      let lo = 0, hi = d.length - 1;
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (d[m] < target) lo = m; else hi = m; }
      return target - d[lo] < d[hi] - target ? lo : hi;
    }
    render() {
      const { canvas, ctx } = this;
      const dpr = window.devicePixelRatio || 1;
      const { W, H, pw, ph } = this._geom();
      canvas.width = Math.max(1, Math.round(W * dpr)); canvas.height = Math.max(1, Math.round(H * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const p = this.p;
      if (!p || pw < 50 || ph < 30) return;
      const n = p.dist.length, D = p.dist[n - 1] || 1;
      const st = this.stats;
      let zmin = Infinity, zmax = -Infinity;
      for (let i = 0; i < n; i++) {
        zmin = Math.min(zmin, p.elev[i], p.road[i]); zmax = Math.max(zmax, p.elev[i], p.road[i]);
      }
      const pad = Math.max(2, (zmax - zmin) * 0.08);
      zmin -= pad; zmax += pad;
      const X = (d) => M.l + d / D * pw;
      const Y = (z) => M.t + (zmax - z) / (zmax - zmin) * ph;

      // 格子と目盛
      ctx.font = `11px ${FONT}`;
      ctx.fillStyle = COLORS.axis; ctx.strokeStyle = COLORS.grid; ctx.lineWidth = 1;
      const zs = niceStep(zmax - zmin, 5);
      ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
      for (let z = Math.ceil(zmin / zs) * zs; z <= zmax; z += zs) {
        const y = Math.round(Y(z)) + 0.5;
        ctx.beginPath(); ctx.moveTo(M.l, y); ctx.lineTo(M.l + pw, y); ctx.stroke();
        ctx.fillText(z.toFixed(zs < 1 ? 1 : 0), M.l - 6, y);
      }
      const ds = niceStep(D, Math.max(4, pw / 90));
      ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      for (let d = 0; d <= D + 1e-6; d += ds) {
        const x = Math.round(X(d)) + 0.5;
        ctx.beginPath(); ctx.moveTo(x, M.t); ctx.lineTo(x, M.t + ph); ctx.stroke();
        ctx.fillText(`${d.toFixed(0)}`, x, M.t + ph + BAND + 6);
      }
      ctx.save();
      ctx.translate(14, M.t + ph / 2); ctx.rotate(-Math.PI / 2);
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('標高 (m)', 0, 0);
      ctx.restore();
      ctx.textAlign = 'right'; ctx.textBaseline = 'top';
      ctx.fillText('距離 (m)', M.l + pw, M.t + ph + BAND + 20);
      ctx.textAlign = 'left';
      ctx.fillText('地盤傾斜', 4, M.t + ph + 1);

      // 沢筋横断（背景の青帯）
      ctx.fillStyle = COLORS.water;
      for (let i = 0; i < n - 1; i++) {
        if (p.stream[i] >= 0.45) ctx.fillRect(X(p.dist[i]), M.t, Math.max(1, X(p.dist[i + 1]) - X(p.dist[i])), ph);
      }
      // 地盤傾斜の帯
      const cls = G.SDEngine.SLOPE_CLASSES;
      for (let i = 0; i < n - 1; i++) {
        const s = p.slope[i];
        if (s !== s) continue;
        let k = 0; while (s >= cls[k].max) k++;
        const c = cls[k].rgb;
        ctx.fillStyle = `rgb(${c[0]},${c[1]},${c[2]})`;
        ctx.fillRect(X(p.dist[i]), M.t + ph + 2, Math.max(1, X(p.dist[i + 1]) - X(p.dist[i]) + 0.5), BAND - 2);
      }
      // 地盤高
      ctx.strokeStyle = COLORS.ground; ctx.lineWidth = 1.5; ctx.setLineDash([]);
      ctx.beginPath();
      for (let i = 0; i < n; i++) { const x = X(p.dist[i]), y = Y(p.elev[i]); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
      ctx.stroke();
      // 路面高（勾配区分で色分け）
      const gStd = st ? st.gradeStd : 10, gMax = st ? st.gradeMax : 14;
      const colorOf = (g) => { const a = Math.abs(g); return a <= gStd ? COLORS.ok : a <= gMax ? COLORS.warn : COLORS.ng; };
      ctx.lineWidth = 3; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      let i0 = 0;
      while (i0 < n - 1) {
        const col = colorOf(p.grade[i0]);
        let i1 = i0 + 1;
        while (i1 < n - 1 && colorOf(p.grade[i1]) === col) i1++;
        ctx.strokeStyle = col;
        ctx.beginPath();
        for (let i = i0; i <= i1; i++) { const x = X(p.dist[i]), y = Y(p.road[i]); i === i0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y); }
        ctx.stroke();
        i0 = i1;
      }
      // スイッチバック位置（濃い灰色の縦破線と「SB」記号）
      const sbs = p.sbDist || [];
      ctx.font = `bold 9px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      for (let k = 0; k < sbs.length; k++) {
        const x = Math.round(X(sbs[k])) + 0.5;
        ctx.strokeStyle = COLORS.sb; ctx.lineWidth = 1.5; ctx.setLineDash([5, 3]);
        ctx.beginPath(); ctx.moveTo(x, M.t + 14); ctx.lineTo(x, M.t + ph); ctx.stroke(); ctx.setLineDash([]);
        ctx.fillStyle = COLORS.sb;
        ctx.beginPath(); ctx.roundRect ? ctx.roundRect(x - 11, M.t + 2, 22, 13, 6.5) : ctx.rect(x - 11, M.t + 2, 22, 13); ctx.fill();
        ctx.fillStyle = '#fff'; ctx.fillText('SB', x, M.t + 9);
      }
      // 排水施設の推奨位置（横断溝＝路面を横切る青い短線、洗い越し＝青いひし形）
      const drains = this.drains ? this.drains.points : [];
      const roadAt = (d) => {
        let lo = 0, hi = n - 1;
        while (hi - lo > 1) { const m = (lo + hi) >> 1; if (p.dist[m] < d) lo = m; else hi = m; }
        const t = (d - p.dist[lo]) / ((p.dist[hi] - p.dist[lo]) || 1);
        return p.road[lo] + (p.road[hi] - p.road[lo]) * t;
      };
      for (const q of drains) {
        const x = X(q.d), y = Y(roadAt(q.d));
        ctx.beginPath();
        if (q.type === 'ford') { ctx.moveTo(x, y - 5); ctx.lineTo(x + 5, y); ctx.lineTo(x, y + 5); ctx.lineTo(x - 5, y); ctx.closePath(); }
        else { ctx.rect(x - 1.5, y - 5, 3, 10); }
        ctx.fillStyle = COLORS.drain; ctx.fill(); ctx.lineWidth = 1.2; ctx.strokeStyle = '#fff'; ctx.stroke();
      }
      // 枠
      ctx.strokeStyle = '#c9d2cc'; ctx.lineWidth = 1;
      ctx.strokeRect(M.l + 0.5, M.t + 0.5, pw, ph);

      // 現在位置（走行視点）：橙の縦線と、上端の下向きの三角
      const cu = this.cursor;
      if (cu >= 0 && cu < n) {
        const x = X(p.dist[cu]);
        ctx.strokeStyle = COLORS.cursor; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(x, M.t); ctx.lineTo(x, M.t + ph); ctx.stroke();
        ctx.fillStyle = COLORS.cursor;
        ctx.beginPath(); ctx.moveTo(x - 6, M.t); ctx.lineTo(x + 6, M.t); ctx.lineTo(x, M.t + 8); ctx.closePath(); ctx.fill();
        ctx.fillStyle = '#fff'; ctx.lineWidth = 2.5;
        ctx.beginPath(); ctx.arc(x, Y(p.road[cu]), 5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      }
      // ホバー（現在位置の説明は 3D の走行視点の欄に出すので、ここはマウスを重ねた所だけ）
      const h = this.hover;
      if (h >= 0 && h < n) {
        const x = X(p.dist[h]);
        ctx.strokeStyle = 'rgba(31,42,36,.55)'; ctx.lineWidth = 1; ctx.setLineDash([4, 3]);
        ctx.beginPath(); ctx.moveTo(x, M.t); ctx.lineTo(x, M.t + ph); ctx.stroke(); ctx.setLineDash([]);
        ctx.fillStyle = '#fff'; ctx.strokeStyle = colorOf(p.grade[h]); ctx.lineWidth = 2.5;
        ctx.beginPath(); ctx.arc(x, Y(p.road[h]), 4.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        const g = p.grade[h];
        const lines = [
          `距離 ${p.dist[h].toFixed(1)} m`,
          `地盤高 ${p.elev[h].toFixed(1)} m ／ 路面 ${p.road[h].toFixed(1)} m`,
          `縦断勾配 ${g >= 0 ? '+' : ''}${g.toFixed(1)}°（${(Math.tan(g * Math.PI / 180) * 100).toFixed(0)}%）`,
          `地盤傾斜 ${p.slope[h] === p.slope[h] ? p.slope[h].toFixed(0) : '-'}°　想定切土高 ${p.cut[h].toFixed(1)} m`,
        ];
        if (p.stream[h] >= 0.45) lines.push('沢筋・水みちを横断');
        if (sbs.some((d) => Math.abs(d - p.dist[h]) <= 8)) lines.push('スイッチバック（切り返し）地点');
        const dq = drains.find((q) => Math.abs(q.d - p.dist[h]) <= 3);
        if (dq) lines.push(`推奨：${dq.label}`);
        ctx.font = `12px ${FONT}`;
        const tw = Math.max(...lines.map((s) => ctx.measureText(s).width)) + 16, th = lines.length * 17 + 10;
        let tx = x + 12; if (tx + tw > W - 4) tx = x - 12 - tw;
        const ty = M.t + 6;
        ctx.fillStyle = 'rgba(255,255,255,.95)'; ctx.strokeStyle = '#c9d2cc'; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.roundRect ? ctx.roundRect(tx, ty, tw, th, 6) : ctx.rect(tx, ty, tw, th); ctx.fill(); ctx.stroke();
        ctx.fillStyle = '#1f2a24'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
        lines.forEach((s, k) => ctx.fillText(s, tx + 8, ty + 6 + k * 17));
      }
    }
  }

  G.ProfileChart = ProfileChart;
})(window);
