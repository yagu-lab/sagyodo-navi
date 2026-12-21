/*
 * 作業道NAVI Web Worker
 *  画面を固めないよう、DEM 読込・地形解析・ルート探索をバックグラウンドで実行する。
 *  メッセージ: {id, type, ...} → 応答 {id, type:'progress'|'result'|'error', ...}
 */
/* global GeoTIFF, SDEngine, CRS */
importScripts('../lib/geotiff.js', '../lib/proj4.js', 'crs.js', 'engine.js');

const MAX_DEM_CELLS = 64e6; // これを超える場合は読込時に間引く（約 256MB）
let AN = null;    // 解析グリッド（DEM 全体。広いDEMでは 1m より粗い）
let DEM = null;   // 読み込んだDEM（全体の解析が 1m より粗いときだけ、対象エリアの解析し直しのために持つ）
let AD = null;    // 対象エリアとそのまわりを 1m で解析し直したグリッド（なければ null）
const FOCUS_MARGIN = [300, 250, 200, 150, 100];   // 対象エリアのまわりに含める幅 m（広すぎるときは狭める）

/** 点がすべて 1m の解析範囲（縁から 5m 内側）に入っていれば AD、そうでなければ全体の AN を使う */
function pick(pts) {
  if (!AD || !pts.length) return AN;
  const e = 5, x0 = AD.x0 + e, x1 = AD.x0 + AD.w * AD.res - e, y0 = AD.y0 - e, y1 = AD.y0 - AD.h * AD.res + e;
  return pts.every(([x, y]) => x >= x0 && x <= x1 && y <= y0 && y >= y1) ? AD : AN;
}
const ringPts = (list) => list.flatMap((a) => (a.type === 'polygon' ? a.rings.flat() : a.pts));

