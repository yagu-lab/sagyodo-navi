/*
 * 作業道NAVI 解析エンジン
 *  - 地形解析（傾斜・陰影・等高線・集水/沢筋推定）
 *  - 指針準拠の経路探索（進行方向付き格子A*）
 *  - 路線評価（縦断プロファイル・集計）
 * Web Worker と Node（テスト）の両方から読み込めるよう、副作用は globalThis.SDEngine への登録のみ。
 *
 * 座標の約束:
 *   world 座標 = 平面直角座標系のメートル (X=東向き, Y=北向き)
 *   グリッド (w,h,res,x0,y0): x0,y0 は左上隅の world 座標。セル(i,j) の中心は
 *   X = x0 + (i+0.5)*res, Y = y0 - (j+0.5)*res
 */
(function (G) {
  'use strict';

  const DEG = 180 / Math.PI;
  const RAD = Math.PI / 180;
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

  /* ------------------------------------------------------------------ *
   * 最小ヒープ（キー=float64, 値=int32）
   * ------------------------------------------------------------------ */
  class Heap {
    constructor(cap = 1 << 16) {
      this.k = new Float64Array(cap);
      this.v = new Int32Array(cap);
      this.n = 0;
    }
    push(key, val) {
      if (this.n === this.k.length) this.grow();
      const k = this.k, v = this.v;
      let i = this.n++;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (k[p] <= key) break;
        k[i] = k[p]; v[i] = v[p]; i = p;
      }
      k[i] = key; v[i] = val;
    }
    pop() {
      const k = this.k, v = this.v;
      const top = v[0];
      const n = --this.n;
      if (n > 0) {
        const key = k[n], val = v[n];
        let i = 0;
        for (;;) {
          let c = 2 * i + 1;
          if (c >= n) break;
          if (c + 1 < n && k[c + 1] < k[c]) c++;
          if (k[c] >= key) break;
          k[i] = k[c]; v[i] = v[c]; i = c;
        }
        k[i] = key; v[i] = val;
      }
      return top;
    }
    grow() {
      const nk = new Float64Array(this.k.length * 2); nk.set(this.k); this.k = nk;
      const nv = new Int32Array(this.v.length * 2); nv.set(this.v); this.v = nv;
    }
  }

  /* ------------------------------------------------------------------ *
   * ラスタ基本処理
   * ------------------------------------------------------------------ */

  /** 欠測(NaN)を除いたブロック平均で 1/f に縮小 */
  function downsample(data, w, h, f) {
    if (f <= 1) return { data, w, h };
    const W = Math.ceil(w / f), H = Math.ceil(h / f);
    const out = new Float32Array(W * H);
    for (let J = 0; J < H; J++) {
      const j0 = J * f, j1 = Math.min(h, j0 + f);
      for (let I = 0; I < W; I++) {
        const i0 = I * f, i1 = Math.min(w, i0 + f);
        let s = 0, n = 0;
        for (let j = j0; j < j1; j++) {
          let p = j * w + i0;
          for (let i = i0; i < i1; i++, p++) {
            const v = data[p];
            if (v === v) { s += v; n++; }
          }
        }
        out[J * W + I] = n ? s / n : NaN;
      }
    }
    return { data: out, w: W, h: H };
  }

  /** [1,2,1] の分離型平滑化（NaN対応） */
  function smooth121(src, w, h) {
    const tmp = new Float32Array(w * h);
    const out = new Float32Array(w * h);
    for (let j = 0; j < h; j++) {
      const r = j * w;
      for (let i = 0; i < w; i++) {
        const c = src[r + i];
        if (c !== c) { tmp[r + i] = NaN; continue; }
        let s = 2 * c, n = 2;
        if (i > 0) { const v = src[r + i - 1]; if (v === v) { s += v; n++; } }
        if (i < w - 1) { const v = src[r + i + 1]; if (v === v) { s += v; n++; } }
        tmp[r + i] = s / n;
      }
    }
    for (let j = 0; j < h; j++) {
      const r = j * w;
      for (let i = 0; i < w; i++) {
        const c = tmp[r + i];
        if (c !== c) { out[r + i] = NaN; continue; }
        let s = 2 * c, n = 2;
        if (j > 0) { const v = tmp[r - w + i]; if (v === v) { s += v; n++; } }
        if (j < h - 1) { const v = tmp[r + w + i]; if (v === v) { s += v; n++; } }
        out[r + i] = s / n;
      }
    }
    return out;
  }

  /**
   * Horn法の勾配。cb(p, gx, gy) を各有効セルで呼ぶ（配列を確保しない版）。
   * gx = dz/dX(東), gy = dz/dY(北)
   */
  function forEachGradient(z, w, h, res, cb) {
    const inv = 1 / (8 * res);
    for (let j = 0; j < h; j++) {
      const jn = j > 0 ? j - 1 : j, js = j < h - 1 ? j + 1 : j;
      for (let i = 0; i < w; i++) {
        const p = j * w + i;
        const c = z[p];
        if (c !== c) continue;
        const iw = i > 0 ? i - 1 : i, ie = i < w - 1 ? i + 1 : i;
        let a = z[jn * w + iw], b = z[jn * w + i], cc = z[jn * w + ie];
        let d = z[j * w + iw], f = z[j * w + ie];
        let g = z[js * w + iw], hh = z[js * w + i], ii = z[js * w + ie];
        if (a !== a) a = c; if (b !== b) b = c; if (cc !== cc) cc = c;
        if (d !== d) d = c; if (f !== f) f = c;
        if (g !== g) g = c; if (hh !== hh) hh = c; if (ii !== ii) ii = c;
        const gx = ((cc + 2 * f + ii) - (a + 2 * d + g)) * inv;
        const gy = ((a + 2 * b + cc) - (g + 2 * hh + ii)) * inv;
        cb(p, gx, gy);
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * 集水面積（Priority-Flood によるくぼ地処理 + D8）
   * ------------------------------------------------------------------ */
  /** seed：各セルの初めの集水面積（省略時はセルの面積。切り出した範囲の外から流れ込む水を縁のセルに与えるとき使う） */
  function flowAccumulation(z, w, h, res, seed) {
    const N = w * h;
    const filled = new Float64Array(N);
    const state = new Uint8Array(N); // 0=未処理 1=欠測 2=キュー済
    const order = new Int32Array(N);
    let on = 0;
    const heap = new Heap(1 << 16);
    const EPS = 1e-4;
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const p = j * w + i;
        if (z[p] !== z[p]) { state[p] = 1; continue; }
        let edge = i === 0 || j === 0 || i === w - 1 || j === h - 1;
        if (!edge) {
          for (let dj = -1; dj <= 1 && !edge; dj++)
            for (let di = -1; di <= 1; di++) {
              const q = z[p + dj * w + di];
              if (q !== q) { edge = true; break; }
            }
        }
        if (edge) { filled[p] = z[p]; state[p] = 2; heap.push(z[p], p); }
      }
    }
    while (heap.n > 0) {
      const c = heap.pop();
      order[on++] = c;
      const ci = c % w, cj = (c / w) | 0;
      for (let dj = -1; dj <= 1; dj++) {
        const nj = cj + dj;
        if (nj < 0 || nj >= h) continue;
        for (let di = -1; di <= 1; di++) {
          const ni = ci + di;
          if ((di === 0 && dj === 0) || ni < 0 || ni >= w) continue;
          const n = nj * w + ni;
          if (state[n] !== 0) continue;
          state[n] = 2;
          const fv = Math.max(z[n], filled[c] + EPS);
          filled[n] = fv;
          heap.push(fv, n);
        }
      }
    }
    const cellA = res * res;
    const acc = new Float32Array(N);
    for (let t = 0; t < on; t++) { const c = order[t]; acc[c] = seed ? seed[c] : cellA; }
    // 多方向流下（MFD, Quinn 型: 勾配^1.1 × 等高線長で按分）。平滑な斜面では分散し、
    // 凹地形（沢・0次谷）でのみ集中するため、D8 のような直線状の偽の水みちが出にくい。
    const SQ2 = Math.SQRT2;
    const nIdx = new Int32Array(8), nW = new Float64Array(8);
    for (let t = on - 1; t >= 0; t--) {
      const c = order[t];
      const ci = c % w, cj = (c / w) | 0;
      const fc = filled[c];
      let cnt = 0, sw = 0;
      for (let dj = -1; dj <= 1; dj++) {
        const nj = cj + dj;
        if (nj < 0 || nj >= h) continue;
        for (let di = -1; di <= 1; di++) {
          const ni = ci + di;
          if ((di === 0 && dj === 0) || ni < 0 || ni >= w) continue;
          const n = nj * w + ni;
          if (state[n] !== 2) continue;
          const diag = di && dj;
          const s = (fc - filled[n]) / (diag ? SQ2 : 1);
          if (s <= 0) continue;
          const wt = Math.pow(s, 1.1) * (diag ? 0.354 : 0.5);
          nIdx[cnt] = n; nW[cnt] = wt; cnt++; sw += wt;
        }
      }
      if (cnt === 0) continue;
      const a = acc[c] / sw;
      for (let m = 0; m < cnt; m++) acc[nIdx[m]] += a * nW[m];
    }
    return acc;
  }

  /** チャンファー距離変換（メートル）。seed[p]=1 のセルからの近似距離 */
  function distanceTransform(seed, w, h, res) {
    const INF = 1e9;
    const d = new Float32Array(w * h);
    for (let p = 0; p < w * h; p++) d[p] = seed[p] ? 0 : INF;
    const a = res, b = res * Math.SQRT2;
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const p = j * w + i;
        let v = d[p];
        if (i > 0) v = Math.min(v, d[p - 1] + a);
        if (j > 0) {
          v = Math.min(v, d[p - w] + a);
          if (i > 0) v = Math.min(v, d[p - w - 1] + b);
          if (i < w - 1) v = Math.min(v, d[p - w + 1] + b);
        }
        d[p] = v;
      }
    }
    for (let j = h - 1; j >= 0; j--) {
      for (let i = w - 1; i >= 0; i--) {
        const p = j * w + i;
        let v = d[p];
        if (i < w - 1) v = Math.min(v, d[p + 1] + a);
        if (j < h - 1) {
          v = Math.min(v, d[p + w] + a);
          if (i < w - 1) v = Math.min(v, d[p + w + 1] + b);
          if (i > 0) v = Math.min(v, d[p + w - 1] + b);
        }
        d[p] = v;
      }
    }
    return d;
  }

  const BLOCK = 16;   // 縦の処理でまとめて扱う列の数（1列ずつだとメモリを飛び飛びに読むため、広い範囲で遅い）
  /** 半幅 r セルの箱型平滑（NaN対応・分離型） */
  function boxBlur(src, w, h, r) {
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
    /** n 個並んだ m 本の列を B 本ずつ。at(line, i) の番地＝line*ls + i*is */
    const pass = (inp, outp, n, m, ls, is, B) => {
      const cs = new Float64Array((n + 1) * B), cn = new Int32Array((n + 1) * B);
      for (let l0 = 0; l0 < m; l0 += B) {
        const nb = Math.min(B, m - l0);
        for (let i = 0; i < n; i++) {
          for (let b = 0; b < nb; b++) {
            const v = inp[(l0 + b) * ls + i * is], ok = v === v, q = i * B + b;
            cs[q + B] = cs[q] + (ok ? v : 0); cn[q + B] = cn[q] + (ok ? 1 : 0);
          }
        }
        for (let i = 0; i < n; i++) {
          const a = Math.max(0, i - r) * B, e = Math.min(n, i + r + 1) * B;
          for (let b = 0; b < nb; b++) {
            const p = (l0 + b) * ls + i * is;
            outp[p] = inp[p] !== inp[p] ? NaN : (cs[e + b] - cs[a + b]) / (cn[e + b] - cn[a + b]);
          }
        }
      }
    };
    pass(src, tmp, w, h, w, 1, 1);
    pass(tmp, out, h, w, 1, w, BLOCK);
    return out;
  }

  /**
   * 既設作業道（林道）の候補を DEM の微地形から推定する。
   * 「周囲（約12m範囲）の斜面は傾いているのに、局所的には平らな幅の狭い帯」を道の路面とみなす。
   *  - 局所傾斜 < min(15°, 周囲の傾斜 − 7°) かつ 周囲の傾斜 ≥ 12°
   *  - 沢筋（集水の多い谷底）は除外
   *  - 連結成分ごとに、細長い（幅約4m以下が大半）・一定以上の長さのものだけを残す
   * @param zr 平滑化前の標高（元解像度に近いグリッド）
   * @param streamAt (i, j) => 沢筋スコア
   */
  function detectRoads(zr, w, h, res, streamAt) {
    const N = w * h;
    const local = new Float32Array(N).fill(NaN), regional = new Float32Array(N).fill(NaN);
    forEachGradient(zr, w, h, res, (p, a, b) => { local[p] = Math.atan(Math.hypot(a, b)) * DEG; });
    const rad = Math.max(2, Math.round(6 / res));
    const zb = boxBlur(boxBlur(zr, w, h, rad), w, h, rad);
    forEachGradient(zb, w, h, res, (p, a, b) => { regional[p] = Math.atan(Math.hypot(a, b)) * DEG; });
    const cand = new Uint8Array(N);
    for (let p = 0; p < N; p++) {
      const g = regional[p], l = local[p];
      if (g >= 12 && l < Math.min(15, g - 7) && streamAt(p % w, (p / w) | 0) < 0.3) cand[p] = 1;
    }
    // 連結成分の形状判定
    const er = Math.max(1, Math.round(2.75 / res)); // 一辺約5.5mの正方形が丸ごと入る＝道としては幅が広すぎる
    const isWide = (p) => {
      const i = p % w, j = (p / w) | 0;
      if (i < er || j < er || i >= w - er || j >= h - er) return false;
      for (let dj = -er; dj <= er; dj++) for (let di = -er; di <= er; di++) if (!cand[p + dj * w + di]) return false;
      return true;
    };
    const mask = new Uint8Array(N), seen = new Uint8Array(N), queue = new Int32Array(N);
    let count = 0, area = 0;
    for (let s0 = 0; s0 < N; s0++) {
      if (!cand[s0] || seen[s0]) continue;
      let qh = 0, qt = 0;
      queue[qt++] = s0; seen[s0] = 1;
      let i0 = w, i1 = 0, j0 = h, j1 = 0, wide = 0;
      while (qh < qt) {
        const p = queue[qh++];
        const i = p % w, j = (p / w) | 0;
        if (i < i0) i0 = i; if (i > i1) i1 = i; if (j < j0) j0 = j; if (j > j1) j1 = j;
        if (isWide(p)) wide++;
        for (let dj = -1; dj <= 1; dj++) {
          const nj = j + dj; if (nj < 0 || nj >= h) continue;
          for (let di = -1; di <= 1; di++) {
            const ni = i + di; if (ni < 0 || ni >= w) continue;
            const q = nj * w + ni;
            if (cand[q] && !seen[q]) { seen[q] = 1; queue[qt++] = q; }
          }
        }
      }
      const n = qt, a = n * res * res, diag = Math.hypot(i1 - i0 + 1, j1 - j0 + 1) * res;
      if (a >= 30 && diag >= 20 && wide / n < 0.15) {
        for (let t = 0; t < n; t++) mask[queue[t]] = 1;
        count++; area += a;
      }
    }
    return { mask, w, h, res, count, length: area / 3 }; // 延長は平均幅3mとして概算
  }

  /* ------------------------------------------------------------------ *
   * 解析グリッド（約1m・平滑化済み）の構築
   * ------------------------------------------------------------------ */
  const STREAM_A0 = 400;     // 水みち（0次谷）とみなし始める集水面積 m2
  const STREAM_A1 = 20000;   // 明瞭な沢とみなす集水面積 m2
  const STREAM_FORD = 0.45; // 洗い越しを置く・位置図に描く沢筋の沢筋スコア（集水面積 約 2,300m²＝0.23ha 以上）
  const BRANCH_A = 5000;     // 「渓流沿い」バッファの基準となる集水面積 m2
  const BRANCH_BUF = 12;     // 渓流沿いとみなす距離 m
  const MAX_ANALYSIS_CELLS = 4e6;   // DEM 全体の解析格子の上限（0.5m の DEM なら約 400ha まで 1m）
  const MAX_FOCUS_CELLS = 6e6;      // 事業エリアだけを細かく解析し直すときの格子の上限（外枠で約 600ha。約 400ha の区域が斜めの形でも 1m に収まるように）

  /**
   * 切り出した範囲の縁のうち、水が内側へ流れ込む所（内隣のセルが 5°相当以上低い）に、
   * 全体の解析グリッドの集水面積（範囲の外の上流を含む）を初めの値として与える。
   * 外から入る沢の大きさを、切り出しても正しく保つため。
   */
  function inflowSeed(z, w, h, res, dem, G) {
    const cellA = res * res, seed = new Float32Array(w * h).fill(cellA), drop = res * 0.087;
    const put = (i, j, q) => {
      const p = j * w + i, zp = z[p], zq = z[q];
      if (zp !== zp || zq !== zq || zp - zq < drop) return;
      const a = sampleNearest(G, G.acc, dem.x0 + (i + 0.5) * res, dem.y0 - (j + 0.5) * res);
      if (a > cellA) seed[p] = a;
    };
    if (w < 3 || h < 3) return seed;
    for (let i = 1; i < w - 1; i++) { put(i, 0, w + i); put(i, h - 1, (h - 2) * w + i); }
    for (let j = 1; j < h - 1; j++) { put(0, j, j * w + 1); put(w - 1, j, j * w + w - 2); }
    return seed;
  }

  /** 解析の格子をおよそ 1m にする間引きの倍率（0.5m メッシュなら 2、1m 以上のメッシュはそのまま） */
  const fineFactor = (res) => Math.max(1, Math.round(1.0 / res));

  /**
   * @param opts.f       間引きの倍率（省略時は 1m、広すぎれば MAX_ANALYSIS_CELLS に収まるまで粗くする）
   * @param opts.inflow  切り出した範囲を解析するときの、全体の解析グリッド。範囲の外から流れ込む集水面積を縁に与える
   * @param opts.noRoads 既設路網（推定）を検出しない（切り出した範囲の解析。推定は全体の 0.5m で済んでいる）
   */
  function buildAnalysis(dem, progress, opts = {}) {
    let f = opts.f || fineFactor(dem.res);
    if (!opts.f) while ((dem.w / f) * (dem.h / f) > MAX_ANALYSIS_CELLS) f++;
    progress && progress('解析用グリッドを作成中…', 0.1);
    const ds = downsample(dem.data, dem.w, dem.h, f);
    const w = ds.w, h = ds.h, res = dem.res * f, N = w * h;
    const z = smooth121(ds.data, w, h);
    progress && progress('傾斜を計算中…', 0.25);
    const gx = new Float32Array(N), gy = new Float32Array(N), slope = new Float32Array(N).fill(NaN);
    forEachGradient(z, w, h, res, (p, a, b) => {
      gx[p] = a; gy[p] = b;
      slope[p] = Math.atan(Math.sqrt(a * a + b * b)) * DEG;
    });
    progress && progress('集水地形（沢筋・0次谷）を解析中…', 0.45);
    const acc = flowAccumulation(z, w, h, res, opts.inflow ? inflowSeed(z, w, h, res, dem, opts.inflow) : null);
    const stream = new Float32Array(N);
    const seed = new Uint8Array(N);
    const l0 = Math.log10(STREAM_A0), l1 = Math.log10(STREAM_A1);
    for (let p = 0; p < N; p++) {
      const A = acc[p];
      if (A > STREAM_A0) stream[p] = clamp((Math.log10(A) - l0) / (l1 - l0), 0, 1);
      if (A >= BRANCH_A) seed[p] = 1;
    }
    progress && progress('渓流沿いの範囲を解析中…', 0.6);
    const dist = distanceTransform(seed, w, h, res);
    const near = new Float32Array(N);
    for (let p = 0; p < N; p++) near[p] = clamp(1 - dist[p] / BRANCH_BUF, 0, 1);
    if (opts.noRoads) return { w, h, res, x0: dem.x0, y0: dem.y0, factor: f, z, gx, gy, slope, acc, stream, near, roads: null };
    progress && progress('既設路網（推定）を検出中…', 0.68);
    // 幅2〜4mの道を捉えるため、元解像度（0.5m程度）で判定する
    let fr = Math.max(1, Math.round(0.5 / dem.res));
    while (Math.max(dem.w, dem.h) / fr > MAX_DISPLAY_DIM) fr++;
    const dr = downsample(dem.data, dem.w, dem.h, fr), rres = dem.res * fr;
    const roads = detectRoads(dr.data, dr.w, dr.h, rres, (i, j) =>
      stream[Math.min(h - 1, Math.floor(j * rres / res)) * w + Math.min(w - 1, Math.floor(i * rres / res))]);
    return { w, h, res, x0: dem.x0, y0: dem.y0, factor: f, z, gx, gy, slope, acc, stream, near, roads };
  }

  /* ------------------------------------------------------------------ *
   * 表示用ラスタ（陰影起伏図・傾斜区分図・沢筋）
   * ------------------------------------------------------------------ */
  const MAX_DISPLAY_DIM = 4096;
  // 傾斜区分（指針の 25°/35° 区分を強調）
  const SLOPE_CLASSES = [
    { max: 15, rgb: [198, 230, 180], label: '15°未満' },
    { max: 25, rgb: [140, 200, 120], label: '15〜25°' },
    { max: 30, rgb: [250, 225, 110], label: '25〜30°' },
    { max: 35, rgb: [245, 160, 70], label: '30〜35°' },
    { max: 40, rgb: [225, 60, 50], label: '35〜40°（原則回避）' },
    { max: 91, rgb: [130, 20, 90], label: '40°以上' },
  ];

  function buildDisplay(dem) {
    const fd = Math.max(1, Math.ceil(Math.max(dem.w, dem.h) / MAX_DISPLAY_DIM));
    const ds = downsample(dem.data, dem.w, dem.h, fd);
    const w = ds.w, h = ds.h, res = dem.res * fd, z = ds.data;
    const shade = new Uint8ClampedArray(w * h * 4);
    const slopeImg = new Uint8ClampedArray(w * h * 4);
    // 光源: 北西 315°, 高度 45°
    const az = 315 * RAD, alt = 45 * RAD;
    const lx = Math.sin(az) * Math.cos(alt), ly = Math.cos(az) * Math.cos(alt), lz = Math.sin(alt);
    const lut = SLOPE_CLASSES;
    forEachGradient(z, w, h, res, (p, gx, gy) => {
      const nn = Math.sqrt(gx * gx + gy * gy + 1);
      const dot = (-gx * lx - gy * ly + lz) / nn;
      const v = 45 + 210 * Math.max(0, dot);
      const q = p * 4;
      shade[q] = v; shade[q + 1] = v; shade[q + 2] = v; shade[q + 3] = 255;
      const deg = Math.atan(Math.sqrt(gx * gx + gy * gy)) * DEG;
      let k = 0;
      while (deg >= lut[k].max) k++;
      const c = lut[k].rgb;
      slopeImg[q] = c[0]; slopeImg[q + 1] = c[1]; slopeImg[q + 2] = c[2]; slopeImg[q + 3] = 255;
    });
    return { w, h, res, x0: dem.x0, y0: dem.y0, shade, slope: slopeImg };
  }

  function buildStreamImage(A) {
    const img = new Uint8ClampedArray(A.w * A.h * 4);
    for (let p = 0; p < A.w * A.h; p++) {
      const s = A.stream[p];
      if (s < 0.12) continue;
      const q = p * 4;
      img[q] = 20; img[q + 1] = 110; img[q + 2] = 235; img[q + 3] = 70 + 185 * s;
    }
    return img;
  }

  function buildRoadImage(A) {
    const m = A.roads.mask, img = new Uint8ClampedArray(m.length * 4);
    for (let p = 0; p < m.length; p++) {
      if (!m[p]) continue;
      const q = p * 4;
      img[q] = 201; img[q + 1] = 154; img[q + 2] = 104; img[q + 3] = 230;   // 薄い茶色（CSS の --c-cand。読込の濃い茶色・計画路線の黒・青・紫と区別）
    }
    return img;
  }

  /* ------------------------------------------------------------------ *
   * 等値線（マーチングスクエア）：地図の等高線（contours）と、目安ライン・位置図の折れ線（isoPolylines）で共通
   * ------------------------------------------------------------------ */
  /**
   * 格子値 V（NaN は欠測）の等値線 V = k×step を、1マスごとの線分にして emit(k, ax, ay, bx, by) に渡す（格子座標：列・行。格子点が整数）。
   *  kmin〜kmax の段だけ。1マスの値の幅が jump を超える所（不連続）は引かない。
   *  鞍点（対角の2隅だけが高いマス）は、center が真ならマスの平均の高さで、偽なら決まった向きでつなぐ
   */
  function isoSegments(V, w, h, step, { kmin = -Infinity, kmax = Infinity, jump = Infinity, center = false }, emit) {
    for (let r = 0; r < h - 1; r++) {
      for (let c = 0; c < w - 1; c++) {
        const p = r * w + c;
        const v0 = V[p], v1 = V[p + 1], v2 = V[p + w + 1], v3 = V[p + w];
        if (v0 !== v0 || v1 !== v1 || v2 !== v2 || v3 !== v3) continue;
        const lo = Math.min(v0, v1, v2, v3), hi = Math.max(v0, v1, v2, v3);
        if (hi - lo > jump) continue;
        for (let k = Math.max(kmin, Math.ceil(lo / step)); k * step < hi && k <= kmax; k++) {
          const lev = k * step;
          const code = (v0 > lev ? 1 : 0) | (v1 > lev ? 2 : 0) | (v2 > lev ? 4 : 0) | (v3 > lev ? 8 : 0);
          if (code === 0 || code === 15) continue;
          // 辺の上の交点：0＝上（v0–v1）・1＝右（v1–v2）・2＝下（v3–v2）・3＝左（v0–v3）
          const e = (m) => {
            switch (m) {
              case 0: return [c + (lev - v0) / (v1 - v0), r];
              case 1: return [c + 1, r + (lev - v1) / (v2 - v1)];
              case 2: return [c + (lev - v3) / (v2 - v3), r + 1];
              default: return [c, r + (lev - v0) / (v3 - v0)];
            }
          };
          const seg = (a, b) => { const P = e(a), Q = e(b); emit(k, P[0], P[1], Q[0], Q[1]); };
          switch (code) {
            case 1: case 14: seg(3, 0); break;
            case 2: case 13: seg(0, 1); break;
            case 3: case 12: seg(3, 1); break;
            case 4: case 11: seg(1, 2); break;
            case 6: case 9: seg(0, 2); break;
            case 7: case 8: seg(3, 2); break;
            case 5: case 10:
              if (center && (code === 5) === ((v0 + v1 + v2 + v3) / 4 > lev)) { seg(3, 2); seg(0, 1); } else { seg(3, 0); seg(1, 2); }
              break;
          }
        }
      }
    }
  }
  /**
   * 地図の等高線：線分の座標の列 [x1, y1, x2, y2, …]（グリッド左上隅 (x0, y0) からの相対。Y は北向き正。格子点はセルの中心）。
   *  indexEvery 本ごとを計曲線（major）に
   */
  function contours(A, interval, indexEvery) {
    const { w, h, res, z } = A;
    const minor = [], major = [];
    isoSegments(z, w, h, interval, { center: true }, (k, ax, ay, bx, by) =>
      (k % indexEvery === 0 ? major : minor).push((ax + 0.5) * res, -(ay + 0.5) * res, (bx + 0.5) * res, -(by + 0.5) * res));
    return { minor: new Float32Array(minor), major: new Float32Array(major) };
  }

  /**
   * 平面位置図の線（横断図・土量の画面の位置図と印刷）：枠 box {x0, y0, x1, y1}（m）の中の等高線と沢筋を、世界座標の折れ線で返す。
   *  等高線は長辺 cells 個ほどの格子で取り直して引き、間隔は高低差が 30 本ほどに収まる切りのよい値（5本ごとに計曲線）。
   *  沢筋は沢筋スコア STREAM_FORD 以上（洗い越しを置く沢）の格子を、下流（集水面積が最も大きい隣）へつないだ線。
   * → { interval, contours: [{ z, major, pts: [[x, y], …] }], streams: [[[x, y], …]] }
   */
  function planLines(A, box, cells) {
    const step = Math.max(A.res, Math.max(box.x1 - box.x0, box.y1 - box.y0) / cells);
    const w = Math.ceil((box.x1 - box.x0) / step) + 1, h = Math.ceil((box.y1 - box.y0) / step) + 1;
    const V = new Float32Array(w * h);
    let zmin = Infinity, zmax = -Infinity;
    for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
      const v = sampleBilinear(A, A.z, box.x0 + c * step, box.y1 - r * step);
      V[r * w + c] = v;
      if (v === v) { zmin = Math.min(zmin, v); zmax = Math.max(zmax, v); }
    }
    const interval = [1, 2, 5, 10, 20, 50, 100].find((v) => (zmax - zmin) / v <= 30) || 100;
    const r1 = (v) => Math.round(v * 10) / 10;
    const contours = !(zmax > zmin) ? [] : isoPolylines(V, w, h, interval, Infinity, -Infinity, Infinity).map((q) => ({
      z: q.k * interval, major: q.k % 5 === 0,
      pts: simplifyDP(q.pts.map(([c, r]) => [box.x0 + c * step, box.y1 - r * step]), step * 0.4).map(([x, y]) => [r1(x), r1(y)]),
    }));
    // 沢筋：枠の中の格子ごとに下流の隣を決め、上流の端（流れ込む沢筋がない所）からたどる（合流点で止める）
    const i0 = Math.max(0, Math.floor((box.x0 - A.x0) / A.res)), i1 = Math.min(A.w - 1, Math.ceil((box.x1 - A.x0) / A.res));
    const j0 = Math.max(0, Math.floor((A.y0 - box.y1) / A.res)), j1 = Math.min(A.h - 1, Math.ceil((A.y0 - box.y0) / A.res));
    const inS = (i, j) => i >= i0 && i <= i1 && j >= j0 && j <= j1 && A.stream[j * A.w + i] >= STREAM_FORD;
    const down = new Map(), ups = new Map();
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      if (!inS(i, j)) continue;
      const p = j * A.w + i;
      let best = -1, ba = A.acc[p];
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        if ((di || dj) && inS(i + di, j + dj)) { const q = (j + dj) * A.w + i + di; if (A.acc[q] > ba) { ba = A.acc[q]; best = q; } }
      }
      down.set(p, best);
      if (best >= 0) ups.set(best, (ups.get(best) || 0) + 1);
    }
    const xy = (p) => [A.x0 + ((p % A.w) + 0.5) * A.res, A.y0 - (Math.floor(p / A.w) + 0.5) * A.res];
    const seen = new Set(), streams = [];
    for (const [p] of down) {
      if (ups.get(p)) continue;   // 上流の端からだけたどり始める
      const pts = [];
      let q = p;
      for (;;) {
        pts.push(xy(q));
        if (seen.has(q)) break;   // ほかの沢筋に合流した
        seen.add(q);
        q = down.get(q);
        if (q == null || q < 0) break;
      }
      if (polyLength(pts) >= 15) streams.push(simplifyDP(pts, A.res * 0.7).map(([x, y]) => [r1(x), r1(y)]));   // 15m 未満の切れ端は描かない
    }
    return { interval, contours, streams };
  }

  /* ------------------------------------------------------------------ *
   * 経路探索（指針準拠コスト付き・進行方向付き格子A*）
   * ------------------------------------------------------------------ */
  const DEFAULT_PARAMS = {
    width: 3.0,          // 幅員 m（3.0 / 2.5）
    gradeStd: 10,        // 縦断勾配の標準上限（度）指針 第2-2(2)
    gradeMax: 14,        // 特例上限（度）短区間に限り
    minRadius: 6,        // 最小回転半径 m
    steep35: 'avoid',    // 'avoid' 強いペナルティで迂回 / 'block' 通行不可
    water: 'normal',     // 沢筋回避 'weak' | 'normal' | 'strong'
    cutMax: 1.5,         // 切土高の目安 m 指針 第2-4(1)
    cutSlope: 0.6,       // 切土のり勾配（6分）
    sbMode: 'auto',      // 路線探索の方針: auto=標準（基準外のヘアピンはスイッチバックへ） / off=緩斜面・カーブ優先 / only=急斜面・切り返し優先（POLICY 参照）
    sbSlope: 30,         // この地盤傾斜（度）以上の折り返しはカーブをやめスイッチバックへ
    sbCut: 1.5,          // ヘアピンの切盛高がこれ（m）を超える折り返しはスイッチバックへ
    sbLanding: 12,       // 踊り場（突っ込み）の長さ m
    crossNet: 'block',   // 既設路網（読込）との交差: 'block' 横切らない（接続のみ） / 'allow' 横切ってよい（計画路線どうしは常に交差禁止）
  };
  const WATER_W = { weak: [1.5, 0.3], normal: [4, 0.8], strong: [10, 2] };
  const ND = 16;                // 進行方向の数（22.5°刻み）
  const MAX_WINDOW_CELLS = 1.2e6;       // 路線の探索の窓の格子の上限（進行方向の数だけ記憶が要るため小さい。超えると格子を粗くする）
  const MAX_GUIDE_CELLS = MAX_FOCUS_CELLS;  // 目安ライン・道から遠い場所の窓の上限（解析の格子のまま計算する。Ver.1.47。それまでは約30ha を超えると 2m 以上だった）
  const MAX_EXPANSIONS = 6e6;
  const TIME_LIMIT_MS = 60000;
  const HEUR_W = 1.25;          // 重み付きA*（高速化のため。最適値から最大25%の差）
  const TURN_COST = [0, 0.8, 3.5, 9, 18, 30, 45, 60, 80]; // 1区間での方向変化(22.5°単位)ごとの付加コスト
  // ヘアピン（180°転回）は「進入直線 → 半円 → 退出直線」を一体で扱う。路面高は始点と終点の地盤高を
  // 直線で結ぶものとし（全体で縦断勾配の上限を守る）、途中の地盤との差＝切盛高が HAIRPIN_DEV_MAX 以内なら可。
  // 指針 第2-4(1)「ヘアピンカーブの入口など局所的に1.5mを超えざるを得ない場合」を考慮して 2.0m とする。
  const HAIRPIN_LEG = 8;        // 進入・退出の直線長 m
  const HAIRPIN_DEV_MAX = 2.0;  // 許容する切盛高 m
  const HAIRPIN_COST = 25;      // ヘアピン1箇所の基本付加コスト（m 相当。潰れ地・土工の増加）
  const HAIRPIN_MAX_SLOPE = 35; // これ以上の地盤傾斜にはヘアピンを置かない
  // スイッチバック（切り返し）: 分岐点 J まで来た車両が、進行方向の先に設けた水平な「踊り場（突っ込み）」へ前進し、
  // 後進で鋭角（22.5°/45°）に折り返す次の区間へ入る Y 字形。ヘアピンの大きな円弧が要らず、急傾斜地で土工量が少ない。
  // 踊り場は J の高さで水平に造るものとし、地盤との差（切盛）が SB_DEV_MAX 以内であること。
  const SB_LEG = 10;            // 折り返し後の直線区間 m（この区間の勾配も上限以内）
  const SB_ANGLES = [1, 2];     // 折り返しの開き角（進入区間との角度）: 1=22.5°（急傾斜地のZ字）, 2=45°
  const SB_DEV_MAX = 2.0;       // 踊り場の切盛高の上限 m
  const SB_MAX_SLOPE = 40;      // これ以上の地盤傾斜には踊り場を置かない
  const SB_COST = 80;           // スイッチバック1箇所の基本付加コスト（m 相当。切り返し操作の手間）。良いカーブよりやや不利
  const BAD_HAIRPIN_COST = 80;  // 基準を外れたカーブ（スイッチバックへ切り替えるべきもの）を次善で使うときの付加コスト
  /**
   * 路線探索の方針（sbMode）ごとの重み。折り返しの種類だけでなく、どの地形を好むか（＝線形そのもの）を変える。
   *  auto（標準）     : 基準どおり。基準外のヘアピンだけスイッチバックへ
   *  off （緩斜面・カーブ優先）: スイッチバックなし。急傾斜地を強く嫌い、大回りしてでも緩い所でカーブを切る
   *  only（急斜面・切り返し優先）: 折り返しは切り返しを優先（踊り場が置けない所だけヘアピン）。切土を重く見て、土工量の少ない線形にする
   *   slopeW: 地盤傾斜コストの倍率 / cutW: 切土高超過コストの倍率 / sbCost: スイッチバック1箇所の付加 / hairSite: ヘアピン地盤係数の強さ
   */
  const POLICY = {
    auto: { slopeW: 1.0, cutW: 1.0, sbCost: SB_COST, hairSite: 3 },
    off: { slopeW: 2.0, cutW: 1.0, sbCost: SB_COST, hairSite: 6 },
    only: { slopeW: 1.0, cutW: 1.6, sbCost: 40, hairSite: 3 },
  };

  function mergeParams(p) {
    const P = Object.assign({}, DEFAULT_PARAMS, p || {});
    if (!['auto', 'off', 'only'].includes(P.sbMode)) P.sbMode = 'auto';
    return P;
  }

  /** 地盤傾斜（度）によるメートル当たり付加コスト */
  function slopeCost(b, P) {
    if (b < 25) return 0;
    if (b < 30) return 0.4 * (b - 25) / 5;
    if (b < 35) return 0.4 + 1.1 * (b - 30) / 5;
    return P.steep35 === 'block' ? Infinity : 5 + 0.6 * (b - 35);
  }

  /** 縦断勾配（tan）によるメートル当たり付加コスト */
  function gradeCost(t, P) {
    const deg = Math.atan(t) * DEG;
    if (deg > P.gradeMax) return Infinity;
    if (deg <= P.gradeStd) {
      const r = deg / P.gradeStd;
      return 0.08 * r * r + (deg < 1 ? 0.04 : 0); // 長い平坦は滞水しやすいので僅かに不利
    }
    return 1.5 + 4 * (deg - P.gradeStd) / Math.max(0.1, P.gradeMax - P.gradeStd);
  }

  /** 片切片盛を想定した切土高の推定 (m)。cross=横断方向の地盤勾配(tan) */
  function cutHeight(cross, P) {
    const den = 1 - P.cutSlope * cross;
    if (den < 0.1) return 99;
    return (P.width / 2) * cross / den;
  }

  /** 窓 W 上で、線分 a-b から距離 d 以内のセルに fn(q, 距離) を適用 */
  function forCellsNearSeg(W, a, b, d, fn) {
    const { w, h, res, ox, oy } = W;
    const c0 = Math.floor((Math.min(a[0], b[0]) - d - ox) / res), c1 = Math.ceil((Math.max(a[0], b[0]) + d - ox) / res);
    const r0 = Math.floor((oy - Math.max(a[1], b[1]) - d) / res), r1 = Math.ceil((oy - Math.min(a[1], b[1]) + d) / res);
    const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1e-9;
    for (let r = Math.max(0, r0); r <= Math.min(h - 1, r1); r++) {
      const y = oy - r * res;
      for (let c = Math.max(0, c0); c <= Math.min(w - 1, c1); c++) {
        const x = ox + c * res;
        const t = clamp(((x - a[0]) * dx + (y - a[1]) * dy) / L2, 0, 1);
        const e = Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy);
        if (e <= d) fn(r * w + c, e);
      }
    }
  }

  /** 多角形のエリア（[{rings}]）を窓 W 上のマスク（1=内側）にする */
  function rasterizeAreas(W, areas) {
    const { w, h, res, ox, oy } = W;
    const mask = new Uint8Array(w * h);
    for (const { rings } of areas || []) {
      const [, ymin, , ymax] = boxOf(rings);
      const r0 = Math.max(0, Math.floor((oy - ymax) / res)), r1 = Math.min(h - 1, Math.ceil((oy - ymin) / res));
      for (let r = r0; r <= r1; r++) {
        const y = oy - r * res, xs = [];
        for (const ring of rings) {
          for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const [ax, ay] = ring[j], [bx, by] = ring[i];
            if ((ay > y) !== (by > y)) xs.push(ax + (y - ay) * (bx - ax) / (by - ay));
          }
        }
        xs.sort((a, b) => a - b);
        for (let k = 0; k + 1 < xs.length; k += 2) {
          const ca = Math.max(0, Math.ceil((xs[k] - ox) / res)), cb = Math.min(w - 1, Math.floor((xs[k + 1] - ox) / res));
          if (cb >= ca) mask.fill(1, r * w + ca, r * w + cb + 1);
        }
      }
      // 細い部分の取りこぼし防止に輪郭線上も含める
      for (const ring of rings) for (let i = 0; i < ring.length; i++) forCellsNearSeg(W, ring[i], ring[(i + 1) % ring.length], res * 0.75, (q) => { mask[q] = 1; });
    }
    return mask;
  }

  /** 折れ線・輪の一覧の外枠 [x0, y0, x1, y1] */
  function boxOf(lines) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const l of lines) for (const [x, y] of l) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    return [x0, y0, x1, y1];
  }

  /* ---------- 事業エリア（作業道を検討する範囲の上限。Ver.1.47） ----------
   * 路線は、事業エリアの境界から内側へ buffer m 離れた範囲だけを通る（路線の中心線で測る）。外れてよいのは
   * 起点・終点のまわりだけ：境界沿いの林道などへ接続できるよう、境界から SITE_TOL m 外まで点を置け、そこから内側へ入る口を開ける。
   */
  const SITE_TOL = 5;   // 境界のすぐ外の道へ接続できる距離 m（林道の端が区域の境界になっていることが多いため）
  const SITE_CELLS = 4e6;
  /** 印のあるセル（seed）までの正確な水平距離 m（Felzenszwalb の方法：横・縦の順に、放物線の下側の包絡線を求める） */
  function exactDistance(seed, w, h, res) {
    const INF = 1e12, n = Math.max(w, h), d = new Float32Array(w * h);
    const f = new Float64Array(n), v = new Int32Array(n), t = new Float64Array(n + 1);
    const pass = (len, o, st) => {
      for (let q = 0; q < len; q++) f[q] = d[o + q * st];
      let k = 0;
      v[0] = 0; t[0] = -Infinity; t[1] = Infinity;
      for (let q = 1; q < len; q++) {
        let s;
        for (;;) { const p = v[k]; s = (f[q] + q * q - f[p] - p * p) / (2 * (q - p)); if (s > t[k]) break; k--; }
        k++; v[k] = q; t[k] = s; t[k + 1] = Infinity;
      }
      k = 0;
      for (let q = 0; q < len; q++) { while (t[k + 1] < q) k++; const e = q - v[k]; d[o + q * st] = e * e + f[v[k]]; }
    };
    for (let q = 0; q < w * h; q++) d[q] = seed[q] ? 0 : INF;
    for (let r = 0; r < h; r++) pass(w, r * w, 1);
    for (let c = 0; c < w; c++) pass(h, c, w);
    for (let q = 0; q < w * h; q++) d[q] = Math.sqrt(d[q]) * res;
    return d;
  }
  /**
   * 事業エリアの形を作る。areas：多角形の一覧 [{rings}]（null＝DEMデータの範囲）、rect：DEM の範囲 [x0, y0, x1, y1]。
   * 複数の区画は1つにまとめ、外周からの距離だけを測る（隣り合う区画の境目では離さない）。
   * → { rect, box 外枠, field: null | {w, h, res, ox, oy, depth: 境界から内側への距離（外は負）} }
   */
  function buildSite(areas, rect) {
    if (!areas) return { rect, box: rect, field: null };
    const b = boxOf(areas.flatMap((a) => a.rings));
    const box = [Math.max(b[0], rect[0]), Math.max(b[1], rect[1]), Math.min(b[2], rect[2]), Math.min(b[3], rect[3])];
    if (!(box[2] > box[0] && box[3] > box[1])) return { rect, box, field: null, none: true };   // DEM と重ならない
    const res = Math.max(1, Math.sqrt((box[2] - box[0]) * (box[3] - box[1]) / SITE_CELLS)), pad = Math.ceil((SITE_TOL + 3) / res) + 2;
    const w = Math.ceil((box[2] - box[0]) / res) + 2 * pad, h = Math.ceil((box[3] - box[1]) / res) + 2 * pad;
    const F = { w, h, res, ox: box[0] - pad * res, oy: box[3] + pad * res };
    const inS = rasterizeAreas(F, areas), out = inS.map((v) => 1 - v), depth = exactDistance(out, w, h, res), dOut = exactDistance(inS, w, h, res);
    // マスクは輪郭線から 0.75 格子 外まで含むので、外のセルの中心は境界の 0.75〜1.75 格子 外にある（その真ん中を引く）
    for (let q = 0; q < w * h; q++) depth[q] = inS[q] ? depth[q] - 1.25 * res : -dOut[q];
    return { rect, box, field: Object.assign(F, { depth }) };
  }
  /** 点 (x, y) の、事業エリアの境界から内側への距離 m（外は負）。DEM の端も境界とみなす */
  function siteDepth(S, x, y) {
    if (S.none) return -Infinity;
    const [x0, y0, x1, y1] = S.rect, e = Math.min(x - x0, x1 - x, y - y0, y1 - y), F = S.field;
    if (!F) return e;
    const c = Math.round((x - F.ox) / F.res), r = Math.round((F.oy - y) / F.res);
    return c < 0 || r < 0 || c >= F.w || r >= F.h ? -Infinity : Math.min(e, F.depth[r * F.w + c]);
  }
  /** 境界から離す範囲（境界〜buffer m）の中でも通れる所か：起点・終点 keep のまわりの、内側へ入る口（d：siteDepth、res：格子） */
  const siteOpen = (S, keep, x, y, d, res) => keep.some(([kx, ky]) => {
    const e = Math.hypot(x - kx, y - ky);
    return e < SITE_TOL + Math.max(2, res) || (d > -0.5 * res && e < S.buffer + SITE_TOL + 6);
  });
  /** 窓 W で、事業エリアの外と、境界から buffer m 以内を通行禁止にする */
  function applySite(W, S, keep) {
    const { w, h, res, base } = W;
    for (let q = 0; q < w * h; q++) {
      if (base[q] === Infinity) continue;
      const [x, y] = W.cellXY(q), d = siteDepth(S, x, y);
      if (d < S.buffer && !siteOpen(S, keep, x, y, d, res)) base[q] = Infinity;
    }
  }
  /** 境界から buffer m 離した線（地図に点線で示す。通れる範囲の縁）→ { lines: 折れ線の一覧, empty: 通れる所がない } */
  function siteLine(S) {
    const B = S.buffer, F = S.field, [x0, y0, x1, y1] = S.rect;
    if (S.none) return { lines: [], empty: true };
    if (!F) {
      const ok = x1 - x0 > 2 * B && y1 - y0 > 2 * B;
      return { lines: ok && B > 0 ? [[[x0 + B, y0 + B], [x1 - B, y0 + B], [x1 - B, y1 - B], [x0 + B, y1 - B], [x0 + B, y0 + B]]] : [], empty: !ok };
    }
    const V = new Float32Array(F.w * F.h);
    let empty = true;
    for (let r = 0; r < F.h; r++) for (let c = 0; c < F.w; c++) {
      const d = siteDepth(S, F.ox + c * F.res, F.oy - r * F.res);
      if (d >= B) empty = false;
      V[r * F.w + c] = Math.max(d, -1) / (B || 1);
    }
    if (empty || !(B > 0)) return { lines: [], empty };
    return {
      empty, lines: isoPolylines(V, F.w, F.h, 1, Infinity, 1, 1).filter((q) => q.pts.length > 3).map((q) => {
        const p = q.pts.map(([c, r]) => [F.ox + c * F.res, F.oy - r * F.res]), m = p.length >> 1;
        return simplifyDP(p.slice(0, m + 1), F.res * 0.5).concat(simplifyDP(p.slice(m), F.res * 0.5).slice(1));   // 輪は半分ずつ間引く（始点と終点が同じだと向きが決まらないため）
      }),
    };
  }
  /** 線 lines（[{pts, keep: 起点・終点}]）が、通れる範囲（事業エリアの境界から buffer m 内側）から外れるか。計算の格子の誤差の分は大目に見る */
  function offSite(S, lines) {
    const tol = 1 + (S.field ? S.field.res : 0);
    return lines.map(({ pts, keep }) => densifyPts(pts, 2).some(([x, y]) => {
      const d = siteDepth(S, x, y);
      return d < S.buffer - tol && !siteOpen(S, keep, x, y, d + tol, tol);
    }));
  }

  /** 路線どうしの交差禁止：ほかの道の中心線からこの距離以内は通れない（格子が粗いときは広げ、すり抜けを防ぐ） */
  const crossBlockDist = (res) => Math.max(3, 1.6 * res);
  /** 点 p から折れ線 pts までの距離 */
  function distToLine(pts, p) {
    let best = Infinity;
    for (let i = 0; i + 1 < pts.length; i++) {
      const [ax, ay] = pts[i], [bx, by] = pts[i + 1], dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1e-9;
      const t = clamp(((p[0] - ax) * dx + (p[1] - ay) * dy) / L2, 0, 1);
      best = Math.min(best, Math.hypot(p[0] - ax - t * dx, p[1] - ay - t * dy));
    }
    if (pts.length === 1) best = Math.hypot(p[0] - pts[0][0], p[1] - pts[0][1]);
    return best;
  }
  /**
   * 線群 lines の近く（d 以内）を通行禁止にする。
   * 例外は「その線の上（d 以内）にある自分の点（keep：起点・経由点・終点）」のまわり、半径 d+6m だけ
   * （＝接続・分岐する相手の道から出入りするための最小限の口）。接続していない道は、点の近くでも横切れない。
   */
  function blockNearLines(W, lines, keep, d) {
    const { base } = W, rho = d + 6;
    for (const line of lines) {
      const att = keep.filter((k) => distToLine(line, k) <= d + W.res);
      const kept = att.length ? (q) => { const [x, y] = W.cellXY(q); return att.some(([kx, ky]) => Math.hypot(x - kx, y - ky) < rho); } : () => false;
      for (let i = 0; i + 1 < line.length; i++) forCellsNearSeg(W, line[i], line[i + 1], d, (q) => { if (base[q] !== Infinity && !kept(q)) base[q] = Infinity; });
    }
  }
  /**
   * 目安ラインに沿わせる（支線（自動）の経由点→終点の区間）：ライン pts から離れるほど通りにくくする。
   * 3m 以内は付加なし、width で最大（1m あたり +CORRIDOR_W）。勾配などでやむを得ないときは離れてよい。
   */
  const CORRIDOR_W = 1.0;
  function addCorridor(W, pts, width) {
    const { w, h, base } = W, N = w * h, wd = Math.max(6, width);
    const pen = new Float32Array(N).fill(CORRIDOR_W);
    for (let i = 0; i + 1 < pts.length; i++) {
      forCellsNearSeg(W, pts[i], pts[i + 1], wd, (q, e) => { const v = CORRIDOR_W * clamp((e - 3) / (wd - 3), 0, 1); if (v < pen[q]) pen[q] = v; });
    }
    for (let q = 0; q < N; q++) if (base[q] !== Infinity) base[q] += pen[q];
  }

  /**
   * 窓グリッドに通行禁止エリアと、ほかの路線との関係を反映する。
   * areas: 回避エリア [{rings:[[[x,y],...],...]}]
   * avoid: {lines:[[[x,y],...],...], keep:[[x,y],...]}
   *   ほかの道（lines）は横切れない（交差・重なりの禁止。分岐・合流は T字・Y字で）。さらに 8m 以内は通りにくくして並走を避ける。
   *   自分の起点・経由点・終点（keep）のまわりは除く（そこで道に接続・分岐するため）。
   */
  function applyConstraints(W, areas, avoid) {
    const { w, h, base } = W;
    W.areaMask = rasterizeAreas(W, areas);
    for (let q = 0; q < w * h; q++) if (W.areaMask[q]) base[q] = Infinity;
    const lines = (avoid && avoid.lines) || [], keep = (avoid && avoid.keep) || [];
    if (!lines.length) return;
    const near = new Float32Array(w * h);
    const D = 8;
    for (const line of lines) {
      for (let i = 0; i + 1 < line.length; i++) {
        forCellsNearSeg(W, line[i], line[i + 1], D, (q, e) => { const v = 1 - e / D; if (v > near[q]) near[q] = v; });
      }
    }
    for (let q = 0; q < w * h; q++) {
      if (!near[q] || base[q] === Infinity) continue;
      const [x, y] = W.cellXY(q);
      const dk = keep.reduce((m, [kx, ky]) => Math.min(m, Math.hypot(x - kx, y - ky)), Infinity);
      base[q] += 1.5 * near[q] * clamp((dk - 10) / 10, 0, 1);   // 接続点の付近は自由
    }
    blockNearLines(W, lines, keep, crossBlockDist(W.res));
  }

  /**
   * 対象エリアの窓（目安ライン・道から遠い場所で共通）：エリアを含む窓 W と、その中の対象エリアのセル inT（DEM のないセルと、
   * 事業エリア site の外は除く）・その数 nT
   */
  function targetWindow(A, targets, P, site) {
    let b = boxOf(targets.flatMap((a) => a.rings));
    if (site) b = [Math.max(b[0], site.box[0]), Math.max(b[1], site.box[1]), Math.min(b[2], site.box[2]), Math.min(b[3], site.box[3])];
    if (!(b[2] > b[0] && b[3] > b[1])) return { W: null, inT: null, nT: 0 };   // 重なりがない
    const W = buildWindow(A, [[b[0], b[1]], [b[2], b[3]]], P, { cap: MAX_GUIDE_CELLS }), N = W.w * W.h, inT = rasterizeAreas(W, targets);
    let nT = 0;
    for (let q = 0; q < N; q++) {
      if (inT[q] && (W.z[q] !== W.z[q] || (site && siteDepth(site, ...W.cellXY(q)) < 0))) inT[q] = 0;
      nT += inT[q];
    }
    return { W, inT, nT };
  }
  /**
   * 点 pts を含む探索・計算の窓。まわりに max(150m, 広がりの6割) の余白を付ける。
   * opt.clip：窓をこの外枠までにする（事業エリアの外は通らないので、その分だけ格子を細かく保てる）
   * opt.cap ：格子の上限（省略時 MAX_WINDOW_CELLS）。余白を付けて MAX_WINDOW_CELLS を超えるなら余白を 150m に詰め、
   *           それでも上限を超えるときだけ格子を粗くする
   */
  function buildWindow(A, pts, P, opt = {}) {
    let [xmin, ymin, xmax, ymax] = boxOf([pts]);
    const span = Math.max(xmax - xmin, ymax - ymin), cap = opt.cap || MAX_WINDOW_CELLS, C = opt.clip;
    const toI = (x) => Math.floor((x - A.x0) / A.res), toJ = (y) => Math.floor((A.y0 - y) / A.res);
    let i0, i1, j0, j1;
    for (const m of opt.cap ? [Math.max(150, 0.6 * span), 150] : [Math.max(150, 0.6 * span)]) {
      const lim = (v, a, b) => (C ? clamp(v, a, b) : v);
      i0 = clamp(toI(lim(xmin - m, C && C[0], C && C[2])), 0, A.w - 1); i1 = clamp(toI(lim(xmax + m, C && C[0], C && C[2])), 0, A.w - 1);
      j0 = clamp(toJ(lim(ymax + m, C && C[1], C && C[3])), 0, A.h - 1); j1 = clamp(toJ(lim(ymin - m, C && C[1], C && C[3])), 0, A.h - 1);
      if ((i1 - i0 + 1) * (j1 - j0 + 1) <= MAX_WINDOW_CELLS) break;
    }
    let k = 1;
    while (((i1 - i0) / k + 1) * ((j1 - j0) / k + 1) > cap) k++;
    const w = Math.floor((i1 - i0) / k) + 1, h = Math.floor((j1 - j0) / k) + 1, N = w * h;
    const z = new Float32Array(N), gx = new Float32Array(N), gy = new Float32Array(N);
    const slope = new Float32Array(N), base = new Float32Array(N), acc = new Float32Array(N);
    const [wv, wn] = WATER_W[P.water] || WATER_W.normal;
    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) {
        const q = r * w + c, p = (j0 + r * k) * A.w + (i0 + c * k);
        const zz = A.z[p];
        z[q] = zz; gx[q] = A.gx[p]; gy[q] = A.gy[p]; slope[q] = A.slope[p]; acc[q] = A.acc[p];
        base[q] = zz !== zz ? Infinity : POLICY[P.sbMode].slopeW * slopeCost(A.slope[p], P) + wv * A.stream[p] + wn * A.near[p];
      }
    }
    const res = A.res * k;
    // 窓セル中心の world 座標原点
    const ox = A.x0 + (i0 + 0.5) * A.res, oy = A.y0 - (j0 + 0.5) * A.res;
    return {
      w, h, res, k, z, gx, gy, slope, base, acc, ox, oy,
      toCell(x, y) {
        const c = Math.round((x - ox) / res), r = Math.round((oy - y) / res);
        if (c < 0 || r < 0 || c >= w || r >= h) return -1;
        return r * w + c;
      },
      cellXY(q) { return [ox + (q % w) * res, oy - ((q / w) | 0) * res]; },
    };
  }

  /**
   * 移動プリミティブ
   *  - 通常: 進行方向 16 方位へ約5m 直進（方向変化は最小回転半径から上限を決める）
   *  - ヘアピン一式: 進入直線 + 半径 Rh の半円 + 退出直線 で 180°転回（左/右）
   * いずれも通過するセル（サンプル点）を事前計算しておく。
   */
  function buildPrimitives(res, P) {
    const R = Math.max(2, Math.round(5 / res));
    const unit = (k) => { const th = k * 2 * Math.PI / ND; return [Math.cos(th), Math.sin(th)]; };   // 方向 k の単位ベクトル
    const prims = [];
    for (let k = 0; k < ND; k++) {
      const [ux, uy] = unit(k);
      const dc = Math.round(R * ux), dr = -Math.round(R * uy);
      const len = Math.hypot(dc, dr) * res;
      const n = Math.max(Math.abs(dc), Math.abs(dr));
      const sc = new Int32Array(n), sr = new Int32Array(n);
      for (let s = 1; s <= n; s++) { sc[s - 1] = Math.round(dc * s / n); sr[s - 1] = Math.round(dr * s / n); }
      prims.push({ dc, dr, len, ux: dc * res / len, uy: -dr * res / len, sc, sr, n });
    }
    // ヘアピン一式（side: 0=左回り, 1=右回り）。pts は始点からの world 相対座標（描画用）
    const Rh = Math.max(P.minRadius, 2 * res);
    const LG = HAIRPIN_LEG, NA = 12, NL = Math.max(2, Math.round(LG / 2));
    const hair = [];
    for (let k = 0; k < ND; k++) {
      const [ux, uy] = unit(k);
      for (let side = 0; side < 2; side++) {
        const sg = side === 0 ? 1 : -1;
        const nx = -uy * sg, ny = ux * sg;
        const pts = [], dist = [], onArc = [];
        const add = (x, y, d, a) => { pts.push([x, y]); dist.push(d); onArc.push(a); };
        for (let s = 1; s <= NL; s++) { const d = LG * s / NL; add(ux * d, uy * d, d, 0); }
        for (let s = 1; s <= NA; s++) {
          const f = Math.PI * s / NA;
          add(ux * LG + Rh * (nx * (1 - Math.cos(f)) + ux * Math.sin(f)), uy * LG + Rh * (ny * (1 - Math.cos(f)) + uy * Math.sin(f)), LG + Rh * f, 1);
        }
        const ex = ux * LG + 2 * Rh * nx, ey = uy * LG + 2 * Rh * ny;
        for (let s = 1; s <= NL; s++) { const d = LG * s / NL; add(ex - ux * d, ey - uy * d, LG + Math.PI * Rh + d, 0); }
        const n = pts.length;
        const sc = new Int32Array(n), sr = new Int32Array(n);
        pts.forEach(([x, y], m) => { sc[m] = Math.round(x / res); sr[m] = -Math.round(y / res); });
        hair.push({ dc: sc[n - 1], dr: sr[n - 1], sc, sr, sd: new Float32Array(dist), onArc: new Uint8Array(onArc), n, pts, len: 2 * LG + Math.PI * Rh });
      }
    }
    // スイッチバック一式（side: 0=左へ折り返す, 1=右へ。開き角 a）。索引 k*4 + side*2 + ai（ai は SB_ANGLES の添字）
    const sb = [];
    const Ls = Math.max(4, P.sbLanding);
    const cellsAlong = (ux, uy, L) => {
      const n = Math.max(2, Math.round(L / res)), sc = new Int32Array(n), sr = new Int32Array(n), sd = new Float32Array(n);
      for (let s = 1; s <= n; s++) { const d = L * s / n; sc[s - 1] = Math.round(ux * d / res); sr[s - 1] = -Math.round(uy * d / res); sd[s - 1] = d; }
      return { sc, sr, sd, n };
    };
    const land = [];   // 踊り場（方向ごと）
    for (let k = 0; k < ND; k++) {
      const [ux, uy] = unit(k);
      land.push(Object.assign(cellsAlong(ux, uy, Ls), { ux, uy, Ls }));
    }
    for (let k = 0; k < ND; k++) {
      for (let side = 0; side < 2; side++) {
        const sg = side === 0 ? 1 : -1;
        for (const a of SB_ANGLES) {
          const kOut = (k + ND / 2 - sg * a + ND) % ND;
          const [vx, vy] = unit(kOut);
          const leg = cellsAlong(vx, vy, SB_LEG);
          sb.push({ k, side, a, kOut, leg, dc: leg.sc[leg.n - 1], dr: leg.sr[leg.n - 1], vx, vy });
        }
      }
    }
    return { R, prims, hair, sb, land, Rh };
  }

  /**
   * 分岐点 (c,r)（標高 zq・進入方向 k）に置ける踊り場を探す。進入方向とその左右 22.5° の3方向から、
   * 水平に造るための切盛（地盤との差）が最も小さいものを選ぶ。置けなければ null。
   */
  function findLanding(W, PR, c, r, k, zq) {
    const { w, h, z, base, slope } = W;
    let best = null;
    for (const dk of [0, -1, 1]) {
      const kk = (k + dk + ND) % ND, L = PR.land[kk];
      let sum = 0, dev = 0, ok = true;
      for (let m = 0; m < L.n; m++) {
        const cc = c + L.sc[m], rr = r + L.sr[m];
        if (cc < 0 || rr < 0 || cc >= w || rr >= h) { ok = false; break; }
        const qq = rr * w + cc, b = base[qq], zz = z[qq];
        if (b === Infinity || zz !== zz || slope[qq] >= SB_MAX_SLOPE) { ok = false; break; }
        const dv = Math.abs(zz - zq);
        if (dv > SB_DEV_MAX) { ok = false; break; }
        sum += b; dev += dv;
      }
      if (ok && (!best || dev < best.dev)) best = { L, sum: sum / L.n, dev: dev / L.n };
    }
    return best;
  }

  // prev[] の符号化: 下位4bit=直前の進行方向, 上位=移動種別(0通常 1左ヘアピン 2右ヘアピン 3〜6スイッチバック), 255=始点
  const PREV_START = 255;

  function routeSegment(W, PR, startQ, goalQ, startK, P, deadline) {
    const { w, h, res, z, gx, gy, slope, base } = W;
    const { R, prims, hair, sb } = PR;
    const NS = w * h * ND;
    const g = new Float32Array(NS).fill(Infinity);
    const prev = new Uint8Array(NS);
    const closed = new Uint8Array(NS);
    const heap = new Heap(1 << 18);
    const tanMax = Math.tan(P.gradeMax * RAD);
    const pol = POLICY[P.sbMode];
    /** 切土高の超過の付加（横断勾配 cross の斜面で想定切土高が上限を超える分。前進とスイッチバックの退出区間で共通） */
    const cutPenalty = (cross) => { const hc = cutHeight(cross, P); return hc > P.cutMax ? pol.cutW * Math.min(40, 2.5 * (hc - P.cutMax) / 0.5) : 0; };
    // 「急斜面・切り返し優先」では、通常の前進を緩いカーブ（1区間 22.5° まで）に限り、急な折り返しは切り返しで行う（踊り場が置けない所だけヘアピン）
    const maxDk = P.sbMode === 'only' ? 1 : Math.max(1, Math.floor((R * res / P.minRadius) / (2 * Math.PI / ND) + 1e-6));
    const gc = goalQ % w, gr = (goalQ / w) | 0, gz = z[goalQ];
    const heur = (c, r, zz) => Math.max(Math.hypot(c - gc, r - gr) * res, Math.abs(zz - gz) / tanMax);
    const sc0 = startQ % w, sr0 = (startQ / w) | 0;
    const ks = startK == null ? Array.from({ length: ND }, (_, i) => i) : [startK];
    for (const k of ks) { const s = startQ * ND + k; g[s] = 0; prev[s] = PREV_START; heap.push(HEUR_W * heur(sc0, sr0, z[startQ]), s); }

    // 2点間の直線移動コスト（最終接続用）。不可なら Infinity
    const lineCost = (c0, r0, c1, r1) => {
      const dc = c1 - c0, dr = r1 - r0, L = Math.hypot(dc, dr) * res;
      if (L === 0) return 0;
      const n = Math.max(Math.abs(dc), Math.abs(dr));
      let sum = 0;
      for (let s = 1; s <= n; s++) { const b = base[(r0 + Math.round(dr * s / n)) * w + c0 + Math.round(dc * s / n)]; if (b === Infinity) return Infinity; sum += b; }
      const t = Math.abs(z[r1 * w + c1] - z[r0 * w + c0]) / L;
      return L * (1 + sum / n + gradeCost(t, P));
    };
    // サンプル点の通過コスト合計（通行不可なら -1）
    const passSum = (c, r, pr) => {
      let sum = 0;
      for (let m = 0; m < pr.n; m++) {
        const c2 = c + pr.sc[m], r2 = r + pr.sr[m];
        if (c2 < 0 || r2 < 0 || c2 >= w || r2 >= h) return -1;
        const b = base[r2 * w + c2];
        if (b === Infinity) return -1;
        sum += b;
      }
      return sum;
    };
    const relax = (s2, ng, k, type, c2, r2, z2) => {
      if (ng < g[s2]) {
        g[s2] = ng; prev[s2] = k | (type << 4);
        heap.push(ng + HEUR_W * heur(c2, r2, z2), s2);
      }
    };
    // 状態 s までの経路を復元 → [{q, hair:null|{k,side}}]
    const trace = (s) => {
      const out = [];
      for (;;) {
        const q = (s / ND) | 0, k = s - q * ND;
        const pv = prev[s];
        if (pv === PREV_START) { out.push({ q, hair: null }); break; }
        const pk = pv & 15, type = pv >> 4;
        if (type === 0) {
          out.push({ q, hair: null });
          const pr = prims[k];
          s = (q - pr.dr * w - pr.dc) * ND + pk;
        } else if (type <= 2) {
          const hp = hair[pk * 2 + type - 1];
          out.push({ q, hair: { k: pk, side: type - 1 } });
          s = (q - hp.dr * w - hp.dc) * ND + pk;
        } else {
          const sp = sb[pk * 4 + type - 3];
          out.push({ q, sb: sp });
          s = (q - sp.dr * w - sp.dc) * ND + pk;
        }
      }
      return out.reverse();
    };

    let expanded = 0, found = -1, finalCost = Infinity, fail = null;
    let best = -1, bestD = Infinity; // 失敗時に「最も近づけた地点」までを返す
    const reach = R * 1.05;
    while (heap.n > 0) {
      const s = heap.pop();
      if (closed[s]) continue;
      closed[s] = 1;
      const q = (s / ND) | 0, k = s - q * ND;
      const c = q % w, r = (q / w) | 0;
      const gs = g[s];
      const dGoal = Math.hypot(c - gc, r - gr);
      if (dGoal < bestD) { bestD = dGoal; best = s; }
      if (dGoal <= reach) {
        const lc = lineCost(c, r, gc, gr);
        if (lc < Infinity) { found = s; finalCost = gs + lc; break; }
      }
      if (++expanded > MAX_EXPANSIONS || (expanded % 20000 === 0 && Date.now() > deadline)) { fail = 'timeout'; break; }
      const zq = z[q], bq = slope[q];
      const slopeTurnF = 1 + 2 * clamp((bq - 20) / 15, 0, 1);

      // (1) 通常の前進（方向変化 ±maxDk まで）
      for (let d = -maxDk; d <= maxDk; d++) {
        const k2 = (k + d + ND) % ND;
        const pr = prims[k2];
        const c2 = c + pr.dc, r2 = r + pr.dr;
        if (c2 < 0 || r2 < 0 || c2 >= w || r2 >= h) continue;
        const q2 = r2 * w + c2, s2 = q2 * ND + k2;
        if (closed[s2]) continue;
        const z2 = z[q2];
        if (z2 !== z2) continue;
        const L = pr.len;
        const t = Math.abs(z2 - zq) / L;
        if (t > tanMax) continue;
        const sum = passSum(c, r, pr);
        if (sum < 0) continue;
        // 切土高（中間点と終点の横断勾配で評価）
        const mid = (r + pr.sr[pr.n >> 1]) * w + c + pr.sc[pr.n >> 1];
        const cross = Math.max(
          Math.abs(-gx[mid] * pr.uy + gy[mid] * pr.ux),
          Math.abs(-gx[q2] * pr.uy + gy[q2] * pr.ux));
        let cost = L * (1 + sum / pr.n + gradeCost(t, P) + cutPenalty(cross));
        if (d !== 0) {
          const ad = d < 0 ? -d : d;
          let tp = TURN_COST[ad] * slopeTurnF;
          if (Math.atan(t) * DEG > 7) tp *= 2.5;      // 急勾配とカーブの組合せを避ける 指針 第2-2(3)
          cost += tp;
        }
        relax(s2, gs + cost, k, 0, c2, r2, z2);
      }

      // (2) 折り返し（180°転回）
      //  ヘアピン一式を左右それぞれ試し、指針の基準に照らして「良いカーブ」なら採用。
      //  良くない（円弧部の平均地盤傾斜 ≥ sbSlope、または平均切盛高 > sbCut）か作れない場合は、
      //  スイッチバックが作れればそちらに切り替える（作れなければ、基準内のヘアピンを次善として残す）。
      //  sbMode: off=ヘアピンのみ（常に「良い」扱い） / only=ヘアピンは常に「次善」扱い（踊り場が置けない所だけ使う）。
      if (bq < SB_MAX_SLOPE) {
        const k2 = (k + ND / 2) % ND;
        let land;   // 踊り場は左右共通。必要になったときに一度だけ探す
        for (let side = 0; side < 2; side++) {
          let hairMove = null, hairGood = false;
          if (bq < HAIRPIN_MAX_SLOPE) {
            const hp = hair[k * 2 + side];
            const c2 = c + hp.dc, r2 = r + hp.dr;
            if (c2 >= 0 && r2 >= 0 && c2 < w && r2 < h) {
              const q2 = r2 * w + c2, z2 = z[q2];
              const rise = z2 - zq, t = Math.abs(rise) / hp.len;
              if (z2 === z2 && t <= tanMax && !closed[q2 * ND + k2]) {
                let sum = 0, dev = 0, bMax = bq, ok = true, aDev = 0, aSlope = 0, aN = 0;
                for (let m = 0; m < hp.n; m++) {
                  const cc = c + hp.sc[m], rr = r + hp.sr[m];
                  if (cc < 0 || rr < 0 || cc >= w || rr >= h) { ok = false; break; }
                  const qq = rr * w + cc, b = base[qq], zz = z[qq];
                  if (b === Infinity || zz !== zz) { ok = false; break; }
                  const dv = Math.abs(zz - (zq + rise * hp.sd[m] / hp.len));
                  if (dv > HAIRPIN_DEV_MAX) { ok = false; break; }
                  sum += b; dev += dv;
                  if (hp.onArc[m]) {
                    if (slope[qq] > bMax) bMax = slope[qq];
                    aDev += dv; aSlope += slope[qq]; aN++;
                  }
                }
                if (ok && bMax < HAIRPIN_MAX_SLOPE) {
                  const siteF = 1 + pol.hairSite * clamp((bMax - 15) / 15, 0, 1);   // 緩い地盤ほど有利（チェックリスト(2)-⑥）
                  hairMove = { s2: q2 * ND + k2, c2, r2, z2, cost: hp.len * (1 + sum / hp.n + gradeCost(t, P) + dev / hp.n) + HAIRPIN_COST * siteF };
                  // 判定は円弧部の平均（0.5m DEM の局所ノイズで1セルだけ急な所に振り回されないように）
                  hairGood = P.sbMode === 'off' || (P.sbMode === 'auto' && aSlope / aN < P.sbSlope && aDev / aN <= P.sbCut);
                }
              }
            }
          }
          let sbUsed = false;
          if (!hairGood && P.sbMode !== 'off' && land === undefined) land = findLanding(W, PR, c, r, k, zq);
          if (!hairGood && land) {
            for (let ai = 0; ai < SB_ANGLES.length; ai++) {
              const type = 3 + side * 2 + ai;
              const sp = sb[k * 4 + side * 2 + ai];
              const c2 = c + sp.dc, r2 = r + sp.dr;
              if (c2 < 0 || r2 < 0 || c2 >= w || r2 >= h) continue;
              const q2 = r2 * w + c2, s2 = q2 * ND + sp.kOut;
              if (closed[s2]) continue;
              const z2 = z[q2];
              if (z2 !== z2) continue;
              const t = Math.abs(z2 - zq) / SB_LEG;
              if (t > tanMax) continue;
              let ok = true;
              const G = sp.leg;
              let gsum = 0;
              for (let m = 0; m < G.n; m++) {
                const cc = c + G.sc[m], rr = r + G.sr[m];
                if (cc < 0 || rr < 0 || cc >= w || rr >= h) { ok = false; break; }
                const b = base[rr * w + cc];
                if (b === Infinity) { ok = false; break; }
                gsum += b;
              }
              if (!ok) continue;
              const cross = Math.abs(-gx[q2] * sp.vy + gy[q2] * sp.vx);
              const cost = SB_LEG * (1 + gsum / G.n + gradeCost(t, P) + cutPenalty(cross)) + land.L.Ls * (1 + land.sum + land.dev) + pol.sbCost;
              relax(s2, gs + cost, k, type, c2, r2, z2);
              sbUsed = true;
            }
          }
          if (hairMove && (hairGood || !sbUsed)) {
            relax(hairMove.s2, gs + hairMove.cost + (hairGood ? 0 : BAD_HAIRPIN_COST), k, side + 1, hairMove.c2, hairMove.r2, hairMove.z2);
          }
        }
      }
    }
    if (found < 0) {
      return { ok: false, reason: fail || 'unreachable', expanded, partial: best >= 0 ? trace(best) : null };
    }
    const steps = trace(found);
    if (steps[steps.length - 1].q !== goalQ) steps.push({ q: goalQ, hair: null });
    return { ok: true, steps, cost: finalCost, expanded, lastK: found % ND };
  }

  /**
   * trace 結果を world 座標の折れ線へ（ヘアピンは円弧で補間）
   * → {pts, sbs:[{idx, sp}]}  idx はスイッチバックの分岐点（鋭角の頂点）の pts 上の位置
   */
  function stepsToLine(W, PR, steps) {
    const pts = [], sbs = [];
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i];
      if (st.hair && i > 0) {
        const [px, py] = W.cellXY(steps[i - 1].q);
        const hp = PR.hair[st.hair.k * 2 + st.hair.side];
        for (let m = 0; m < hp.n - 1; m++) pts.push([px + hp.pts[m][0], py + hp.pts[m][1]]);
      }
      if (st.sb && i > 0) {
        const q0 = steps[i - 1].q, c0 = q0 % W.w, r0 = (q0 / W.w) | 0;
        const land = findLanding(W, PR, c0, r0, st.sb.k, W.z[q0]);
        sbs.push({ idx: pts.length - 1, sp: st.sb, L: land ? land.L : PR.land[st.sb.k] });
      }
      pts.push(W.cellXY(st.q));
    }
    return { pts, sbs };
  }

  /** Chaikin 法で角を丸める（端点と keep に含む頂点は保持＝スイッチバックの鋭角を残す） */
  function chaikinKeep(pts, iter, keep) {
    if (!keep || !keep.length) return chaikin(pts, iter);
    const out = [];
    let from = 0;
    for (const k of [...keep].sort((a, b) => a - b).concat([pts.length - 1])) {
      if (k <= from) continue;
      const part = chaikin(pts.slice(from, k + 1), iter);
      out.push(...(out.length ? part.slice(1) : part));
      from = k;
    }
    return out;
  }

  /** Chaikin 法で角を丸める（端点は保持） */
  function chaikin(pts, iter) {
    let p = pts;
    for (let it = 0; it < iter; it++) {
      if (p.length < 3) return p;
      const out = [p[0]];
      for (let i = 0; i < p.length - 1; i++) {
        const [ax, ay] = p[i], [bx, by] = p[i + 1];
        if (i > 0) out.push([0.75 * ax + 0.25 * bx, 0.75 * ay + 0.25 * by]);
        if (i < p.length - 2) out.push([0.25 * ax + 0.75 * bx, 0.25 * ay + 0.75 * by]);
      }
      out.push(p[p.length - 1]);
      p = out;
    }
    return p;
  }

  /**
   * 起点→(経由点)→終点 のルート探索
   * @param points [[x,y],...] world 座標
   * @param opts   { areas（回避エリア）, avoid, site（事業エリア：buildSite の形に buffer を付けたもの。null なら範囲を限らない）, corridor, dem（想定切土高の横断に使う地盤） }
   */
  function route(A, points, params, progress, opts) {
    const P = mergeParams(params);
    const o = opts || {}, S = o.site || null;
    if (S) {
      for (let i = 0; i < points.length; i++) {
        const d = siteDepth(S, ...points[i]), end = i === 0 || i === points.length - 1;
        if (end ? d < -SITE_TOL - 1 : d < 0) return { ok: false, reason: 'outSite', index: i };
        if (!end && d < S.buffer) return { ok: false, reason: 'siteEdge', index: i };   // 経由点は通過点なので、境界から離す範囲には置けない
      }
    }
    const pad = SITE_TOL + 10, W = buildWindow(A, points, P, S ? { clip: [S.box[0] - pad, S.box[1] - pad, S.box[2] + pad, S.box[3] + pad] } : {});
    applyConstraints(W, o.areas, o.avoid);
    if (S) applySite(W, S, [points[0], points[points.length - 1]]);
    const PR = buildPrimitives(W.res, P);
    const qs = points.map(([x, y]) => W.toCell(x, y));
    for (let i = 0; i < qs.length; i++) {
      if (qs[i] < 0 || W.z[qs[i]] !== W.z[qs[i]]) return { ok: false, reason: 'outside', index: i };
      if (W.areaMask[qs[i]]) return { ok: false, reason: 'inArea', index: i };
      if (W.base[qs[i]] === Infinity) return { ok: false, reason: 'blockedPoint', index: i };
    }
    const deadline = Date.now() + TIME_LIMIT_MS;
    let line = [];
    let lastK = null, expanded = 0;
    const switchbacks = [];
    for (let i = 0; i < qs.length - 1; i++) {
      progress && progress(`ルートを探索中…（区間 ${i + 1}/${qs.length - 1}）`, i / (qs.length - 1));
      if (o.corridor && o.corridor.seg === i) addCorridor(W, o.corridor.pts, o.corridor.width);
      const res = routeSegment(W, PR, qs[i], qs[i + 1], lastK, P, deadline);
      expanded += res.expanded;
      if (!res.ok) {
        const pl = res.partial ? stepsToLine(W, PR, res.partial) : null;
        const part = pl ? chaikinKeep(pl.pts, 2, pl.sbs.map((b) => b.idx)) : [];
        return { ok: false, reason: res.reason, segment: i, expanded, partial: line.concat(part) };
      }
      lastK = res.lastK;
      const { pts: seg, sbs } = stepsToLine(W, PR, res.steps);
      seg[0] = points[i].slice(); seg[seg.length - 1] = points[i + 1].slice();
      const sm = chaikinKeep(seg, 2, sbs.map((b) => b.idx));
      // スイッチバック: 分岐点 J と、進入方向の先に延びる踊り場（突っ込み）の終点
      for (const b of sbs) {
        const [jx, jy] = seg[b.idx];
        switchbacks.push({ at: [jx, jy], end: [jx + b.L.ux * b.L.Ls, jy + b.L.uy * b.L.Ls], len: b.L.Ls, side: b.sp.side ? 'right' : 'left', angle: b.sp.a * 360 / ND });
      }
      line = line.length ? line.concat(sm.slice(1)) : sm;
      // 経由点の先の区間は、ここまでの区間を横切らない（経由点で折り返して自分の道に重なる形を防ぐ）
      if (i + 2 < qs.length) blockNearLines(W, [sm], points.slice(i + 1), crossBlockDist(W.res));
    }
    progress && progress('路線を評価中…', 0.95);
    const ev = evaluate(A, line, P, switchbacks, o.dem);
    return Object.assign({ ok: true, line, switchbacks, gridRes: W.res, expanded }, ev);
  }

  /* ------------------------------------------------------------------ *
   * 路線評価（縦断プロファイルと集計）
   * ------------------------------------------------------------------ */
  function sampleBilinear(A, arr, x, y) {
    const fx = (x - A.x0) / A.res - 0.5, fy = (A.y0 - y) / A.res - 0.5;
    const i = Math.floor(fx), j = Math.floor(fy);
    if (i < 0 || j < 0 || i >= A.w - 1 || j >= A.h - 1) return sampleNearest(A, arr, x, y);
    const tx = fx - i, ty = fy - j, p = j * A.w + i;
    const a = arr[p], b = arr[p + 1], c = arr[p + A.w], d = arr[p + A.w + 1];
    if (a !== a || b !== b || c !== c || d !== d) return sampleNearest(A, arr, x, y);
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
  }
  function sampleNearest(A, arr, x, y) {
    const i = Math.floor((x - A.x0) / A.res), j = Math.floor((A.y0 - y) / A.res);
    if (i < 0 || j < 0 || i >= A.w || j >= A.h) return NaN;
    return arr[j * A.w + i];
  }

  /** 端を縮めた窓による移動平均（半幅 r サンプル） */
  function boxSmooth(a, r) {
    const n = a.length, out = new Float32Array(n), cs = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) cs[i + 1] = cs[i] + a[i];
    for (let i = 0; i < n; i++) {
      const rr = Math.min(r, i, n - 1 - i); // 端点は地盤高に一致させる
      out[i] = (cs[i + rr + 1] - cs[i - rr]) / (2 * rr + 1);
    }
    return out;
  }
  const ROAD_SMOOTH = 15; // 計画路面高の均し幅 m

  /** 点列の各点の進む向き（rad）：前後 hw 点を結ぶ向き（評価のヘアピンの数え方と、排水施設のカーブの位置で共通） */
  function headings(xs, ys, hw) {
    const n = xs.length, out = new Float32Array(n);
    for (let i = 0; i < n; i++) { const a = Math.max(0, i - hw), b = Math.min(n - 1, i + hw); out[i] = Math.atan2(ys[b] - ys[a], xs[b] - xs[a]); }
    return out;
  }
  /** 向きの列 hd の i → i+1 の変化（rad。−π〜π） */
  const turnAt = (hd, i) => { let d = hd[i + 1] - hd[i]; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return d; };
  /**
   * @param switchbacks [{at:[x,y], end, len}]  スイッチバック（鋭角の折り返し）。周辺はカーブの集計から除外する
   * @param dem  想定切土高の横断に使う地盤（読み込んだ DEM。省略すると解析格子 A）
   */
  function evaluate(A, line, params, switchbacks, dem) {
    const P = mergeParams(params);
    // 1) 等間隔に再サンプリング
    const step = Math.max(1, A.res);
    const xs = [line[0][0]], ys = [line[0][1]], ds = [0];
    let acc = 0, next = step;
    for (let i = 0; i < line.length - 1; i++) {
      const [ax, ay] = line[i], [bx, by] = line[i + 1];
      const L = Math.hypot(bx - ax, by - ay);
      if (L === 0) continue;
      for (; next <= acc + L; next += step) {
        const t = (next - acc) / L;
        xs.push(ax + (bx - ax) * t); ys.push(ay + (by - ay) * t); ds.push(next);
      }
      acc += L;
    }
    if (acc - ds[ds.length - 1] > 1e-6) { const e = line[line.length - 1]; xs.push(e[0]); ys.push(e[1]); ds.push(acc); }
    const n = xs.length;
    const elev = new Float32Array(n), grade = new Float32Array(n), gslope = new Float32Array(n);
    const cut = new Float32Array(n), fill = new Float32Array(n), stream = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      elev[i] = sampleBilinear(A, A.z, xs[i], ys[i]);
      gslope[i] = sampleNearest(A, A.slope, xs[i], ys[i]);
      stream[i] = sampleNearest(A, A.stream, xs[i], ys[i]);
    }
    // 地形の凸凹（尾根・谷）：その点の地盤高 − 周り 8m の4点の平均。正＝尾根（凸）、負＝谷（凹）。排水施設の位置決めに使う
    const convex = new Float32Array(n), R8 = 8;
    for (let i = 0; i < n; i++) {
      const m = (sampleBilinear(A, A.z, xs[i] + R8, ys[i]) + sampleBilinear(A, A.z, xs[i] - R8, ys[i]) +
        sampleBilinear(A, A.z, xs[i], ys[i] + R8) + sampleBilinear(A, A.z, xs[i], ys[i] - R8)) / 4;
      convex[i] = m === m && elev[i] === elev[i] ? elev[i] - m : 0;
    }
    // スイッチバック: 分岐点に最も近いサンプル位置。前後15mは鋭角の折り返しなのでカーブの集計から除く
    const SBL = switchbacks || [];
    const nearSb = new Uint8Array(n), sbDist = new Float32Array(SBL.length);
    const ex = Math.max(1, Math.round(15 / step));
    SBL.forEach((b, k) => {
      let bi = 0, bd = Infinity;
      for (let i = 0; i < n; i++) { const d = Math.hypot(xs[i] - b.at[0], ys[i] - b.at[1]); if (d < bd) { bd = d; bi = i; } }
      sbDist[k] = ds[bi];
      b.dist = ds[bi];
      for (let i = Math.max(0, bi - ex); i <= Math.min(n - 1, bi + ex); i++) nearSb[i] = 1;
    });
    // 2) 計画路面高の目安: 地盤高を路線方向に約15m幅で2回移動平均（切盛土による縦断の均し）。
    //    縦断勾配はこの路面高で評価する（前後 約5m・計10m区間の中心差分）。
    const road = boxSmooth(boxSmooth(elev, Math.max(1, Math.round(ROAD_SMOOTH / 2 / step))), Math.max(1, Math.round(ROAD_SMOOTH / 2 / step)));
    const hw = Math.max(1, Math.round(5 / step)), heading = headings(xs, ys, hw);
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - hw), b = Math.min(n - 1, i + hw), L = ds[b] - ds[a];
      grade[i] = L > 0 ? Math.atan((road[b] - road[a]) / L) * DEG : 0;
    }
    // 想定切土高（Ver.1.36）・想定盛土高（Ver.1.49）：1m ごとの横断で、切土のり面の高さと、盛土の法尻から路肩までの高低差（横断・土量と同じ計算 xsSide。地盤は 0.5m の DEM）
    const gz = dem ? (x, y) => sampleBilinear(dem, dem.data, x, y) : (x, y) => sampleBilinear(A, A.z, x, y);
    sideHeights({ dist: ds, x: xs, y: ys, road }, Array.from(sbDist).sort((a, b) => a - b), gz, P.width / 2, cut, fill);
    // 3) 集計
    const seg = (i) => (i < n - 1 ? ds[i + 1] - ds[i] : 0);
    let total = 0, slopeLen3D = 0, over10 = 0, over14 = 0, steep35 = 0, steep30 = 0, cutOver = 0, fillNote = 0, fillOver = 0;
    let maxGrade = 0, sumAbsGrade = 0, maxCut = 0, maxFill = 0, maxDev = 0, crossings = 0, inStream = false;
    for (let i = 0; i < n - 1; i++) {
      const L = seg(i);
      const g = Math.abs(grade[i]);
      total += L;
      slopeLen3D += Math.hypot(L, road[i + 1] - road[i]);
      const dv = Math.abs(road[i] - elev[i]);
      if (dv > maxDev) maxDev = dv;
      sumAbsGrade += g * L;
      if (g > maxGrade) maxGrade = g;
      if (g > P.gradeStd) over10 += L;
      if (g > P.gradeMax) over14 += L;
      if (gslope[i] >= 35) steep35 += L; else if (gslope[i] >= 30) steep30 += L;
      if (cut[i] > P.cutMax) cutOver += L;
      if (cut[i] > maxCut) maxCut = cut[i];
      if (above(fill[i], XS.FILL_NOTE)) fillNote += L;
      if (above(fill[i], XS.FILL_H)) fillOver += L;
      if (fill[i] > maxFill) maxFill = fill[i];
      const s = stream[i] >= STREAM_FORD;
      if (s && !inStream) crossings++;
      inStream = s;
    }
    // ヘアピン: 30m 区間内で進行方向が 135°以上変化（スイッチバック周辺を除く）。
    // 半径 6〜8m のヘアピンは 30m 内でほぼ 180° 曲がる。半径 13m 程度以上の緩い大カーブ（120°前後）は数えない
    let hairpins = 0, steepCurve = 0;
    const win = Math.max(2, Math.round(30 / step)), cw = Math.max(1, Math.round(10 / step));
    const dh = (i) => turnAt(heading, i);
    for (let i = 0; i < n - win - 1;) {
      let s = 0;
      let skip = false;
      for (let j = i; j < i + win; j++) { s += dh(j); if (nearSb[j]) skip = true; }
      if (!skip && Math.abs(s) >= 135 * RAD) { hairpins++; i += win; } else i++;
    }
    // 急勾配とカーブの重なり（10m で 30°以上曲がる区間で勾配が標準上限超）
    for (let i = 0; i < n - cw - 1; i++) {
      let s = 0;
      for (let j = i; j < i + cw; j++) s += dh(j);
      if (!nearSb[i] && Math.abs(s) >= 30 * RAD && Math.abs(grade[i]) > P.gradeStd) steepCurve += seg(i);
    }
    const stats = {
      length: total, length3D: slopeLen3D,
      elevStart: elev[0], elevEnd: elev[n - 1],
      maxGrade, avgGrade: total ? sumAbsGrade / total : 0,
      over10, over14, steep30, steep35, maxCut, cutOver, maxFill, fillNote, fillOver, maxDev,
      crossings, hairpins, steepCurve,
      switchbacks: SBL.length, sbSpur: SBL.reduce((t, b) => t + b.len, 0), sbMode: P.sbMode,
      gradeStd: P.gradeStd, gradeMax: P.gradeMax, cutMax: P.cutMax, width: P.width,
    };
    return {
      stats,
      profile: {
        dist: new Float32Array(ds), x: new Float64Array(xs), y: new Float64Array(ys),
        elev, road, grade, slope: gslope, cut, fill, stream, convex, sbDist,
      },
    };
  }

  /* ------------------------------------------------------------------ *
   * 横断・土量（Ver.1.36）
   *  路線に直交する横断で、計画の路面（幅員どおり・路面高の目安で水平）と、のり面（切土 6分、盛土は標準 1:1.2〔Ver.1.49〕。
   *  指針 第2-4・仕様書 第6条）が元の地盤にすり付く所までを求め、切土・盛土の断面積と土量（平均断面法）を出す。
   *  のり面の形（xsSide）は 3D表示（view3d の slopeGeometry）・評価表の想定切土高・想定盛土高と共通。地盤は読み込んだ DEM（0.5m のまま）。
   * ------------------------------------------------------------------ */
  const XS = {
    CUT: 0.6, FILL: 1.2, FILL_LIM: 1.0,   // のり勾配（水平/鉛直）：切土 6分、盛土は標準 1:1.2（1割2分）・限界 1:1（1割。xsSide の3段階の判定）
    FILL_H: 2,       // 盛土高（法尻から路肩までの高低差）がこれを超えるときは 1割2分より緩い勾配（指針 第2-4(2)）＝赤の警告 m
    FILL_NOTE: 1,    // 盛土高がこれを超えたら橙の注意 m（転圧不足に注意・全切土や路面下げの検討。ユーザーが決めた目安。指針に数値はない）
    CUT_H: DEFAULT_PARAMS.cutMax,   // 切土高の目安 m（路面を下げる目安で、これを超える測点を数える）
    STEP: 0.2,       // のり面が地盤に届く所を探す刻み m
    REACH: 12,       // 路面の端からのり面を探す最大の水平距離 m（届かなければそこで止める＝構造物が要る所）
    FLAT: 0.05,      // 路面の端で地盤との差がこれ未満なら、のり面なし m
    PITCH: 20,       // 測点（No.）の間隔 m（兵庫県 作業道作設留意事項の測点・林道の慣例）
    CURVE_IA: 26,    // 推定カーブの交角の下限（度）。内角 154°以上（交角 26°未満）は曲線を設けない（兵庫県 作業道作設留意事項 Ⅴ-2）
    CORR_IA: 90, CORR_R: 10,   // 土量の修正をする曲線：交角 90°以上かつ半径 10m 未満（兵庫県 作業道作設留意事項「曲線部の土量計算」）
    MERGE: 1,        // 推定カーブ・沢筋の横断の測点は、これより近いほかの測点にまとめる m（ほぼ同じ横断を並べない）
    LOW_MAX: 3, LOW_ITER: 14,   // 路面を下げる目安：路面を下げる（上げる）最大 m と、二分法の回数（3m→約0.2mm まで詰める。延長 1km・幅員 3m で土量の差 1m³ 以内）
    GR_STEP: 0.25,   // 横断図に描く地盤の形の刻み m
  };

  /** 高さ h m が目安 lim m を超えるか（画面に出す cm の値で比べる。2.00 m と出る高さを「2m 超」にしない） */
  const above = (h, lim) => h >= lim + 0.005;
  /** 盛土高 h の段階：0＝1m 以内、1＝1m 超（橙の注意）、2＝2m 超（赤の警告） */
  const fillLevel = (h) => (above(h, XS.FILL_H) ? 2 : above(h, XS.FILL_NOTE) ? 1 : 0);

  /**
   * 横断の片側ののり面。路面の端（中心から foot m）の地盤が路面高 r より高ければ切土（1:0.6 で上がる面）、低ければ盛土（下がる面）。
   * 面が地盤に届く所（すり付く所）を XS.STEP 刻みで探し、刻みの間は直線で補う。のり面の高さ h は、盛土では法尻から路肩までの高低差（盛土高）。
   * 盛土の勾配は3段階で決める（Ver.1.49・ユーザーと決定。指針 第2-4(2)：概ね 1割より緩い勾配、やむを得ず 2m を超えるなら 1割2分より緩い勾配）：
   *  ① 標準の 1:1.2 で 2m 以内ならそのまま、② 超えるなら限界の 1:1 で 2m 以内に収まれば 1:1、③ それでも超えるなら 1:1.2 に戻す（警告する所）。
   * g(t)：中心から t m の地盤高（データのない所は NaN）。
   * @returns { kind: 'cut'|'fill'|null, e: のり面の水平の幅（路面の端から）m, h: のり面の高さ m, m: のり勾配（水平/鉛直）, reach: 地盤に届いたか }
   */
  function xsSide(g, r, foot) {
    const g0 = g(foot);
    if (g0 !== g0 || Math.abs(g0 - r) < XS.FLAT) return { kind: null, e: 0, h: 0, m: 0, reach: g0 === g0 };
    const s = g0 > r ? 1 : -1;
    const find = (m) => {   // 勾配 m の面が地盤に届く水平距離。d＝面より地盤が外にある量（切土：地盤−面、盛土：面−地盤）。正の間は届いていない
      let pe = 0, pd = s * (g0 - r);
      for (let k = 1; k * XS.STEP <= XS.REACH + 1e-9; k++) {
        const e = k * XS.STEP, gz = g(foot + e);
        if (gz !== gz) return { e: pe, reach: false };
        const d = s * (gz - r) - e / m;
        if (d <= 0) return { e: pe + XS.STEP * pd / (pd - d), reach: true };
        pe = e; pd = d;
      }
      return { e: XS.REACH, reach: false };
    };
    let m = s > 0 ? XS.CUT : XS.FILL, f = find(m);
    if (s < 0 && above(f.e / m, XS.FILL_H)) {
      const q = find(XS.FILL_LIM);
      if (q.reach && !above(q.e / XS.FILL_LIM, XS.FILL_H)) { m = XS.FILL_LIM; f = q; }
    }
    return { kind: s > 0 ? 'cut' : 'fill', e: f.e, h: f.e / m, m, reach: f.reach };
  }

  /**
   * 横断：中心から左（t>0）・右（t<0）へ、計画の面（幅 2hw・高さ r の水平な路面＋のり面 xsSide）と地盤 g(t) の間の切土・盛土の面積。
   * lim：[左, 右] の数える最大の距離 m（ほかの道に当たる所。省略は制限なし）。
   * @returns { L, R: 左右の xsSide（＋clip：lim で切った）, cut, fill: 面積 m², cutC, fillC: 重心の横の位置 m（左が正）,
   *            center: 中心の切盛高 m（切土が正）, cutH, fillH: 切土高・盛土高 m（のり面の高さ。左右の大きい方）,
   *            fillLim: 限界勾配（1:1）を使ったか, fillOpen: 盛土高の大きい方ののり面が地盤に届いていない（盛土高は fillH より大きい） }
   */
  function crossSection(g, r, hw, lim) {
    const out = { L: null, R: null, cut: 0, fill: 0, cutC: 0, fillC: 0, center: g(0) - r, cutH: 0, fillH: 0, fillLim: false, fillOpen: false };
    let mc = 0, mf = 0;
    for (const s of [1, -1]) {
      const gs = (t) => g(s * t), side = xsSide(gs, r, hw), end = hw + side.e;
      const T = lim ? Math.min(end, lim[s > 0 ? 0 : 1]) : end;
      side.clip = T < end - 1e-6;
      if (side.kind === 'cut') out.cutH = Math.max(out.cutH, side.h);
      else if (side.kind === 'fill') {
        if (side.h > out.fillH) { out.fillH = side.h; out.fillOpen = !side.reach; }
        if (side.m === XS.FILL_LIM) out.fillLim = true;
      }
      const zt = (t) => (t <= hw || !side.kind ? r : side.kind === 'cut' ? r + (t - hw) / side.m : r - (t - hw) / side.m);
      // 線形に変わる差 a→b（同じ符号）の台形を切土・盛土に足す（重心は台形の中央とみなす）
      const add = (a, b, ta, tb) => {
        const A = (a + b) / 2 * (tb - ta), tm = s * (ta + tb) / 2;
        if (A > 0) { out.cut += A; mc += A * tm; } else { out.fill -= A; mf -= A * tm; }
      };
      const n = Math.ceil(T / 0.1);
      let t0 = 0, d0 = gs(0) - r;
      for (let k = 1; k <= n; k++) {
        const t1 = Math.min(T, k * 0.1), g1 = gs(t1);
        if (g1 !== g1 || d0 !== d0) break;
        const d1 = g1 - zt(t1);
        if ((d0 >= 0) === (d1 >= 0)) add(d0, d1, t0, t1);
        else { const tc = t0 + (t1 - t0) * d0 / (d0 - d1); add(d0, 0, t0, tc); add(0, d1, tc, t1); }
        t0 = t1; d0 = d1;
      }
      out[s > 0 ? 'L' : 'R'] = side;
    }
    out.cutC = out.cut ? mc / out.cut : 0;
    out.fillC = out.fill ? mf / out.fill : 0;
    return out;
  }

  /**
   * 昇順の距離の列 ds の中で d をはさむ番号 lo・hi と、その間の割合 t（0〜1。範囲の外は端）。
   * 縦断プロファイル・縦断面図・3D の走行視点で共通（Ver.1.40 で1つにまとめた）
   */
  function bracket(ds, d) {
    let lo = 0, hi = ds.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ds[m] <= d) lo = m; else hi = m; }
    return { lo, hi, t: ds[hi] > ds[lo] ? clamp((d - ds[lo]) / (ds[hi] - ds[lo]), 0, 1) : 0 };
  }
  /** 距離の列 ds の中で d に最も近い番号 */
  const nearestIndex = (ds, d) => { const { lo, hi, t } = bracket(ds, d); return t < 0.5 ? lo : hi; };
  /** 縦断プロファイル p（dist, x, y, road）の距離 d の点（線形補間） */
  function profileAt(p, d) {
    const { lo, hi, t } = bracket(p.dist, d);
    return { x: p.x[lo] + (p.x[hi] - p.x[lo]) * t, y: p.y[lo] + (p.y[hi] - p.y[lo]) * t, road: p.road[lo] + (p.road[hi] - p.road[lo]) * t };
  }
  /** グラフの目盛りの間隔：span を n 個ほど（超えない）に区切る 1・2・5×10^k（縦断面図・横断図の画面で共用） */
  const niceStep = (span, n) => {
    const raw = span / Math.max(1, n), p = 10 ** Math.floor(Math.log10(raw || 1)), m = raw / p;
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
  };
  /**
   * 距離 d の点と、路線に直交する左向きの単位ベクトル（nx, ny）。向きは前後 3m の点から求め、
   * 区切り [a, b]（スイッチバックで折り返す所）をまたがない（折り返しの前後の向きを混ぜない）
   */
  function frameAt(p, d, a, b) {
    if (b - a < 1) { a = p.dist[0]; b = p.dist[p.dist.length - 1]; }   // 長さのない区間（起点のすぐ上のスイッチバック等）は、前後の線形の向き
    const P = profileAt(p, d), A = profileAt(p, Math.max(a, d - 3)), B = profileAt(p, Math.min(b, d + 3));
    const dx = B.x - A.x, dy = B.y - A.y, L = Math.hypot(dx, dy) || 1;
    return Object.assign(P, { nx: -dy / L, ny: dx / L });
  }
  /** 縦断プロファイルの各点の想定切土高・想定盛土高（横断ののり面の高さ。左右の大きい方。地盤に届かない所は 9.9 m で打ち切り）を cut・fill に書く。breaks＝スイッチバックの距離 */
  function sideHeights(p, breaks, gz, hw, cut, fill) {
    const n = p.dist.length, B = [p.dist[0], ...breaks, p.dist[n - 1]];
    for (let i = 0, k = 0; i < n; i++) {
      const d = p.dist[i];
      while (k < B.length - 2 && d > B[k + 1]) k++;
      const f = frameAt(p, d, B[k], B[k + 1]);
      const h = { cut: 0, fill: 0 };
      for (const s of [1, -1]) {
        const side = xsSide((t) => gz(f.x + s * f.nx * t, f.y + s * f.ny * t), f.road, hw);
        if (side.kind) h[side.kind] = Math.max(h[side.kind], side.h);
      }
      cut[i] = Math.min(9.9, h.cut); fill[i] = Math.min(9.9, h.fill);
    }
  }

  /**
   * 推定カーブ（BC・MC・EC）。線形は格子の探索を滑らかにした折れ線で円曲線の要素を持たないので、曲がり具合から推定する。
   * 区切り [B[k], B[k+1]]（スイッチバックで折り返す所）ごとに、1m おきの向き（前後 2m の点から）の変化率が 1/80 m⁻¹ 以上の区間を拾い、
   * 同じ向きに曲がる区間は 4m 以内の切れ目をつないでまとめる。交角 IA＝区間の向きの変化。IA が XS.CURVE_IA 未満は曲線にしない。
   * BC・MC・EC は、区間の向きの変化が 10%・50%・90% に達する所（向きを求めるときに均した分の、曲線の前後へのにじみを除く）。
   * 半径 R＝BC〜EC の長さ ÷（IA の 80%）。
   * @returns [{ bc, mc, ec, ia（度）, r（m）, dir（左＝1・右＝−1）, corr（土量の修正をする急な曲線） }]
   */
  function curvesOf(p, B) {
    const out = [];
    for (let k = 0; k < B.length - 1; k++) {
      const a = B[k], b = B[k + 1];
      if (b - a < 10) continue;
      const ds = [];
      for (let d = a; d < b; d += 1) ds.push(d);
      ds.push(b);
      const th = ds.map((d) => { const P = profileAt(p, Math.max(a, d - 2)), Q = profileAt(p, Math.min(b, d + 2)); return Math.atan2(Q.y - P.y, Q.x - P.x); });
      for (let i = 1; i < th.length; i++) { while (th[i] - th[i - 1] > Math.PI) th[i] -= 2 * Math.PI; while (th[i] - th[i - 1] < -Math.PI) th[i] += 2 * Math.PI; }
      const m = th.length, kap = th.map((_, i) => { const i0 = Math.max(0, i - 3), i1 = Math.min(m - 1, i + 3); return (th[i1] - th[i0]) / Math.max(1e-6, ds[i1] - ds[i0]); });
      // 同じ向きに曲がる区間 [i, j]（|κ| ≥ 1/80）。同じ向きの隣の区間とは、切れ目が 4m 以内ならつなぐ
      const runs = [];
      for (let i = 0; i < m; i++) {
        if (Math.abs(kap[i]) < 1 / 80) continue;
        const sg = Math.sign(kap[i]);
        let j = i;
        while (j + 1 < m && Math.sign(kap[j + 1]) === sg && Math.abs(kap[j + 1]) >= 1 / 80) j++;
        const last = runs[runs.length - 1];
        if (last && last.sg === sg && ds[i] - ds[last.j] <= 4) last.j = j; else runs.push({ i, j, sg });
        i = j;
      }
      for (const { i, j, sg } of runs) {
        const ia = th[j] - th[i];
        if (Math.abs(ia) * DEG < XS.CURVE_IA) continue;
        const at = (f) => { let q = i; while (q < j && Math.abs(th[q] - th[i]) < f * Math.abs(ia)) q++; return ds[q]; };
        const bc = at(0.1), mc = at(0.5), ec = at(0.9), r = (ec - bc) / (0.8 * Math.abs(ia));
        out.push({ bc, mc, ec, ia: Math.abs(ia) * DEG, r, dir: sg, corr: Math.abs(ia) * DEG >= XS.CORR_IA && r < XS.CORR_R });
      }
    }
    return out;
  }

  /**
   * 横断・土量（平均断面法）。
   * 重なりの扱い（同じ地盤を二度数えない）：道を「区切り」に分け（既設路網、各路線をスイッチバックで分けた区間と踊り場）、
   * 数える順（既設路網 → routes の順〔幹線 → 支線 → 支線（自動）〕、路線の中は 区間 → 踊り場 → 次の区間）に順位を付ける。
   *  ・横断の中心が、先の順位の区切りの路面（幅員の帯）の中にある所は数えない（分岐点の付け根・折り返しの重なり・既設路網の上）。
   *    数える所と数えない所の境に測点「重複の境」を置く。
   *  ・横断は、ほかの区切りの路面の帯に当たった所で止める（相手の道の下まで数えない）。中心が入っている帯は除く。
   *    同じ区切りの、路線に沿って前後 12m より離れた所（ヘアピンの向かいの道など）も「ほかの道」とみなす。
   *  ・急な曲線（交角 90°以上・半径 10m 未満）の中の区間は、断面の重心が通る長さで土量を修正する（兵庫県 作業道作設留意事項）。
   * @param dem    地盤（読み込んだ DEM { data, w, h, res, x0, y0 }）
   * @param routes [{ key, width, profile（evaluate の profile）, sbs: [{at, end, len}], extra: [距離…]（手で足す測点） }]（数える順）
   * @param nets   既設路網の線 [[[x, y]…]…]（幅は opts.netWidth とみなす）
   * @param opts   { keys: 計算する路線の key（省略はすべて）, netWidth, C: 土量の変化率, goal: 路面を下げる目安の条件（与えると low を求める。C も要る）
   *                   { type: 'even'（切土と盛土を釣り合わせる）| 'surplus'（地山で v m³ 余らせる）| 'fill'（盛土高を XS.FILL_NOTE m 以内にする）, v },
   *                 sections: 横断図用の地盤の形 gr を付ける }
   * @returns [{ key, length, width, xsW（gr の片側の幅 m）, stations, spurs, curves, cut, fill, tally,
   *             low: { type, v, dz: 路面を下げる m（負は上げる）, reach: XS.LOW_MAX m までで条件を満たしたか（満たさなければ最大まで下げたときの値）,
   *                    cut, fill, vc, vf: 測点ごとの区間の土量, spurs: [{cut, fill}], tally } }]
   *   tally: 数えた測点（踊り場を含む。重複は除く）の { n, cutOver: 切土高が XS.CUT_H m を超える数, fillNote・fillOver: 盛土高が 1m・2m を超える数, fillLim: 限界勾配の数, fillMax: 盛土高の最大 m, fillOpen }
   *   stations: [{ d, name, tags, x, y, ground, road, center, cut, fill, cutC, fillC, cutH, fillH, fillLim, fillOpen, type, L, R, lim, skip, corr, vCut, vFill, gr }]
   *   （vCut・vFill＝前の測点からの区間の土量。lim＝左右の数える最大の距離〔ほかの道〕。gr＝中心から −xsW〜xsW の地盤高〔XS.GR_STEP 刻み〕。
   *    踊り場 spurs も同じ形の stations を持つ）
   */
  function earthwork(dem, routes, nets, opts = {}) {
    const gz = (x, y) => sampleBilinear(dem, dem.data, x, y);
    const SELF = 12, C = 10;
    // 区切りの路面の帯（線分）を 10m 升目に登録する
    const grid = new Map(), cellKey = (i, j) => i * 1e6 + j;
    let seq = 0;
    const addBand = (pts, hw, id, rank, da) => {
      for (let k = 0; k < pts.length - 1; k++) {
        const [ax, ay] = pts[k], [bx, by] = pts[k + 1];
        const b = { ax, ay, bx, by, hw, id, rank, da: da ? da[k] : NaN, db: da ? da[k + 1] : NaN };
        for (let i = Math.floor((Math.min(ax, bx) - hw) / C); i <= Math.floor((Math.max(ax, bx) + hw) / C); i++) {
          for (let j = Math.floor((Math.min(ay, by) - hw) / C); j <= Math.floor((Math.max(ay, by) + hw) / C); j++) {
            const key = cellKey(i, j);
            if (!grid.has(key)) grid.set(key, []);
            grid.get(key).push(b);
          }
        }
      }
    };
    const inside = (b, x, y) => {
      const dx = b.bx - b.ax, dy = b.by - b.ay, L2 = dx * dx + dy * dy;
      const u = L2 ? clamp(((x - b.ax) * dx + (y - b.ay) * dy) / L2, 0, 1) : 0;
      return Math.hypot(b.ax + dx * u - x, b.ay + dy * u - y) < b.hw;
    };
    const bandsAt = (x, y) => (grid.get(cellKey(Math.floor(x / C), Math.floor(y / C))) || []).filter((b) => inside(b, x, y));
    // 自分の道（同じ区切りで、路線に沿って前後 SELF m 以内）か
    const own = (b, id, d) => b.id === id && (b.da !== b.da || Math.abs(d - clamp(d, Math.min(b.da, b.db), Math.max(b.da, b.db))) <= SELF);

    nets.forEach((pts, i) => addBand(pts, opts.netWidth / 2, 'n' + i, seq, null));
    seq++;
    // 路線の区切り：区間 [B[k], B[k+1]] と踊り場（区間 k の後）
    const plan = routes.map((r) => {
      const p = r.profile, n = p.dist.length, hw = r.width / 2;
      const sbs = (r.sbs || []).map((b, k) => ({ b, k, d: p.sbDist[k] })).sort((u, v) => u.d - v.d);
      const B = [0, ...sbs.map((s) => s.d), p.dist[n - 1]];
      const pieces = [];
      for (let k = 0; k < B.length - 1; k++) {
        const pts = [], da = [];
        for (let i = 0; i < n; i++) if (p.dist[i] >= B[k] - 1e-6 && p.dist[i] <= B[k + 1] + 1e-6) { pts.push([p.x[i], p.y[i]]); da.push(p.dist[i]); }
        const piece = { id: `${r.key}:${k}`, rank: seq++, a: B[k], b: B[k + 1] };
        addBand(pts, hw, piece.id, piece.rank, da);
        pieces.push(piece);
        if (k < sbs.length) {
          const { b } = sbs[k], len = Math.hypot(b.end[0] - b.at[0], b.end[1] - b.at[1]);
          const spur = { id: `${r.key}:s${k}`, rank: seq++, no: sbs[k].k + 1, d: sbs[k].d, len, at: b.at, end: b.end, road: profileAt(p, sbs[k].d).road };
          addBand([b.at, b.end], hw, spur.id, spur.rank, [0, len]);
          pieces.push(spur);
        }
      }
      return { r, p, hw, B, sbs, pieces: pieces.filter((q) => !q.end), spurs: pieces.filter((q) => q.end) };
    });

    /** 横断の準備（中心 f、区切り piece、路線に沿った距離 d）：数えない所か（skip）と、左右の数える最大の距離 lim（ほかの道の路面に当たる所） */
    const prep = (f, piece, d, hw) => {
      const here = bandsAt(f.x, f.y);
      if (here.some((b) => b.rank < piece.rank && !own(b, piece.id, d))) return { f, skip: true, lim: null };
      const inC = new Set(here.map((b) => b.id));
      const lim = [1, -1].map((s) => {
        for (let t = XS.STEP; t <= hw + XS.REACH + 1e-9; t += XS.STEP) {
          const x = f.x + s * f.nx * t, y = f.y + s * f.ny * t;
          if (bandsAt(x, y).some((b) => !inC.has(b.id) && !own(b, piece.id, d))) return t;
        }
        return Infinity;
      });
      return { f, skip: false, lim };
    };
    /** 準備した横断 x の、路面を dz m 下げたとき（路面を下げる目安。ふだんは 0）の断面 */
    const cs = (x, hw, dz) => {
      const { f } = x, r = f.road - dz;
      return x.skip ? { skip: true, cut: 0, fill: 0, cutC: 0, fillC: 0, center: gz(f.x, f.y) - r, cutH: 0, fillH: 0, fillLim: false, fillOpen: false, L: null, R: null }
        : Object.assign(crossSection((t) => gz(f.x + f.nx * t, f.y + f.ny * t), r, hw, x.lim), { skip: false });
    };
    /** 横断の地盤の形（図に描く用）：中心から左右 W m を XS.GR_STEP 刻み（t＝−W から。左が正） */
    const groundAcross = (f, W) => {
      const z = [];
      for (let t = -W; t <= W + 1e-9; t += XS.GR_STEP) z.push(Math.round(gz(f.x + f.nx * t, f.y + f.ny * t) * 1000) / 1000);
      return z;
    };
    /** 断面の形：路面の両端ののり面の種類で決める（片側がのり面なしなら、もう片側で）。両端ともなければ、路面の下の切盛が平均 XS.FLAT 未満で「なし」、それ以上は多い方 */
    const kindOf = (s, hw) => {
      const k = new Set([s.L && s.L.kind, s.R && s.R.kind]);
      if (k.has('cut') && k.has('fill')) return '半切半盛';
      if (k.has('cut') || k.has('fill')) return k.has('cut') ? '全切土' : '全盛土';
      return s.cut + s.fill < XS.FLAT * 2 * hw ? 'なし' : s.cut >= s.fill ? '全切土' : '全盛土';
    };
    const plus = (d) => { const k = Math.floor((d + 0.05) / XS.PITCH), r = d - k * XS.PITCH; return r < 0.05 ? `No.${k}` : `No.${k}+${r.toFixed(1)}`; };
    /**
     * 平均断面法。ds＝測点の距離、sec[j]＝測点 j の断面、out[j]＝折り返しの先の向きの断面（次の区間に使う。なければ sec[j]）、
     * corrAt(d1, d2)＝その区間を修正する曲線 { r, dir } か null。→ { vc, vf: 前の測点からの区間の切土・盛土量, corr: 修正した区間, cut, fill }
     */
    const volumes = (ds, sec, out, corrAt) => {
      const n = ds.length, vc = new Array(n).fill(0), vf = new Array(n).fill(0), corr = new Array(n).fill(false);
      let cut = 0, fill = 0;
      for (let j = 1; j < n; j++) {
        const a = out[j - 1] || sec[j - 1], b = sec[j], L = ds[j] - ds[j - 1], c = corrAt ? corrAt(ds[j - 1], ds[j]) : null;
        const fac = (x) => (c ? clamp(1 - c.dir * x / c.r, 0.3, 1.7) : 1);   // 断面の重心が通る長さの割合（曲線の内側は短い）
        vc[j] = (a.cut * fac(a.cutC) + b.cut * fac(b.cutC)) / 2 * L;
        vf[j] = (a.fill * fac(a.fillC) + b.fill * fac(b.fillC)) / 2 * L;
        corr[j] = !!c;
        cut += vc[j]; fill += vf[j];
      }
      return { vc, vf, corr, cut, fill };
    };
    /** 数える測点の、切土高・盛土高の目安を超える数 */
    const tallyOf = (secs) => {
      const c = { n: 0, cutOver: 0, fillNote: 0, fillOver: 0, fillLim: 0, fillMax: 0, fillOpen: false };
      for (const x of secs) {
        if (x.skip) continue;
        c.n++;
        if (above(x.cutH, XS.CUT_H)) c.cutOver++;
        if (above(x.fillH, XS.FILL_NOTE)) c.fillNote++;
        if (above(x.fillH, XS.FILL_H)) c.fillOver++;
        if (x.fillLim) c.fillLim++;
        if (x.fillH > c.fillMax) { c.fillMax = x.fillH; c.fillOpen = x.fillOpen; }
      }
      return c;
    };
    /**
     * 路面を下げる目安（Ver.1.49。Ver.1.48 までの「釣り合わせ参考」を3つの条件に広げた）：路線全体の路面を一様に dz m 下げて（＝中心を山側へ寄せて切り込む）、
     * 条件を満たす最小の dz を XS.LOW_MAX m までの二分法で探す。路面を下げるほど切土が増え、盛土と盛土高が減るので、差引も盛土高も dz について一方向に変わる。
     * 釣り合わせる（even）で、いま切土の方が多いときは上げる側（dz が負）を探す。いまのままで条件を満たすなら dz＝0。m0：いまの measure の結果
     */
    const lowering = ({ type, v }, m0, measure) => {
      const net = (m) => m.cut - m.fill / opts.C, rise = type === 'even' && net(m0) > 0;
      const ok = type === 'fill' ? (m) => !above(m.tally.fillMax, XS.FILL_NOTE) : type === 'surplus' ? (m) => net(m) >= v : rise ? (m) => net(m) <= 0 : (m) => net(m) >= 0;
      let a = 0, b = 0, mb = m0, reach = ok(m0);
      if (!reach) {
        b = rise ? -XS.LOW_MAX : XS.LOW_MAX;
        mb = measure(b);
        reach = ok(mb);
        if (reach) for (let k = 0; k < XS.LOW_ITER; k++) { const c = (a + b) / 2, mc = measure(c); if (ok(mc)) { b = c; mb = mc; } else a = c; }
      }
      return { type, v, dz: b, reach, cut: mb.cut, fill: mb.fill, vc: mb.v.vc, vf: mb.v.vf, spurs: mb.sp.map((x) => ({ cut: x.cut, fill: x.fill })), tally: mb.tally };
    };
    const want = opts.keys ? new Set(opts.keys) : null;
    const result = [];
    for (const { r, p, hw, B, sbs, pieces, spurs } of plan) {
      if (want && !want.has(r.key)) continue;
      const n = p.dist.length, L = p.dist[n - 1];
      const pieceAt = (d, after) => pieces.find((q) => (after ? d >= q.a - 1e-6 && d < q.b - 1e-6 : d > q.a + 1e-6 && d <= q.b + 1e-6)) || pieces[after ? pieces.length - 1 : 0];
      const curves = curvesOf(p, B);
      // 測点：No.（20m ごと）・終点・推定カーブ・スイッチバック・沢筋の横断（洗い越しの位置）・重複の境・手で足した測点
      //  位置を動かさない測点（No.・終点・SB・重複の境・任意）と、XS.MERGE 以内のほかの測点に寄せる測点（推定カーブ・沢筋の横断。寄せたらカーブの値も合わせる）
      const marks = [], soft = [];
      for (let k = 0; k * XS.PITCH < L - 0.05; k++) marks.push([k * XS.PITCH, `No.${k}`]);
      marks.push([L, '終点']);
      curves.forEach((c, k) => ['bc', 'mc', 'ec'].forEach((f) => soft.push([c[f], `${f.toUpperCase()}${k + 1}`, c, f])));
      sbs.forEach((s) => marks.push([s.d, `SB${s.k + 1}`]));
      drainPlan(p).points.filter((q) => q.type === 'ford').forEach((q, k) => soft.push([q.d, `沢横断${k + 1}`]));
      let prevIn = null;
      for (let i = 0; i < n; i++) {
        const d = p.dist[i], q = pieceAt(d, false), f = frameAt(p, d, q.a, q.b);
        const inE = bandsAt(f.x, f.y).some((b) => b.rank < q.rank && !own(b, q.id, d));
        if (prevIn !== null && inE !== prevIn) marks.push([inE ? p.dist[i - 1] : d, '重複の境']);
        prevIn = inE;
      }
      for (const d of r.extra || []) if (d > 0 && d < L) marks.push([d, '任意']);
      marks.sort((u, v) => u[0] - v[0]);
      const st = [];
      for (const [d, tag] of marks) {
        const last = st[st.length - 1];
        if (last && d - last.d < 0.05) { if (!last.tags.includes(tag)) last.tags.push(tag); continue; }
        st.push({ d, tags: [tag] });
      }
      for (const [d, tag, c, f] of soft.sort((u, v) => u[0] - v[0])) {
        let near = null;
        for (const s of st) if (Math.abs(s.d - d) <= XS.MERGE && (!near || Math.abs(s.d - d) < Math.abs(near.d - d))) near = s;
        if (near) near.tags.push(tag); else st.push(near = { d, tags: [tag] });
        if (c) c[f] = near.d;
      }
      st.sort((u, v) => u.d - v.d);
      const ds = st.map((s) => s.d);
      const items = st.map((s) => {
        const q = pieceAt(s.d, false), q2 = pieceAt(s.d, true), x = prep(frameAt(p, s.d, q.a, q.b), q, s.d, hw);
        return { x, o: q2 !== q && s.d < L - 1e-6 ? prep(frameAt(p, s.d, q2.a, q2.b), q2, s.d, hw) : null };   // o＝折り返しの先の向きの横断（次の区間の土量に使う）
      });
      const corrAt = (d1, d2) => curves.find((c) => c.corr && d1 >= c.bc - 1e-6 && d2 <= c.ec + 1e-6) || null;
      // 踊り場：分岐点の路面高で水平の行き止まり。始点・重複の境・中央・終点で横断
      const spurItems = spurs.map((sp) => {
        const ux = (sp.end[0] - sp.at[0]) / (sp.len || 1), uy = (sp.end[1] - sp.at[1]) / (sp.len || 1);
        const fAt = (t) => ({ x: sp.at[0] + ux * t, y: sp.at[1] + uy * t, road: sp.road, nx: -uy, ny: ux });
        const ts = [0, sp.len / 2, sp.len], inE = (t) => { const f = fAt(t); return bandsAt(f.x, f.y).some((b) => b.rank < sp.rank && !own(b, sp.id, t)); };
        if (inE(0)) for (let t = XS.STEP; t < sp.len; t += XS.STEP) if (!inE(t)) { ts.push(t); break; }   // 分岐点の道の帯から出る所（重複の境）
        const tt = [...new Set(ts.map((t) => Math.round(t * 100) / 100))].sort((a, b) => a - b);
        return { sp, ts: tt, xs: tt.map((t) => prep(fAt(t), sp, t, hw)) };
      });
      /** 路面を dz m 下げたときの全測点の断面と土量（dz＝0 がふだんの計算。路面を下げる目安で dz を変えて呼ぶ） */
      const measure = (dz) => {
        const sec = items.map((it) => cs(it.x, hw, dz)), out = items.map((it) => it.o && cs(it.o, hw, dz));
        const v = volumes(ds, sec, out, corrAt);
        const sp = spurItems.map((u) => { const s2 = u.xs.map((x) => cs(x, hw, dz)); return Object.assign({ sec: s2 }, volumes(u.ts, s2, [], null)); });
        return { sec, v, sp, cut: sp.reduce((t, x) => t + x.cut, v.cut), fill: sp.reduce((t, x) => t + x.fill, v.fill), tally: tallyOf([sec, ...sp.map((x) => x.sec)].flat()) };
      };
      const m0 = measure(0), W = hw + XS.REACH + 1;
      const finish = (s, x, sec, vc, vf, corr) => {
        Object.assign(s, { x: x.f.x, y: x.f.y, ground: gz(x.f.x, x.f.y), road: x.f.road, lim: x.lim }, sec, { vCut: vc, vFill: vf, corr });
        s.type = s.skip ? '重複（数えない）' : kindOf(s, hw);
        if (opts.sections) s.gr = groundAcross(x.f, W);
      };
      st.forEach((s, j) => { s.name = plus(s.d); finish(s, items[j].x, m0.sec[j], m0.v.vc[j], m0.v.vf[j], m0.v.corr[j]); });
      const spurOut = spurItems.map((u, k) => {
        const m = m0.sp[k], sst = u.ts.map((t, j) => { const s = { d: t, name: `SB${u.sp.no} 踊り場 +${t.toFixed(1)}`, tags: ['踊り場'] }; finish(s, u.xs[j], m.sec[j], m.vc[j], m.vf[j], false); return s; });
        return { no: u.sp.no, len: u.sp.len, d: u.sp.d, stations: sst, cut: m.cut, fill: m.fill };
      });
      const low = opts.goal ? lowering(opts.goal, m0, measure) : null;
      result.push({ key: r.key, length: L, width: r.width, xsW: opts.sections ? W : null, stations: st, spurs: spurOut, curves, cut: m0.cut, fill: m0.fill, tally: m0.tally, low });
    }
    return result;
  }

  /* ------------------------------------------------------------------ *
   * 排水施設（洗い越し・横断溝）の推奨位置（フェーズ4）
   * ------------------------------------------------------------------ */
  /**
   * 横断溝の間隔の目安 m（Ver.1.15 で兵庫県資料に合わせて改定）。国の指針（第2-3(1)）・仕様書（第6条6(1)）・兵庫県森林作業道作設指針は
   * 「縦断勾配・区間延長・集水区域を考慮し、路面水がまとまった流量とならない間隔」とするだけで数値を示さない。
   * 兵庫県「森林作業道開設の手引き」（H28.3）P41 が例示する静岡県 作業道・作業路開設基準の横断排水工の間隔
   * （縦断勾配 0〜9%：20m、10〜14%：15m、15%以上：10m）を使う。侵食されやすい土質（マサ土・火山灰土など。兵庫県指針 第4 で
   * 「降雨による土砂流出量が多く横断溝が埋まりやすい」とされる）では一段きびしい間隔にする（20→15m、15→10m）。
   */
  const DRAIN_STEPS = [20, 15, 10];
  function drainSpacing(gDeg, soil) {
    const pct = Math.tan(gDeg * RAD) * 100;
    const k = (pct < 10 ? 0 : pct < 15 ? 1 : 2) + (soil === 'soft' ? 1 : 0);
    return DRAIN_STEPS[Math.min(2, k)];
  }
  const DRAIN_TYPE = {
    ford: '洗い越し（沢・水みちの横断）',
    fordpre: '横断溝（沢の手前・路面水を沢に入れない）',
    curve: '横断溝（カーブの上側の入口手前）',
    ridge: '横断溝（尾根部・安定した排水先）',
    sag: '横断溝（縦断の凹部・水の集まる所）',
    junction: '横断溝（起点の接続部の手前）',
    end: '横断溝（終点の手前）',
    interval: '横断溝（流下距離の区切り）',
  };

  /**
   * 路線の縦断プロファイル（evaluate の profile）から、排水施設の推奨位置を求める。
   *  1) 洗い越し：沢筋・水みちを横断する区間ごとに、集水の最も強い所（指針 第2-3(4)・仕様書 第6条6(4)）
   *  2) 横断溝：ヘアピン・スイッチバックの上側の入口手前（指針 第2-3(7)・仕様書 第4条9・解説 P23③）
   *  3) 横断溝：縦断の凹部（下り→上りに変わる所。路面水が集まり滞水しやすい：解説 P20②）
   *  4) 横断溝：下って終わる端（起点の接続部・終点）の手前（取付口付近は洗掘されやすい：解説 P17③）
   *  5) 横断溝：尾根部（地形の凸部）を横切る所。安定した尾根で排水する（兵庫県 手引き P14・P28「尾根と谷で排水」「排水先は安定した尾根部」）
   *  6) 横断溝：沢（洗い越し）へ下って入る手前 10m。路面水・濁水を沢へ直接入れない（指針 第1-2(4)②・兵庫県 手引き P16）
   *  7) 横断溝：上記と峠（縦断の凸部）で区切った下り区間が、間隔の目安より長ければ等分して追加（分散排水：指針 第2-3(1)(2)）
   * @param p      profile { dist, x, y, road, grade, stream, convex, sbDist }
   * @param opts   { soil: 'normal'|'soft' }
   * @returns { points: [{ d, x, y, type, label, ang }], counts, flat }  ang＝路線の向き（rad。横断溝の記号用）
   */
  function drainPlan(p, opts = {}) {
    const n = p.dist.length, ds = p.dist, road = p.road, grade = p.grade;
    const empty = { points: [], counts: { ford: 0, cross: 0 }, flat: 0 };
    if (n < 3) return empty;
    const total = ds[n - 1], step = total / (n - 1) || 1;
    const soil = opts.soil === 'soft' ? 'soft' : 'normal';
    const at = (d) => nearestIndex(ds, d);    // 距離 d に最も近いサンプル番号
    const fixed = [];                         // [i, type]
    // 山（値が閾値以上の区間ごとの最大の所）を拾い、gap m 以内の山は高い方の1か所にまとめる
    const peaks = (v, thr, gap) => {
      const out = [];
      for (let i = 0; i < n; i++) {
        if (!(v[i] >= thr)) continue;
        let j = i, best = i;
        while (j + 1 < n && v[j + 1] >= thr) { j++; if (v[j] > v[best]) best = j; }
        const last = out[out.length - 1];
        if (last !== undefined && ds[best] - ds[last] < gap) { if (v[best] > v[last]) out[out.length - 1] = best; } else out.push(best);
        i = j;
      }
      return out;
    };
    // 1) 洗い越し（15m 以内は同じ沢の分かれ筋として1か所）
    const fords = peaks(p.stream, STREAM_FORD, 15);
    for (const i of fords) fixed.push([i, 'ford']);
    // 2) カーブの上側の入口手前：ヘアピン（30m で 135°以上曲がる区間）とスイッチバック（分岐点の前後 8m）
    const head = headings(p.x, p.y, Math.max(1, Math.round(5 / step))), dh = (i) => turnAt(head, i);
    const curves = [];
    const sbIdx = Array.from(p.sbDist || [], (d) => at(d));
    const nearSb = (i) => sbIdx.some((k) => Math.abs(k - i) * step <= 15);
    const win = Math.max(2, Math.round(30 / step));
    for (let i = 0; i < n - win - 1;) {
      let s = 0;
      for (let j = i; j < i + win; j++) s += dh(j);
      if (Math.abs(s) >= 135 * RAD && !nearSb(i + (win >> 1))) {
        // 曲がりの中心付近だけを曲線部とする（向きの変化の 15%〜85% の範囲）
        let c = 0, a = i, b = i + win;
        for (let j = i; j < i + win; j++) { c += dh(j); if (Math.abs(c) < 0.15 * Math.abs(s)) a = j + 1; if (Math.abs(c) <= 0.85 * Math.abs(s)) b = j + 1; }
        curves.push([a, b]); i += win;
      } else i++;
    }
    for (const k of sbIdx) curves.push([Math.max(0, k - Math.round(8 / step)), Math.min(n - 1, k + Math.round(8 / step))]);
    const off = Math.max(1, Math.round(3 / step));
    for (const [a, b] of curves) {
      if (Math.abs(road[a] - road[b]) < 0.2) continue;  // ほぼ水平のカーブは水が流れ込まない
      fixed.push(road[a] > road[b] ? [Math.max(0, a - off), 'curve'] : [Math.min(n - 1, b + off), 'curve']);
    }
    // 3) 凹部・凸部：縦断勾配の符号の変わり目（±0.3°以内はどちらでもない）。前後とも 6m 以上・高低差 0.2m 以上のものだけ
    const sg = new Int8Array(n);
    let last = 0;
    for (let i = 0; i < n; i++) { if (grade[i] > 0.3) last = 1; else if (grade[i] < -0.3) last = -1; sg[i] = last; }
    const runs = [];                           // 同じ向きの区間 [i0, i1, sign]
    for (let i = 0; i < n;) { let j = i; while (j + 1 < n && sg[j + 1] === sg[i]) j++; runs.push([i, j, sg[i]]); i = j + 1; }
    const crests = [];
    for (let k = 0; k + 1 < runs.length; k++) {
      const A = runs[k], B = runs[k + 1];
      if (!A[2] || !B[2] || (ds[A[1]] - ds[A[0]]) < 6 || (ds[B[1]] - ds[B[0]]) < 6) continue;
      const i = B[0];
      if (A[2] < 0 && B[2] > 0 && road[A[0]] - road[i] >= 0.2 && road[B[1]] - road[i] >= 0.2) fixed.push([i, 'sag']);
      if (A[2] > 0 && B[2] < 0) crests.push(i);
    }
    // 4) 下って終わる端の手前 5m（起点＝既設の道・親の路線への接続部。終点も水を道の外へ出す）
    const e5 = Math.max(1, Math.round(5 / step)), e15 = Math.max(2, Math.round(15 / step));
    if (n > e15 + 1) {
      if (road[e15] - road[0] >= 15 * Math.tan(2 * RAD)) fixed.push([e5, 'junction']);
      if (road[n - 1 - e15] - road[n - 1] >= 15 * Math.tan(2 * RAD)) fixed.push([n - 1 - e5, 'end']);
    }
    // 5) 尾根部：地形の凸部（周り 8m より 0.5m 以上高い）の頂を横切る所。路面がそこへ下ってくる（前後 15m のどちらかが 0.2m 以上高い）ものだけ
    const cv = p.convex, r15 = Math.max(1, Math.round(15 / step)), r10 = Math.max(1, Math.round(10 / step));
    if (cv) {
      for (const i of peaks(cv, 0.5, 20)) {   // 20m 以内の凸部は同じ尾根
        const up = Math.max(road[Math.max(0, i - r15)], road[Math.min(n - 1, i + r15)]) - road[i];
        if (up >= 0.2 && !(p.stream[i] >= STREAM_FORD)) fixed.push([i, 'ridge']);
      }
    }
    // 6) 沢の手前：洗い越しへ下って入る側の 10m 手前
    for (const k of fords) {
      if (k - r10 >= 0 && road[k - r10] - road[k] >= 0.3) fixed.push([k - r10, 'fordpre']);
      if (k + r10 <= n - 1 && road[k + r10] - road[k] >= 0.3) fixed.push([k + r10, 'fordpre']);
    }
    // 近い点はまとめる（優先：洗い越し＞カーブ＞沢の手前＞凹部＞尾根部＞接続部）
    const PRI = { ford: 0, curve: 1, fordpre: 2, sag: 3, ridge: 4, junction: 5, end: 5, interval: 6 };
    fixed.sort((a, b) => PRI[a[1]] - PRI[b[1]]);
    const pts = [];
    const near = (i, m) => pts.some((q) => Math.abs(ds[q[0]] - ds[i]) < m);
    for (const f of fixed) if (!near(f[0], 8)) pts.push(f);   // 8m 以内の点は優先の高い方にまとめる
    // 7) 流下距離の区切り：排水点・峠・端で区切った区間が間隔の目安より長ければ等分して追加。平均勾配 1°未満（ほぼ水平）は水が流れにくいので除く
    const cuts = Array.from(new Set([0, n - 1].concat(pts.map((q) => q[0]), crests))).sort((a, b) => a - b);
    for (let k = 0; k + 1 < cuts.length; k++) {
      const a = cuts[k], b = cuts[k + 1], L = ds[b] - ds[a];
      if (L <= 0) continue;
      const g = Math.atan(Math.abs(road[b] - road[a]) / L) * DEG;
      if (g < 1) continue;
      const m = Math.ceil(L / drainSpacing(g, soil)) - 1;
      for (let t = 1; t <= m; t++) { const i = at(ds[a] + L * t / (m + 1)); if (!near(i, 6)) pts.push([i, 'interval']); }
    }
    // 長い平坦区間（縦断勾配 1°未満が 40m 以上続く）：波形勾配で分散排水できず、滞水しやすい（指針 第1-2(2)・第2-3）
    let flat = 0;
    for (let i = 0; i < n;) {
      let j = i;
      while (j + 1 < n && Math.abs(grade[j + 1]) < 1 && Math.abs(grade[i]) < 1) j++;
      if (Math.abs(grade[i]) < 1 && ds[j] - ds[i] >= 40) flat += ds[j] - ds[i];
      i = j + 1;
    }
    pts.sort((a, b) => a[0] - b[0]);
    const points = pts.map(([i, type]) => ({ d: ds[i], x: p.x[i], y: p.y[i], type, label: DRAIN_TYPE[type], ang: head[i] }));
    const ford = points.filter((q) => q.type === 'ford').length;
    const by = {};
    for (const q of points) by[q.type] = (by[q.type] || 0) + 1;
    return { points, counts: { ford, cross: points.length - ford, by }, flat, soil };
  }

  /* ------------------------------------------------------------------ *
   * 支線網の自動提案：斜面長間隔の目安ライン（フェーズ3。Ver.1.19 で作り方を全面的に見直し、Ver.1.21 で等高線に沿わせた）
   * ------------------------------------------------------------------ */
  const GUIDE_LAM = 0.7;    // 等高線方向に進むときのコストの倍率（斜面に沿った距離が等高線に沿って帯状に広がる）
  const GUIDE_PIECE = 5;    // 支線（自動）にする目安ラインの1区切りの長さの上限（×間隔）
  const GUIDE_TOL = 0.25;  // 登る（下る）向きだけの道のりで、通ってきた最も高い（低い）所から許す逆向きの高さ（m。微地形の凸凹）
  const GUIDE_SNAP = 0.25;  // 目安ラインを等勾配へ寄せるときに動かせる距離の上限（×間隔）
  const GUIDE_SMOOTH = 25;  // 寄せる先の高さを決めるときに均す道のり（m。前後それぞれ）
  /**
   * 半径 R セルの正方形の中の最大値（sign=-1 で最小値。NaN は数えない）。分離型（横→縦）。
   * 幅 K=2R+1 ごとに区切り、区切りの頭から・末尾からの累積の最大を作って、窓の最大をその2つから求める（半径によらず速い）
   */
  function runMax(src, w, h, R, sign) {
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h), K = 2 * R + 1;
    const pass = (a, b, n, m, ls, is, B) => {
      const len = n + 2 * R, g = new Float32Array(len * B), s = new Float32Array(len * B);   // 両端に R ずつ空き（-Infinity）
      for (let l0 = 0; l0 < m; l0 += B) {
        const nb = Math.min(B, m - l0);
        for (let i = 0; i < len; i++) {
          const j = i - R, inside = j >= 0 && j < n, head = i % K === 0;
          for (let k = 0; k < nb; k++) {
            let v = inside ? a[(l0 + k) * ls + j * is] * sign : -Infinity;
            if (v !== v) v = -Infinity;
            s[i * B + k] = v;
            g[i * B + k] = head ? v : Math.max(g[(i - 1) * B + k], v);
          }
        }
        for (let i = len - 2; i >= 0; i--) {
          if (i % K === K - 1) continue;
          for (let k = 0; k < nb; k++) { const q = i * B + k; if (s[q + B] > s[q]) s[q] = s[q + B]; }
        }
        for (let j = 0; j < n; j++) for (let k = 0; k < nb; k++) b[(l0 + k) * ls + j * is] = Math.max(s[j * B + k], g[(j + 2 * R) * B + k]) * sign;
      }
    };
    pass(src, tmp, w, h, w, 1, 1);
    pass(tmp, out, h, w, 1, w, BLOCK);
    return out;
  }

  /**
   * 斜面に沿った距離（Dijkstra）。out に種のセルの初期値を入れ、それ以外は Infinity にして呼ぶ。
   *  dir=+1：登る向きだけ（道のりの最も高い所から GUIDE_TOL より下らない）、dir=-1：下る向きだけ、dir=0：向きを問わない
   *  1歩のコスト：最大傾斜方向の成分は斜面長、等高線方向の成分は lam 倍（lam=1 なら地表に沿った距離そのもの）
   *  block[q] のセルには入らない（渓流など）
   *  org を渡すと、各セルへ「たどってきた種の org の値」を写す（目安ラインの、境の高さ）。src も同じく写す（目安ラインの、測り始めた道の番号）
   */
  function slopeDist(W, out, seeds, dir, lam, block, org, src) {
    const { w, h, res, z, gx, gy } = W, N = w * h;
    const done = new Uint8Array(N), peak = dir ? new Float32Array(N) : null;
    const heap = new Heap(1 << 16);
    for (const q of seeds) { heap.push(out[q], q); if (peak) peak[q] = z[q]; }
    const DC = [1, 1, 0, -1, -1, -1, 0, 1], DR = [0, -1, -1, -1, 0, 1, 1, 1], lam2 = lam * lam;
    while (heap.n) {
      const q = heap.pop();
      if (done[q]) continue;
      done[q] = 1;
      const c = q % w, r = (q / w) | 0, z1 = z[q], d1 = out[q], g1 = Math.hypot(gx[q], gy[q]);
      for (let d = 0; d < 8; d++) {
        const c2 = c + DC[d], r2 = r + DR[d];
        if (c2 < 0 || r2 < 0 || c2 >= w || r2 >= h) continue;
        const q2 = r2 * w + c2, z2 = z[q2];
        if (done[q2] || z2 !== z2 || (block && block[q2])) continue;
        if (dir > 0 ? z2 < peak[q] - GUIDE_TOL : dir < 0 ? z2 > peak[q] + GUIDE_TOL : false) continue;
        const L = (d & 1 ? Math.SQRT2 : 1) * res, dz = z2 - z1;
        let cost;
        if (lam >= 1) cost = Math.hypot(L, dz);
        else {
          const g = 0.5 * (g1 + Math.hypot(gx[q2], gy[q2]));
          const f = g > 0.02 ? Math.min(L, Math.abs(dz) / g) : L;   // 水平の歩幅のうち最大傾斜方向の成分
          cost = Math.sqrt(f * f + dz * dz + lam2 * (L * L - f * f));
        }
        const nd = d1 + cost;
        if (nd < out[q2]) {
          out[q2] = nd;
          if (org) org[q2] = org[q];
          if (src) src[q2] = src[q];
          if (peak) peak[q2] = dir > 0 ? Math.max(peak[q], z2) : Math.min(peak[q], z2);
          heap.push(nd, q2);
        }
      }
    }
  }

  /** 窓 W の地盤高（双一次補間。範囲外は NaN） */
  function windowZ(W, x, y) {
    const { w, h, res, z } = W, fc = (x - W.ox) / res, fr = (W.oy - y) / res, c0 = Math.floor(fc), r0 = Math.floor(fr);
    if (c0 < 0 || r0 < 0 || c0 + 1 >= w || r0 + 1 >= h) return NaN;
    const tx = fc - c0, ty = fr - r0, q = r0 * w + c0;
    return (z[q] * (1 - tx) + z[q + 1] * tx) * (1 - ty) + (z[q + w] * (1 - tx) + z[q + w + 1] * tx) * ty;
  }
  /**
   * 目安ラインのうち、20m あたりの勾配が tg（上限勾配の tan）を超える長さ（m）。道にできない急なラインの物差し
   * （Ver.1.21。テストで確かめる値。ラインを 20m ずつに区切り、両端の高さの差で測る。10m 未満の端は数えない）
   */
  function steepLength(W, lines, tg) {
    let L = 0;
    for (const pts of lines) {
      const P = densifyPts(pts, 2);
      for (let i = 0, j = 0, s = 0; i < P.length - 1; i = j, s = 0) {
        for (j = i; j < P.length - 1 && s < 20; j++) s += Math.hypot(P[j + 1][0] - P[j][0], P[j + 1][1] - P[j][1]);
        const dz = Math.abs(windowZ(W, P[j][0], P[j][1]) - windowZ(W, P[i][0], P[i][1]));
        if (s >= 10 && dz > tg * s) L += s;
      }
    }
    return L;
  }
  /**
   * 目安ラインを等勾配へ寄せる（guideLines の最後の仕上げ）。ラインに沿った地盤の高さを前後 GUIDE_SMOOTH m で均し、
   * 隣の点との勾配が tg（標準勾配の tan）以内になるよう前後から抑えた高さを「寄せる先」とし、各点を最大傾斜の向きに
   * 動かす（3回。元の位置から maxShift m まで）。小さな尾根・谷を横切って上り下りする凸凹がなくなり、ラインが
   * 等高線に沿う（道にできる勾配になる）。sgx・sgy は均した地形の勾配（東・北向き）
   * @returns 約 2m おきの点列
   */
  function snapToGrade(W, sgx, sgy, pts, tg, maxShift) {
    const { w, h, res } = W, zAt = (x, y) => windowZ(W, x, y);
    const P0 = densifyPts(pts, 2), n = P0.length, Pn = P0.map((p) => p.slice()), zs = new Float64Array(n), s = new Float64Array(n), zt = new Float64Array(n);
    for (let it = 0; it < 3; it++) {
      for (let i = 0; i < n; i++) {
        zs[i] = zAt(Pn[i][0], Pn[i][1]);
        if (i) s[i] = s[i - 1] + Math.hypot(Pn[i][0] - Pn[i - 1][0], Pn[i][1] - Pn[i - 1][1]);
      }
      // 前後 GUIDE_SMOOTH m の平均（尺取り）
      for (let i = 0, j0 = 0, j1 = 0, sum = 0, m = 0; i < n; i++) {
        while (j1 < n && s[j1] - s[i] <= GUIDE_SMOOTH) { if (zs[j1] === zs[j1]) { sum += zs[j1]; m++; } j1++; }
        while (s[i] - s[j0] > GUIDE_SMOOTH) { if (zs[j0] === zs[j0]) { sum -= zs[j0]; m--; } j0++; }
        zt[i] = m ? sum / m : zs[i];
      }
      for (let i = 1; i < n; i++) { const d = tg * (s[i] - s[i - 1]); zt[i] = clamp(zt[i], zt[i - 1] - d, zt[i - 1] + d); }
      for (let i = n - 2; i >= 0; i--) { const d = tg * (s[i + 1] - s[i]); zt[i] = clamp(zt[i], zt[i + 1] - d, zt[i + 1] + d); }
      for (let i = 0; i < n; i++) {
        if (zs[i] !== zs[i] || zt[i] !== zt[i]) continue;
        const c = Math.round((Pn[i][0] - W.ox) / res), r = Math.round((W.oy - Pn[i][1]) / res);
        if (c < 0 || r < 0 || c >= w || r >= h) continue;
        const gx = sgx[r * w + c], gy = sgy[r * w + c], G2 = gx * gx + gy * gy;
        if (G2 < 0.0025) continue;   // ほぼ平ら（勾配 0.05 未満）は動かさない
        const sh = (zt[i] - zs[i]) / G2;   // 最大傾斜の向き (gx, gy)/G に (zt−zs)/G だけ
        let dx = Pn[i][0] + sh * gx - P0[i][0], dy = Pn[i][1] + sh * gy - P0[i][1];
        const dd = Math.hypot(dx, dy);
        if (dd > maxShift) { dx *= maxShift / dd; dy *= maxShift / dd; }
        Pn[i][0] = P0[i][0] + dx; Pn[i][1] = P0[i][1] + dy;
      }
    }
    return Pn;
  }

  /**
   * 対象エリア内に「斜面長」で spacing 以下の間隔の、等高線に沿った目安ラインを引く。基線は道（既設路網・幹線・支線）。
   * 各セルについて、下の境からの斜面長 D と上の境までの斜面長 U を「斜面に沿った最短の道のり」で測る（slopeDist）：
   *  - 境は道（中心線からの距離が初期値）と、道のない側の仮の境＝谷底・尾根。仮の境は 間隔/2 外にある道とみなす
   *    （初期値 S/2）ので、いちばん端のラインは谷底・尾根から 間隔/2 の所に来る。
   *    谷底＝半径10m の最低点と、流れの勾配（半径5m で均した地形の勾配）が道の標準勾配以下の渓流。尾根＝半径10m の最高点。
   *    斜面をまっすぐ下る急な沢は谷底にしない（Ver.1.21）：境からの距離は等高線の方向に測られるので、急な沢を境にすると
   *    沢と平行に斜面を下る（道にできない急な）ラインになっていた。急な沢も越えない（境と境の間を分ける）ことは変わらない。
   *  - D は登る向きだけ、U は下る向きだけの道のり（尾根を越えて反対側の斜面へは回り込まない）。渓流は越えない。
   *  - 1歩のコストは、最大傾斜方向の成分を斜面長、等高線方向の成分を GUIDE_LAM（0.7）倍で数える。距離が等高線に沿って
   *    帯状に広がるので、道の端より横の斜面や尾根の張り出しにも値が届く。最短の道のりは「複数の境からの距離の小さい方」
   *    なので、境目でも値が飛ばない（Ver.1.18 までの、最大傾斜線を1本ずつたどる方式は、尾根で値が飛んでラインが途切れた）。
   * ラインの置き方：
   *  - 上下に境がある所は、境の間を、間隔が spacing を超えない最少の本数で等分する。T=D+U が n×spacing を超えた直後の
   *    0.15×spacing の間は、本数が変わる所で線が飛ばないよう、分割数を n→n+1 へ連続に増やす。
   *    分け方は2通り：斜面長の比 D/T と、高さの比（境の高さ zLow・zHigh の間のどこにあるか）。高さの比の等値線は等高線
   *    そのものだが、道どうしに挟まれた斜面では道の向きに沿わない。そこで斜面長の比で引いたラインの勾配が標準勾配を
   *    超える所だけ、上限勾配にかけて高さの比へ寄せる（Ver.1.21）。境の高さは、仮の境は 間隔/2 を地域の傾斜で高さに直して
   *    ずらす。
   *  - 片側にしか境がない所（谷底や尾根が範囲の外にある斜面）は、その境から間隔ごと（Ver.1.21。それまでは引かなかった）。
   *  - 最後に、各ラインを等勾配へ寄せる（snapToGrade）：ラインに沿った高さを前後 GUIDE_SMOOTH（25m）で均し、勾配を
   *    標準勾配以内に抑えた高さへ、最大傾斜の向きに最大 GUIDE_SNAP×間隔 だけ動かす（小さな尾根・谷を横切る凸凹を除く）。
   *  道に横から近づく部分（水平 max(6m, 0.3×spacing) 以内）・道から 間隔/2 未満の所・短い切れ端（max(20m, spacing) 未満）は除く。
   * 物差し（Ver.1.21）：目安ラインのうち、20m あたりの勾配が縦断勾配の上限（14°）を超える長さの割合（道にできない所）と、
   *  「道から遠い場所」の割合（coverage）。前者は Ver.1.19〜1.20 のサンプル 31%・ほかの7地形 19〜52% → Ver.1.21 で 1〜7%。
   * @param opts {spacing, targets:[{rings}], site 事業エリア（ラインは境界から buffer m 内側だけに引く）, roads:[[[x,y],...]], params}
   * @returns {ok, spacing, lines:[{level, z, pts, length, near 沢接近の区間, pieces 支線（自動）にする区切り}], total, nearTotal,
   *   areaHa, gridRes, steepLen 上限勾配を超える長さ（物差し）, used 基線として使った道の番号}
   */
  function guideLines(A, opts) {
    const S = clamp(opts.spacing || 30, 10, 200);
    const P = mergeParams(opts.params);
    const targets = opts.targets || [];
    if (!targets.length) return { ok: false, reason: 'noTarget' };
    if (!(opts.roads || []).length) return { ok: false, reason: 'noRoads' };
    const { W, inT, nT } = targetWindow(A, targets, P, opts.site);
    if (!nT) return { ok: false, reason: 'outside' };
    const { w, h, res, z, acc } = W, N = w * h;
    // 境界から離す範囲には引かない（路線を通せないため。面積 nT には数える）
    if (opts.site && opts.site.buffer > 0) for (let q = 0; q < N; q++) if (inT[q] && siteDepth(opts.site, ...W.cellXY(q)) < opts.site.buffer) inT[q] = 0;
    // 道のセル（路面は平らなので、道の中心線から片側3m を道とみなし、中心線からの距離を初期値にする）。
    // rid＝いちばん近い道の番号（opts.roads の順）。斜面長と一緒に写し、対象エリアの斜面長を測り始めた道＝基線として使った道を返す
    const road = new Uint8Array(N), D = new Float32Array(N).fill(Infinity), cut = new Uint8Array(N), rid = new Int32Array(N).fill(-1);
    const nearD = Math.max(6, 0.3 * S);
    for (const [k, line] of opts.roads.entries()) {
      for (let i = 0; i + 1 < line.length; i++) {
        forCellsNearSeg(W, line[i], line[i + 1], Math.max(3, res * 0.75), (q, e) => { road[q] = 1; if (e < D[q]) { D[q] = e; rid[q] = k; } });
        forCellsNearSeg(W, line[i], line[i + 1], nearD, (q) => { cut[q] = 1; });
      }
    }
    // 谷底・尾根（道のない側の仮の境）：谷底は半径 10m で最も低い所と、流れの勾配が道の標準勾配以下の渓流（斜面を下る急な
    // 沢は境にしない）。尾根は半径 10m で最も高い所。道の代わりに、斜面から 間隔/2 外にある仮の道とみなす（初期値 S/2）
    const stream = new Uint8Array(N), seedD = [], seedU = [];
    const R = Math.max(1, Math.round(10 / res)), zmax = runMax(z, w, h, R, 1), zmin = runMax(z, w, h, R, -1);
    const rg = Math.max(1, Math.round(5 / res)), bgx = boxBlur(W.gx, w, h, rg), bgy = boxBlur(W.gy, w, h, rg);
    const tStd = Math.tan(P.gradeStd * Math.PI / 180), tMax = Math.tan(P.gradeMax * Math.PI / 180);
    for (let q = 0; q < N; q++) {
      const zq = z[q];
      if (zq !== zq) continue;
      if (acc[q] >= BRANCH_A) stream[q] = 1;
      if (road[q]) { seedD.push(q); continue; }
      if ((stream[q] && Math.hypot(bgx[q], bgy[q]) <= tStd) || zq <= zmin[q]) { D[q] = S / 2; seedD.push(q); }
      if (zq >= zmax[q]) seedU.push(q);
    }
    // 地域の傾斜（sin。半径 15m で均す）：仮の境の 間隔/2 を高さに直す・片側だけの所の高さの比に使う
    const sn = new Float32Array(N);
    for (let q = 0; q < N; q++) { const g = Math.hypot(W.gx[q], W.gy[q]); sn[q] = g / Math.sqrt(1 + g * g); }
    const sinR = boxBlur(sn, w, h, Math.max(1, Math.round(15 / res)));
    // 1) 下の境（道・谷底）からの斜面長 D と、上の境（道・尾根）までの斜面長 U。どちらも「近い方の境」までの最短なので、
    //    境が切り替わる所（尾根の張り出し・道の端の先など）でも値が飛ばない。zLow・zHigh はたどってきた境の高さ
    const U = new Float32Array(N).fill(Infinity), zLow = new Float32Array(N), zHigh = new Float32Array(N);
    for (const q of seedD) if (road[q]) U[q] = D[q];
    for (const q of seedU) U[q] = S / 2;
    const roadCells = seedD.filter((q) => road[q]), seedsU = roadCells.concat(seedU);
    for (const q of seedD) zLow[q] = z[q] - D[q] * sinR[q];
    for (const q of seedsU) zHigh[q] = z[q] + U[q] * sinR[q];
    const ridD = rid.slice(), ridU = rid.slice();   // 谷底・尾根（仮の境）は -1 のまま
    slopeDist(W, D, seedD, 1, GUIDE_LAM, stream, zLow, ridD);
    slopeDist(W, U, seedsU, -1, GUIDE_LAM, stream, zHigh, ridU);
    const usedSet = new Set();
    for (let q = 0; q < N; q++) {
      if (!inT[q]) continue;
      if (D[q] < Infinity && ridD[q] >= 0) usedSet.add(ridD[q]);
      if (U[q] < Infinity && ridU[q] >= 0) usedSet.add(ridU[q]);
    }
    // 2) 段の番号 V（整数の所が目安ライン）。上下に境がある所は 斜面長の比 V と 高さの比 Vz、片側だけの所はその境から間隔ごと
    const V = new Float32Array(N).fill(NaN), Vz = new Float32Array(N).fill(NaN), half = S / 2, BETA = 0.15;
    for (let q = 0; q < N; q++) {
      if (!inT[q]) continue;
      const d = D[q], u = U[q], hasD = d < Infinity, hasU = u < Infinity;
      if (!hasD && !hasU) continue;
      if (u < half || d < half) cut[q] = 1;
      const s1 = Math.max(0.05, sinR[q]);
      if (hasD && hasU) {
        const T = d + u, n = Math.floor(T / S), ne = n + clamp((T - n * S) / (BETA * S), 0, 1), dz = zHigh[q] - zLow[q];
        V[q] = T > 0 ? d * ne / T : 0;
        Vz[q] = dz > 0.5 ? ne * clamp((z[q] - zLow[q]) / dz, 0, 1) : V[q];
      } else if (hasD) {
        V[q] = d / S; Vz[q] = (z[q] - zLow[q]) / s1 / S;
      } else {
        V[q] = -u / S; Vz[q] = -(zHigh[q] - z[q]) / s1 / S;   // 上の境から下へ数える（負の段）
      }
    }
    // 斜面長の比で引いたラインの勾配（V の等値線の向きの地形の勾配）が標準勾配を超える所だけ、上限勾配にかけて高さの比へ寄せる
    {
      const Vb = boxBlur(V, w, h, Math.max(1, Math.round(2 / res))), wt = new Float32Array(N);
      for (let r = 1; r < h - 1; r++) {
        for (let c = 1; c < w - 1; c++) {
          const q = r * w + c, vx = Vb[q + 1] - Vb[q - 1], vy = Vb[q - w] - Vb[q + w], vg = Math.hypot(vx, vy);   // x 東・y 北
          if (V[q] !== V[q] || !(vg > 1e-6)) continue;
          const gr = Math.abs(W.gx[q] * -vy + W.gy[q] * vx) / vg;
          wt[q] = clamp((gr - tStd) / (tMax - tStd), 0, 1);
        }
      }
      const ws = boxBlur(wt, w, h, Math.max(1, Math.round(half / res)));
      for (let q = 0; q < N; q++) if (V[q] === V[q]) V[q] += ws[q] * (Vz[q] - V[q]);
    }
    // 3) 等値線。V を少し均して（半径 約 0.12×間隔）、本数が変わる所の小さな段差をなだらかにする。
    //    それでも大きく不連続な所（道から届く斜面と届かない斜面の境など）は線を引かない：均す前の V で段差（隣のセルとの差が
    //    なだらかな変化ではあり得ない大きさ）を見つけ、その周り（均す半径＋1セル）を「線を引かない所」にする
    //    （均すと段差が急な坂に化けて、段差に沿って何本もの線が束になって走るため）
    const rb = Math.max(1, Math.round(0.12 * S / res));
    const Vs = boxBlur(V, w, h, rb);
    const thr = Math.max(0.5, 6 * res / S), jumpM = new Float32Array(N);
    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) {
        const q = r * w + c, v = V[q];
        if (v !== v) continue;
        if (c + 1 < w && Math.abs(V[q + 1] - v) > thr) jumpM[q] = jumpM[q + 1] = 1;
        if (r + 1 < h && Math.abs(V[q + w] - v) > thr) jumpM[q] = jumpM[q + w] = 1;
      }
    }
    const jumpD = boxBlur(jumpM, w, h, rb + 1);
    for (let q = 0; q < N; q++) if (jumpD[q] > 0) Vs[q] = NaN;
    const polys = isoPolylines(Vs, w, h, 1, (4 * res + 0.15 * S) / S, -Infinity, Infinity).filter((pl) => pl.k !== 0);   // 段 0 は境そのもの
    // 4) world 座標へ。道に近い部分で切り、短い切れ端を除き、間引いて滑らかに
    const minLen = Math.max(20, S);
    const toXY = ([cc, rr]) => [W.ox + cc * res, W.oy - rr * res];
    const cellOf = (p) => Math.min(h - 1, Math.round(p[1])) * w + Math.min(w - 1, Math.round(p[0]));
    const lines = [];
    for (const pl of polys) {
      let cur = [], zs = 0;
      const flush = () => {
        if (cur.length > 1 && polyLength(cur) >= 4 * res) {
          const sm = chaikin(simplifyDP(cur, res * 0.8), 2);
          lines.push({ level: pl.k, z: zs / cur.length, pts: sm, length: polyLength(sm) });
        }
        cur = []; zs = 0;
      };
      for (const p of pl.pts) {
        const q = cellOf(p);
        if (cut[q]) flush(); else { cur.push(toXY(p)); zs += z[q]; }
      }
      flush();
    }
    // 同じ段の切れ端どうしで、端が近い（max(8m, 0.3×間隔) 以内）ものはつなぐ
    const gap = Math.max(8, 0.3 * S);
    const dEnd = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
    for (let merged = true; merged;) {
      merged = false;
      for (let i = 0; i < lines.length && !merged; i++) {
        for (let j = i + 1; j < lines.length && !merged; j++) {
          const A1 = lines[i], B1 = lines[j];
          if (A1.level !== B1.level) continue;
          const a0 = A1.pts[0], a1 = A1.pts[A1.pts.length - 1], b0 = B1.pts[0], b1 = B1.pts[B1.pts.length - 1];
          let pts = null;
          if (dEnd(a1, b0) <= gap) pts = A1.pts.concat(B1.pts);
          else if (dEnd(a1, b1) <= gap) pts = A1.pts.concat(B1.pts.slice().reverse());
          else if (dEnd(a0, b1) <= gap) pts = B1.pts.concat(A1.pts);
          else if (dEnd(a0, b0) <= gap) pts = A1.pts.slice().reverse().concat(B1.pts);
          if (pts) {
            const L = polyLength(pts);
            lines[i] = { level: A1.level, z: (A1.z * A1.length + B1.z * B1.length) / (A1.length + B1.length), pts, length: L };
            lines.splice(j, 1); merged = true;
          }
        }
      }
    }
    // 4') 等勾配へ寄せる（勾配は半径 3m で均した地形のもの）。寄せた後も、道に近い所・エリアの外で切る
    const rs = Math.max(1, Math.round(3 / res)), sgx = boxBlur(W.gx, w, h, rs), sgy = boxBlur(W.gy, w, h, rs), snapped = [];
    for (const l of lines) {
      let cur = [];
      const flush = () => {
        if (cur.length > 1) {
          const sm = chaikin(simplifyDP(cur, res * 0.8), 2), L = polyLength(sm);
          if (L >= minLen) snapped.push({ level: l.level, z: l.z, pts: sm, length: L });
        }
        cur = [];
      };
      for (const p of snapToGrade(W, sgx, sgy, l.pts, tStd, GUIDE_SNAP * S)) {
        const q = W.toCell(p[0], p[1]);
        if (q < 0 || cut[q] || !inT[q]) flush(); else cur.push(p);
      }
      flush();
    }
    lines.length = 0;
    lines.push(...snapped);
    lines.sort((a, b) => a.z - b.z);
    // 5) 沢接近の区間 near と、支線（自動）にする単位 pieces（表示する目安ラインは切らない）
    //  ・near：渓流（集水面積 BRANCH_A 以上）から水平 BRANCH_BUF（12m。探索の「渓流沿い」と同じ）以内を、沢に沿って走る区間
    //    （長さ 10m 以上）。指針「渓流沿いからは離す」の注意として地図で橙に塗る。沢を渡る所の前後（道のりで 渓流沿い＋3m）は
    //    横断の取り付きなので数えない
    //  ・pieces：渡る所（渓流から 3m 以内）で切り、長いものは GUIDE_PIECE×間隔（最低 120m）以下に等分。1本の支線（自動）が
    //    沢をまたいだり、尾根・谷をいくつも越える長い道になったりしないように。沢接近の区間も pieces に含める（支線（自動）に
    //    する。探索は渓流沿いを通りにくくするので、道は沢から離れる所を選ぶ）。除くと、その先の斜面へ枝を出す足場がなくなり、
    //    サンプルでは 535m の除外で道から遠い場所が 8% → 14% に増えたため
    const dS = distanceTransform(stream, w, h, res), Lmax = Math.max(120, GUIDE_PIECE * S), reach = BRANCH_BUF + 3;
    let nearTotal = 0;
    for (const l of lines) {
      const pts = densifyPts(l.pts, res), n = pts.length, ds = new Float32Array(n), s = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const c = Math.round((pts[i][0] - W.ox) / res), r = Math.round((W.oy - pts[i][1]) / res);
        ds[i] = c >= 0 && r >= 0 && c < w && r < h ? dS[r * w + c] : Infinity;
        if (i) s[i] = s[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      }
      // 渡る所からの道のり（前後2回の走査）
      const toWet = new Float32Array(n).fill(Infinity);
      for (let i = 0, last = -Infinity; i < n; i++) { if (ds[i] <= 3) last = s[i]; toWet[i] = s[i] - last; }
      for (let i = n - 1, last = Infinity; i >= 0; i--) { if (ds[i] <= 3) last = s[i]; toWet[i] = Math.min(toWet[i], last - s[i]); }
      // 点ごとの区分：0＝ふつう、1＝渡る所、2＝沢接近
      const cls = new Uint8Array(n);
      for (let i = 0; i < n; i++) cls[i] = ds[i] <= 3 ? 1 : ds[i] < BRANCH_BUF && toWet[i] > reach ? 2 : 0;
      const runs = (ok) => {   // ok を満たす点の連なり [始め, 終わり] の一覧
        const out = [];
        for (let i = 0; i < n;) {
          if (!ok(cls[i])) { i++; continue; }
          let j = i;
          while (j + 1 < n && ok(cls[j + 1])) j++;
          out.push([i, j]); i = j + 1;
        }
        return out;
      };
      l.near = runs((k) => k === 2).filter(([i, j]) => s[j] - s[i] >= 10).map(([i, j]) => simplifyDP(pts.slice(i, j + 1), res * 0.5));   // 短い接近は数えない
      for (const seg of l.near) nearTotal += polyLength(seg);
      l.pieces = [];
      for (const [i, j] of runs((k) => k !== 1)) {
        const run = pts.slice(i, j + 1), k = Math.ceil((s[j] - s[i]) / Lmax);
        for (let t = 0; t < k; t++) {
          const part = run.slice(Math.floor(t * (run.length - 1) / k), Math.floor((t + 1) * (run.length - 1) / k) + 1);
          if (part.length > 1) l.pieces.push(simplifyDP(part, res * 0.5));
        }
      }
    }
    const total = lines.reduce((t, l) => t + l.length, 0);
    return {
      ok: true, spacing: S, lines, total, nearTotal, areaHa: nT * res * res / 10000, gridRes: res,
      steepLen: steepLength(W, lines.map((l) => l.pts), tMax),
      used: [...usedSet].sort((a, b) => a - b),   // 基線として使った道（opts.roads の番号）：対象エリアのどこかの斜面長を測り始めた道
    };
  }

  /**
   * 「道から遠い場所」（Ver.1.19）：対象エリアのうち、どの道（opts.lines）からも斜面に沿って 0.75×間隔 より遠い所。
   * 目安ラインどおりに道が入れば、どこも道から 間隔/2 以内になる。その 1.5 倍を超える所を、集材しにくい所とみなす。
   * つながった所ごとにまとめ（面積 max(0.05ha, (間隔/2)²) 未満は除く）、地形から理由を付ける：
   *  steep：傾斜 35°以上が半分以上 ／ valley：渓流（集水面積 0.5ha 以上）から 5m 以内が3割以上、または
   *  通っている目安ラインが主に沢接近の区間 ／ link：目安ラインは通っている（支線（自動）を
   *  つなげなかった）／ noguide：目安ラインがない
   * link には内訳 why（Ver.1.21）：通っている「支線（自動）にできなかった区切り」（opts.fails）の理由のうち最も長いもの。
   *  detour＝道は見つかったが遠回り・ラインに沿わない、reach＝勾配などの条件の中で道が見つからない、cross＝交差する形しかない、
   *  stop＝「中止」で作成を打ち切り、まだ試していない（Ver.1.42）
   * @param opts {targets, site 事業エリア, lines:[[[x,y],...]] 道, guides:[[[x,y],...]] 目安ライン, nearGuides 沢接近の区間,
   *   fails:[{pts, why}] できなかった区切り, spacing, params}
   * @returns {far 道から遠い場所の割合, thr, regions:[{x,y,ha,reason,why}], mask:{w,h,res,ox,oy,code:Uint8Array}}
   */
  function coverage(A, opts) {
    const S = clamp(opts.spacing || 30, 10, 200), P = mergeParams(opts.params);
    const { W, inT, nT } = targetWindow(A, opts.targets, P, opts.site);
    if (!nT) return { far: 0, thr: 0.75 * S, regions: [], mask: null };
    const { w, h, res, z, slope, acc } = W, N = w * h;
    const d = new Float32Array(N).fill(Infinity), seeds = [];
    for (const line of opts.lines || []) {
      for (let i = 0; i + 1 < line.length; i++) {
        forCellsNearSeg(W, line[i], line[i + 1], Math.max(1.5, res * 0.75), (q) => { if (d[q] > 0 && z[q] === z[q]) { d[q] = 0; seeds.push(q); } });
      }
    }
    slopeDist(W, d, seeds, 0, 1, null);
    const thr = 0.75 * S, far = new Uint8Array(N);
    let nFar = 0;
    for (let q = 0; q < N; q++) if (inT[q] && d[q] > thr) { far[q] = 1; nFar++; }
    const onGuide = new Uint8Array(N), nearStream = new Uint8Array(N);   // onGuide：1＝目安ライン、2＝沢接近の区間
    const mark = (list, v) => {
      for (const line of list || []) {
        for (let i = 0; i + 1 < line.length; i++) forCellsNearSeg(W, line[i], line[i + 1], Math.max(1.5, res), (q) => { if (!onGuide[q]) onGuide[q] = v; });
      }
    };
    mark(opts.nearGuides, 2);
    mark(opts.guides, 1);
    // 支線（自動）にできなかった目安ラインの区切りと、その理由（つなげずの内訳。app が「自動で作成」のときに記録）
    const WHY = ['detour', 'reach', 'cross', 'stop'], failAt = new Uint8Array(N);   // stop：「中止」でまだ試していない（Ver.1.42）
    for (const f of opts.fails || []) {
      const v = WHY.indexOf(f.why) + 1, line = f.pts;
      if (v) for (let i = 0; i + 1 < line.length; i++) forCellsNearSeg(W, line[i], line[i + 1], Math.max(1.5, res), (q) => { failAt[q] = v; });
    }
    {
      const sm = new Float32Array(N);
      for (let q = 0; q < N; q++) if (acc[q] >= BRANCH_A) sm[q] = 1;
      const b = boxBlur(sm, w, h, Math.max(1, Math.round(5 / res)));
      for (let q = 0; q < N; q++) if (b[q] > 0) nearStream[q] = 1;
    }
    // つながった所ごとに理由を付ける
    const code = new Uint8Array(N), lab = new Int32Array(N).fill(-1), stack = new Int32Array(N), regions = [];
    const minCells = Math.max(500, (S / 2) * (S / 2)) / (res * res);
    const REASON = ['steep', 'valley', 'link', 'noguide'];
    for (let q0 = 0; q0 < N; q0++) {
      if (!far[q0] || lab[q0] >= 0) continue;
      const id = regions.length, cells = [];
      let sp = 0; stack[sp++] = q0; lab[q0] = id;
      let nS = 0, nV = 0, nG = 0, nN = 0;
      const nW = new Array(WHY.length + 1).fill(0);
      while (sp) {
        const q = stack[--sp], c = q % w, r = (q / w) | 0;
        cells.push(q);
        if (slope[q] >= 35) nS++;
        if (nearStream[q]) nV++;
        if (onGuide[q] === 1) nG++; else if (onGuide[q] === 2) nN++;
        nW[failAt[q]]++;
        for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
          const c2 = c + dc, r2 = r + dr;
          if ((dr || dc) && c2 >= 0 && r2 >= 0 && c2 < w && r2 < h) { const q2 = r2 * w + c2; if (far[q2] && lab[q2] < 0) { lab[q2] = id; stack[sp++] = q2; } }
        }
      }
      const n = cells.length;
      const minG = Math.max(15, 0.5 * S) / res;
      const reason = nS >= 0.5 * n ? 0 : nV >= 0.3 * n || (nN >= minG && nN >= nG) ? 1 : nG >= minG ? 2 : 3;
      // つなげずの内訳：通っている「できなかった区切り」の理由で最も長いもの
      let why = 0;
      for (let k = 1, best = 0; k <= WHY.length; k++) if (nW[k] > best) { best = nW[k]; why = k; }
      regions.push({ n, reason, why: reason === 2 && why ? WHY[why - 1] : undefined });
      if (n < minCells) { regions[id].skip = true; continue; }
      for (const q of cells) code[q] = reason + 1;
      // 表示の札は、その中で道から最も遠いセル（細長い所でも中に札が立つ）
      let qm = cells[0];
      for (const q of cells) if (d[q] > d[qm]) qm = q;
      Object.assign(regions[id], { x: W.ox + (qm % w) * res, y: W.oy - ((qm / w) | 0) * res, ha: n * res * res / 10000 });
    }
    const out = regions.filter((g) => !g.skip).map((g) => ({ x: g.x, y: g.y, ha: g.ha, reason: REASON[g.reason], why: g.why }));
    return { far: nFar / nT, thr, regions: out, mask: { w, h, res, ox: W.ox, oy: W.oy, code } };
  }

  /**
   * 目安ライン（またはその一部）を支線（自動）にするときの分岐点の候補（app の「自動で作成」が1本ずつ呼ぶ）。
   * 分岐点 P は今ある道（既設路網・探索済みの路線。先に作った支線（自動）も含む）の上で、ラインの端 E と
   * 高さが近く（高低差 ÷ tan(縦断勾配の目安) が直線距離以下）、短くつなげる点。急斜面で高さの違う道どうしを
   * 緩くつなぐと親の道に沿った長い並走路になるため（30°の斜面で 8°で登る道は等高線と約14°しか開かない）、
   * ラインと同じくらいの高さを通る道から T字で分かれる所を優先する。
   * @param opts {lines:[{pts}], roads:[{pts, ref}], site 事業エリア（外の道からは分岐しない）, used:[[x,y]] 既存の分岐点, k 候補数, params}
   * @returns lines ごとの候補の配列（良い順）[{start, via: E, goal: 反対の端, ref, conn: 接続の道の長さの目安}]
   */
  function branchPlan(A, opts) {
    const P = mergeParams(opts.params);
    const tanT = Math.tan(Math.min(8, 0.8 * P.gradeStd) * RAD);
    const zAt = (p) => sampleBilinear(A, A.z, p[0], p[1]);
    const resample = (pts, step) => {
      const out = [pts[0]];
      for (let i = 1; i < pts.length; i++) {
        const [ax, ay] = pts[i - 1], [bx, by] = pts[i], L = Math.hypot(bx - ax, by - ay), n = Math.ceil(L / step);
        for (let s = 1; s <= n; s++) out.push([ax + (bx - ax) * s / n, ay + (by - ay) * s / n]);
      }
      return out;
    };
    const canStart = opts.site ? (p) => siteDepth(opts.site, p[0], p[1]) >= -SITE_TOL : () => true;
    const roads = (opts.roads || []).map((r) => ({ pts: resample(r.pts, 2).filter(canStart), ref: r.ref }));
    // ほかの分岐点の近くには分岐点を置かない（分岐が1か所に重なり、短い区間で折り返して交差するのを防ぐ）。
    // 接続の道は最低 MIN_D の長さを持たせる。候補どうしも SEP 以上離して、別の場所から試せるようにする
    const SEP = 15, MIN_D = 6, K = opts.k || 4, used = opts.used || [];
    const far = (p, list) => list.every((u) => Math.hypot(p[0] - u[0], p[1] - u[1]) >= SEP);
    return opts.lines.map((l) => {
      const pts = l.pts, n = pts.length, all = [];
      for (const [E, toward, other] of [[pts[0], pts[Math.min(n - 1, 6)], pts[n - 1]], [pts[n - 1], pts[Math.max(0, n - 7)], pts[0]]]) {
        const zE = zAt(E);
        if (zE !== zE) continue;
        let ux = toward[0] - E[0], uy = toward[1] - E[1];
        const uL = Math.hypot(ux, uy) || 1; ux /= uL; uy /= uL;
        for (const c of roads) {
          for (const p of c.pts) {
            const dx = E[0] - p[0], dy = E[1] - p[1], d = Math.hypot(dx, dy);
            if (d < MIN_D || !far(p, used)) continue;
            const zp = zAt(p);
            if (zp !== zp) continue;
            // 接続の道の長さ L＝max(直線距離, 高低差を勾配の目安で登る長さ)。直線距離より長く要る分は、親の道に
            // 沿って並走する無駄な道になるので強く避ける。E でラインの向きと逆から入る（E で折り返す）形も避ける
            const need = Math.abs(zE - zp) / tanT, L = Math.max(d, need);
            const along = (dx * ux + dy * uy) / d;   // P→E の向きとラインの向きのそろい具合（1＝同じ向き、-1＝逆向き）
            all.push({ score: L + 2 * Math.max(0, need - d) + 1.5 * L * Math.max(0, -along), start: p, via: E, goal: other, ref: c.ref, conn: L });
          }
        }
      }
      all.sort((a, b) => a.score - b.score);
      const out = [];
      for (const c of all) {
        if (out.length >= K) break;
        if (out.every((o) => o.via !== c.via || Math.hypot(o.start[0] - c.start[0], o.start[1] - c.start[1]) >= SEP)) {
          out.push({ start: c.start.slice(), via: c.via.slice(), goal: c.goal.slice(), ref: c.ref, conn: c.conn });
        }
      }
      return out;
    });
  }

  /**
   * 格子値 V（NaN は欠測）の等値線 V = k×step（kmin ≤ k ≤ kmax）を折れ線にする（格子座標 [列, 行]）。
   * 1マスの値の幅が jump を超える所（不連続）は線を引かない。
   */
  function isoPolylines(V, w, h, step, jump, kmin, kmax) {
    const segs = [];
    isoSegments(V, w, h, step, { kmin, kmax, jump }, (k, ax, ay, bx, by) => segs.push({ k, a: [ax, ay], b: [bx, by] }));
    // 線分をつないで折れ線にする（端点を格子座標で照合）
    const key = (k, p) => `${k}:${Math.round(p[0] * 1000)}:${Math.round(p[1] * 1000)}`;
    const ends = new Map();
    segs.forEach((sg, i) => {
      for (const p of [sg.a, sg.b]) { const kk = key(sg.k, p); const l = ends.get(kk); l ? l.push(i) : ends.set(kk, [i]); }
    });
    const used = new Uint8Array(segs.length);
    const polys = [];
    const walk = (i, from, out) => {
      for (;;) {
        used[i] = 1;
        const sg = segs[i], nextP = key(sg.k, sg.a) === from ? sg.b : sg.a;
        out.push(nextP);
        const kk = key(sg.k, nextP), cand = (ends.get(kk) || []).find((j) => !used[j]);
        if (cand == null) return;
        i = cand; from = kk;
      }
    };
    for (let i = 0; i < segs.length; i++) {
      if (used[i]) continue;
      const sg = segs[i];
      const fwd = [sg.a]; walk(i, key(sg.k, sg.a), fwd);
      const back = [];   // 逆方向へも延ばす
      const kk = key(sg.k, sg.a), cand = (ends.get(kk) || []).find((j) => !used[j]);
      if (cand != null) walk(cand, kk, back);
      polys.push({ k: sg.k, pts: back.reverse().concat(fwd) });
    }
    return polys;
  }
  /** 折れ線を step 以下の間隔の点列にする */
  function densifyPts(pts, step) {
    const out = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      const [ax, ay] = pts[i - 1], [bx, by] = pts[i], n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
      for (let k = 1; k <= n; k++) out.push([ax + (bx - ax) * k / n, ay + (by - ay) * k / n]);
    }
    return out;
  }
  function polyLength(pts) { let L = 0; for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); return L; }
  /** Douglas-Peucker 法で折れ線を間引く（許容誤差 tol m） */
  function simplifyDP(pts, tol) {
    if (pts.length < 3) return pts;
    const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
    const stack = [[0, pts.length - 1]];
    while (stack.length) {
      const [a, b] = stack.pop();
      const [ax, ay] = pts[a], [bx, by] = pts[b], dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1e-9;
      let md = 0, mi = -1;
      for (let i = a + 1; i < b; i++) { const d = Math.abs((pts[i][0] - ax) * dy - (pts[i][1] - ay) * dx) / L; if (d > md) { md = d; mi = i; } }
      if (md > tol) { keep[mi] = 1; stack.push([a, mi], [mi, b]); }
    }
    return pts.filter((_, i) => keep[i]);
  }

  /* ------------------------------------------------------------------ *
   * サンプル地形（架空の山腹斜面 600m×500m, 0.5m メッシュ）
   * ------------------------------------------------------------------ */
  function makeSample() {
    const res = 0.5, w = 1200, h = 1000;
    const data = new Float32Array(w * h);
    const hash = (i, j) => { let n = i * 374761393 + j * 668265263; n = (n ^ (n >>> 13)) * 1274126177; return ((n ^ (n >>> 16)) >>> 0) / 4294967295; };
    const vnoise = (x, y) => {
      const i = Math.floor(x), j = Math.floor(y), fx = x - i, fy = y - j;
      const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
      const a = hash(i, j), b = hash(i + 1, j), c = hash(i, j + 1), d = hash(i + 1, j + 1);
      return (a * (1 - sx) + b * sx) * (1 - sy) + (c * (1 - sx) + d * sx) * sy;
    };
    // X: 西端からの距離, Y: 南端からの距離 (m)
    const terrain = (X, Y) => {
      // 北へ上る山腹（中腹が最も急。東側の尾根付近は緩やか）
      const ridge = Math.exp(-(((X - 500) / 70) ** 2));
      let z = 320 + 170 / (1 + Math.exp(-(Y - 260) / (95 + 60 * ridge))) + 0.08 * Y;
      // 主沢（南北に蛇行）と支沢（0次谷）
      const xc = 330 + 35 * Math.sin(Y / 110);
      z -= 16 * Math.exp(-(((X - xc) / 24) ** 2)) * clamp(1.1 - Y / 520, 0, 1);
      z -= 7 * Math.exp(-(((X - 120 - 0.15 * Y) / 13) ** 2)) * clamp((Y - 160) / 120, 0, 1);
      // 尾根（東側の張り出し）・起伏・微地形
      z += 9 * Math.exp(-(((X - 500) / 40) ** 2));
      z += 3.0 * (vnoise(X / 60, Y / 60) - 0.5) + 0.6 * (vnoise(X / 12, Y / 12) - 0.5) + 0.12 * (vnoise(X / 2.5, Y / 2.5) - 0.5);
      return z;
    };
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) data[j * w + i] = terrain(i * res, (h - j) * res);
    // 道の路面を作る（中心線上の地盤高を路面高とし、幅 width の範囲を水平に削る/盛る）
    const cutRoad = (x0, x1, yOf, width) => {
      for (let i = Math.round(x0 / res); i <= Math.round(x1 / res); i++) {
        const X = i * res, yc = yOf(X), zr = terrain(X, yc);
        const jc = Math.round(h - yc / res), hw = Math.round(width / 2 / res);
        for (let dj = -hw; dj <= hw; dj++) { const j = jc + dj; if (j >= 0 && j < h && i < w) data[j * w + i] = zr; }
      }
    };
    cutRoad(0, w * res, (X) => 38 + 6 * Math.sin(X / 90), 4.5);            // 既設林道（南端）
    cutRoad(420, 595, (X) => 175 + 0.16 * (X - 420), 3.0);                 // 既設作業道（中腹・東側）
    // 第5系 JGD2011 の架空の位置
    return { w, h, res, x0: 21000, y0: -99500, data, epsg: 6673, name: 'サンプル地形（架空）' };
  }

  // Heap〜flowAccumulation は内部の部品（Node での検証用に公開）
  G.SDEngine = {
    Heap, downsample, smooth121, forEachGradient, flowAccumulation,
    buildAnalysis, fineFactor, MAX_ANALYSIS_CELLS, MAX_FOCUS_CELLS, buildDisplay, buildStreamImage, buildRoadImage, contours, planLines,
    route, evaluate, drainPlan, drainSpacing, DRAIN_TYPE, guideLines, coverage, branchPlan, SITE_TOL, buildSite, siteDepth, siteLine, offSite, makeSample, sampleBilinear, sampleNearest,
    XS, xsSide, fillLevel, crossSection, earthwork, bracket, nearestIndex, profileAt, niceStep,
    DEFAULT_PARAMS, SLOPE_CLASSES,
  };
})(typeof self !== 'undefined' ? self : globalThis);