const handlers = {
  async loadFiles(msg, progress) {
    const dem = await readDemFiles(msg.files, progress);
    return prepare(dem, progress);
  },
  /**
   * サンプル：兵庫県 50cmメッシュDEM の一部（600m×450m、Float32 に変換・圧縮）を sample/ から読む。
   * 取得できないとき（オフラインで未キャッシュなど）は、架空の地形で代用する。
   */
  async loadSample(msg, progress) {
    progress('サンプルDEMを読込中…', 0.03);
    let dem;
    try {
      const res = await fetch('../sample/sample_dem.tif');
      if (!res.ok) throw new Error(String(res.status));
      dem = await readDemFiles([{ name: 'sample_dem.tif', buffer: await res.arrayBuffer() }], progress);
      Object.assign(dem, { name: 'サンプル（兵庫県 50cmメッシュDEM の一部）', sample: 'real' });
    } catch (e) {
      progress('サンプル地形を生成中…', 0.05);
      dem = Object.assign(SDEngine.makeSample(), { sample: 'synthetic' });
    }
    return prepare(dem, progress);
  },
  clear() {
    AN = DEM = AD = null; // DEMデータの削除（メモリを解放）
    return { value: true };
  },
  contours(msg) {
    need();
    const c = SDEngine.contours(AN, msg.interval, 5);
    return { value: { minor: c.minor, major: c.major, x0: AN.x0, y0: AN.y0 }, transfer: [c.minor.buffer, c.major.buffer] };
  },
  query(msg) {
    if (!AN) return { value: null };
    const { x, y } = msg;
    const A = pick([[x, y]]);
    const z = SDEngine.sampleBilinear(A, A.z, x, y);
    if (z !== z) return { value: null };
    return {
      value: {
        z,
        slope: SDEngine.sampleNearest(A, A.slope, x, y),
        stream: SDEngine.sampleNearest(A, A.stream, x, y),
      },
    };
  },
  /**
   * 対象エリアとそのまわり（FOCUS_MARGIN）を 1m 格子で解析し直す（全体の解析が 1m より粗い広いDEMのとき）。
   * boxes：対象エリアの外枠 [x0, y0, x1, y1] の一覧。空なら解除する。
   */
  focus(msg, progress) {
    need();
    AD = null;
    const boxes = msg.boxes || [];
    if (!DEM || !boxes.length) return { value: null };
    const r = DEM.res, f = SDEngine.fineFactor(r);
    let X0 = Infinity, Y0 = Infinity, X1 = -Infinity, Y1 = -Infinity;
    for (const [a, b, c, d] of boxes) { X0 = Math.min(X0, a); Y0 = Math.min(Y0, b); X1 = Math.max(X1, c); Y1 = Math.max(Y1, d); }
    let win = null, margin = 0;
    for (const m of FOCUS_MARGIN) {
      const i0 = Math.max(0, Math.floor((X0 - m - DEM.x0) / r)), i1 = Math.min(DEM.w, Math.ceil((X1 + m - DEM.x0) / r));
      const j0 = Math.max(0, Math.floor((DEM.y0 - Y1 - m) / r)), j1 = Math.min(DEM.h, Math.ceil((DEM.y0 - Y0 + m) / r));
      if (i1 - i0 < 8 || j1 - j0 < 8) return { value: null };
      win = { i0, i1, j0, j1 }; margin = m;
      if (((i1 - i0) / f) * ((j1 - j0) / f) <= SDEngine.MAX_ANALYSIS_CELLS) break;
    }
    const { i0, i1, j0, j1 } = win, w = i1 - i0, h = j1 - j0;
    let ff = f;
    while ((w / ff) * (h / ff) > SDEngine.MAX_ANALYSIS_CELLS) ff++;
    if (r * ff >= AN.res - 1e-6) return { value: { tooWide: true } };   // 全体の解析より細かくできない（対象エリアが広すぎる）
    progress('対象エリアを 1m 格子で解析し直し中…', 0.05);
    const data = new Float32Array(w * h);
    for (let j = 0; j < h; j++) data.set(DEM.data.subarray((j0 + j) * DEM.w + i0, (j0 + j) * DEM.w + i1), j * w);
    const sub = { data, w, h, res: r, x0: DEM.x0 + i0 * r, y0: DEM.y0 - j0 * r };
    AD = SDEngine.buildAnalysis(sub, (t, q) => progress('対象エリアを細かく解析中：' + t, q), { f: ff, inflow: AN, noRoads: true });
    const img = SDEngine.buildStreamImage(AD);
    return {
      value: { res: AD.res, margin, x0: AD.x0, y0: AD.y0, x1: AD.x0 + AD.w * AD.res, y1: AD.y0 - AD.h * AD.res, stream: { w: AD.w, h: AD.h, res: AD.res, x0: AD.x0, y0: AD.y0, img } },
      transfer: [img.buffer],
    };
  },
  guides(msg) {
    need();
    return { value: SDEngine.guideLines(pick(ringPts(msg.targets || [])), msg) };
  },
  /** 道から遠い場所と、その理由（道から斜面に沿って 間隔×0.75 より遠い所） */
  coverage(msg) {
    need();
    const c = SDEngine.coverage(pick(ringPts(msg.targets || [])), msg);
    return { value: c, transfer: c.mask ? [c.mask.code.buffer] : [] };
  },
  branchPlan(msg) {
    need();
    return { value: SDEngine.branchPlan(pick(msg.lines.flatMap((l) => l.pts)), msg) };
  },
  /** 保存した路線の線形を評価し直す（プロジェクトを開くとき。探索はしないので保存時の形のまま） */
  evaluate(msg) {
    need();
    const ev = SDEngine.evaluate(pick(msg.line), msg.line, msg.params, msg.switchbacks || []);
    return { value: ev, transfer: Object.values(ev.profile).map((a) => a.buffer) };
  },
  route(msg, progress) {
    need();
    const r = SDEngine.route(pick(msg.points), msg.points, msg.params, progress, { areas: msg.areas, avoid: msg.avoid, corridor: msg.corridor });
    const transfer = r.profile ? Object.values(r.profile).map((a) => a.buffer) : [];
    return { value: r, transfer };
  },
};

function need() { if (!AN) throw new Error('地形データが読み込まれていません。'); }

self.onmessage = async (e) => {
  const msg = e.data;
  const progress = (text, ratio) => self.postMessage({ id: msg.id, type: 'progress', text, ratio });
  try {
    const h = handlers[msg.type];
    if (!h) throw new Error('unknown message: ' + msg.type);
    const out = await h(msg, progress);
    self.postMessage({ id: msg.id, type: 'result', value: out.value }, out.transfer || []);
  } catch (err) {
    self.postMessage({ id: msg.id, type: 'error', message: err && err.message ? err.message : String(err) });
  }
};

/* ------------------------------------------------------------------ */

function prepare(dem, progress) {
  AN = SDEngine.buildAnalysis(dem, progress);
  AD = null;
  // 全体の解析が 1m より粗いときだけ、DEM を持っておく（対象エリアを 1m で解析し直すため）
  DEM = AN.factor > SDEngine.fineFactor(dem.res) ? dem : null;
  progress('陰影起伏図・傾斜区分図を作成中…', 0.75);
  const D = SDEngine.buildDisplay(dem);
  const streamImg = SDEngine.buildStreamImage(AN);
  const roadImg = SDEngine.buildRoadImage(AN);
  const R = AN.roads, roadMask = R.mask.slice();
  let zmin = Infinity, zmax = -Infinity, valid = 0;
  for (const v of AN.z) if (v === v) { valid++; if (v < zmin) zmin = v; if (v > zmax) zmax = v; }
  if (!valid) throw new Error('有効な標高値が見つかりませんでした（すべて欠測値です）。');
  progress('表示を準備中…', 0.95);
  const value = {
    meta: {
      name: dem.name, files: dem.files || 1, w: dem.w, h: dem.h, res: dem.res,
      x0: dem.x0, y0: dem.y0, x1: dem.x0 + dem.w * dem.res, y1: dem.y0 - dem.h * dem.res,
      epsg: dem.epsg || null, crsText: dem.crsText || '', dtype: dem.dtype || 'Float32',
      decimated: dem.decimated || 1, zmin, zmax, analysisRes: AN.res, fineRes: dem.res * SDEngine.fineFactor(dem.res),
      validArea: valid * AN.res * AN.res,
      sample: dem.sample || null,
    },
    display: { w: D.w, h: D.h, res: D.res, x0: D.x0, y0: D.y0, shade: D.shade, slope: D.slope },
    stream: { w: AN.w, h: AN.h, res: AN.res, x0: AN.x0, y0: AN.y0, img: streamImg },
    roads: { w: R.w, h: R.h, res: R.res, x0: AN.x0, y0: AN.y0, img: roadImg, mask: roadMask, count: R.count, length: R.length },
  };
  return { value, transfer: [D.shade.buffer, D.slope.buffer, streamImg.buffer, roadImg.buffer, roadMask.buffer] };
}

/** ワールドファイル（.tfw 等）の解析 → {res, x0, y0}（左上隅） */
function parseWorldFile(text) {
  const v = text.trim().split(/\s+/).map(Number);
  if (v.length < 6 || v.some((x) => !isFinite(x))) return null;
  const [A, D, B, E, C, F] = v;
  if (Math.abs(D) > 1e-9 || Math.abs(B) > 1e-9) throw new Error('回転を含むワールドファイルには対応していません。');
  return { rx: A, ry: E, x0: C - A / 2, y0: F - E / 2 };
}

async function readDemFiles(files, progress) {
  const tifs = files.filter((f) => /\.tiff?$/i.test(f.name));
  if (!tifs.length) throw new Error('GeoTIFF ファイル（.tif / .tiff）が見つかりません。');
  const worlds = {};
  for (const f of files) {
    if (/\.(tfw|tifw|tiffw|wld)$/i.test(f.name)) worlds[f.name.replace(/\.[^.]+$/, '').toLowerCase()] = new TextDecoder().decode(f.buffer);
  }
  // 1) 各ファイルのメタ情報
  const items = [];
  for (let n = 0; n < tifs.length; n++) {
    const f = tifs[n];
    progress(`ファイルを解析中…（${n + 1}/${tifs.length}）${f.name}`, 0.02 + 0.05 * n / tifs.length);
    const tiff = await GeoTIFF.fromArrayBuffer(f.buffer);
    const img = await tiff.getImage();
    const w = img.getWidth(), h = img.getHeight();
    const gk = img.getGeoKeys() || {};
    let rx, ry, ox, oy;
    const wf = worlds[f.name.replace(/\.[^.]+$/, '').toLowerCase()];
    if (wf) {
      const p = parseWorldFile(wf);
      if (!p) throw new Error(`${f.name}: ワールドファイルを読み取れませんでした。`);
      ({ rx, ry, x0: ox, y0: oy } = p);
    } else {
      try {
        [rx, ry] = img.getResolution();
        [ox, oy] = img.getOrigin();
      } catch (e) {
        throw new Error(`${f.name}: 位置情報（座標）が含まれていない GeoTIFF です。同名のワールドファイル（.tfw）も一緒に選択してください。`);
      }
      if (gk.GTRasterTypeGeoKey === 2) { ox -= rx / 2; oy -= ry / 2; } // PixelIsPoint → 左上隅へ
    }
    const fmt = img.getSampleFormat(0), bps = img.getBitsPerSample(0);
    const dtype = fmt === 3 ? `Float${bps}` : fmt === 2 ? `Int${bps}` : `UInt${bps}`;
    const crsText = [gk.GTCitationGeoKey, gk.PCSCitationGeoKey].filter(Boolean).join(' / ');
    items.push({
      f, img, w, h, rx: Math.abs(rx), ryAbs: Math.abs(ry), ox, oy,
      flipY: ry > 0, // 下から上へ並ぶ稀なデータ
      nodata: img.getGDALNoData(), epsg: CRS.detectFromGeoKeys(gk), crsText, dtype,
    });
  }
  // 2) 整合性チェックと結合範囲
  const res = items[0].rx;
  for (const it of items) {
    if (Math.abs(it.rx - res) / res > 0.01 || Math.abs(it.ryAbs - res) / res > 0.01) {
      throw new Error('解像度（メッシュサイズ）が異なるファイル、または縦横で解像度が異なるファイルは同時に読み込めません。');
    }
  }
  const epsgs = [...new Set(items.map((i) => i.epsg).filter(Boolean))];
  if (epsgs.length > 1) throw new Error('異なる座標系のファイルが混在しています: ' + epsgs.map((e) => 'EPSG:' + e).join(', '));
  let X0 = Infinity, Y0 = -Infinity, X1 = -Infinity, Y1 = Infinity;
  for (const it of items) {
    const top = it.flipY ? it.oy + it.h * res : it.oy;
    it.top = top;
    X0 = Math.min(X0, it.ox); X1 = Math.max(X1, it.ox + it.w * res);
    Y0 = Math.max(Y0, top); Y1 = Math.min(Y1, top - it.h * res);
  }
  const fullW = Math.round((X1 - X0) / res), fullH = Math.round((Y0 - Y1) / res);
  let f = 1;
  while ((fullW / f) * (fullH / f) > MAX_DEM_CELLS) f++;
  const W = Math.ceil(fullW / f), H = Math.ceil(fullH / f);
  const data = new Float32Array(W * H).fill(NaN);
  // 3) 帯状に読み込みながら（必要なら間引いて）配置
  for (let n = 0; n < items.length; n++) {
    const it = items[n];
    const offI = Math.round((it.ox - X0) / res), offJ = Math.round((Y0 - it.top) / res);
    const strip = Math.max(f, Math.floor(1048576 / it.w / f) * f);
    for (let r0 = 0; r0 < it.h; r0 += strip) {
      progress(`標高データを読込中…（${n + 1}/${items.length}）`, 0.08 + 0.02 * (n + r0 / it.h) / items.length);
      const r1 = Math.min(it.h, r0 + strip);
      const ras = await it.img.readRasters({ window: [0, r0, it.w, r1], samples: [0] });
      const band = ras[0];
      const nd = it.nodata;
      for (let rr = r0; rr < r1; rr++) {
        const srcRow = it.flipY ? it.h - 1 - rr : rr;
        const J = Math.floor((offJ + srcRow) / f);
        if (J < 0 || J >= H) continue;
        const base = (rr - r0) * it.w;
        for (let c = 0; c < it.w; c += f) {
          const I = Math.floor((offI + c) / f);
          if (I < 0 || I >= W) continue;
          let v = band[base + c];
          if (v === nd || !(v > -1000 && v < 9000)) continue; // NoData / NaN / 異常値を除外
          data[J * W + I] = v;
        }
      }
    }
  }
  return {
    w: W, h: H, res: res * f, x0: X0, y0: Y0, data,
    epsg: epsgs[0] || null, crsText: items[0].crsText, dtype: items[0].dtype,
    files: items.length, decimated: f,
    name: items.length === 1 ? items[0].f.name : `${items[0].f.name} ほか ${items.length - 1} ファイル`,
  };
}
