/*
 * 作業道NAVI Web Worker
 *  画面を固めないよう、DEM 読込・地形解析・ルート探索をバックグラウンドで実行する。
 *  メッセージ: {id, type, ...} → 応答 {id, type:'progress'|'result'|'error', ...}
 */
/* global GeoTIFF, SDEngine, CRS */
importScripts('../lib/geotiff.js', '../lib/proj4.js', 'crs.js', 'engine.js');

const MAX_DEM_CELLS = 64e6; // これを超える場合は読込時に間引く（約 256MB）
let AN = null;    // 解析グリッド（DEM 全体。広いDEMでは 1m より粗い）
let DEM = null;   // 読み込んだDEM（横断・土量と想定切土高の地盤〔0.5m のまま〕。広いDEMでは事業エリアの解析し直しにも使う）
let AD = null;    // 事業エリアとそのまわりを細かく（1m など）解析し直したグリッド（なければ null）
let SITE = null;  // 事業エリア（SDEngine.buildSite の形＋buffer：境界から離す距離 m）。null なら範囲を限らない
const FOCUS_MARGIN = [300, 250, 200, 150, 110, 60, 30];   // 事業エリアのまわりに含める幅 m（広すぎるときは狭める。3D は 100m 外まで見せる）

/** グリッドの範囲 [西, 南, 東, 北] */
const extent = (g) => [g.x0, g.y0 - g.h * g.res, g.x0 + g.w * g.res, g.y0];
/**
 * 点がすべて AD の範囲（縁から 5m 内側）に入っていれば AD、そうでなければ全体の AN を使う。
 * DEM の端と重なる縁は限らない（端ぎりぎりの点や、DEM の外まで描いたエリアのため）
 */
function pick(pts) {
  if (!AD || !pts.length) return AN;
  const d = extent(DEM), a = extent(AD);
  const [x0, y0, x1, y1] = a.map((v, i) => (Math.abs(v - d[i]) < AD.res ? (i < 2 ? -Infinity : Infinity) : v + (i < 2 ? 5 : -5)));
  return pts.every(([x, y]) => x >= x0 && x <= x1 && y >= y0 && y <= y1) ? AD : AN;
}
/** 対象エリア（多角形）の計算に使う解析：事業エリアからはみ出した部分は計算しないので、外枠を事業エリアまでに切って選ぶ */
function pickTargets(targets) {
  const pts = (targets || []).flatMap((a) => a.rings.flat());
  if (!SITE) return pick(pts);
  const [x0, y0, x1, y1] = SITE.box, lim = (v, a, b) => Math.min(b, Math.max(a, v));
  return pick(pts.map(([x, y]) => [lim(x, x0, x1), lim(y, y0, y1)]));
}

const handlers = {
  async loadFiles(msg, progress) {
    const dem = await readDem(msg.files, progress);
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
      dem = await readDem([{ name: 'sample_dem.tif', buffer: await res.arrayBuffer() }], progress);
      Object.assign(dem, { name: 'サンプル（兵庫県 50cmメッシュDEM の一部）', sample: 'real' });
    } catch (e) {
      progress('サンプル地形を生成中…', 0.05);
      dem = Object.assign(SDEngine.makeSample(), { sample: 'synthetic' });
    }
    return prepare(dem, progress);
  },
  clear() {
    AN = DEM = AD = SITE = null; // DEMデータの削除（メモリを解放）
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
   * 事業エリアを決める（Ver.1.47）。areas：多角形の一覧（null＝DEMデータの範囲）、buffer：境界から離す距離 m。
   * → 境界から離した線（地図の点線）と、通れる所がないか。none：事業エリアなし（範囲を限らない）
   */
  site(msg) {
    need();
    SITE = null;
    if (msg.none) return { value: { lines: [], empty: false } };
    SITE = SDEngine.buildSite(msg.areas, extent(DEM));
    SITE.buffer = msg.buffer;
    return { value: SDEngine.siteLine(SITE) };
  },
  /** 路線（{pts, keep:[起点, 終点]} の一覧）が、事業エリアの通れる範囲から外れるか */
  offSite(msg) {
    return { value: SITE ? SDEngine.offSite(SITE, msg.lines) : msg.lines.map(() => false) };
  },
  /**
   * 事業エリアとそのまわり（FOCUS_MARGIN）を、広さに応じた細かさ（約400haまで 1m）で解析し直す（全体の解析がそれより粗い広いDEMのとき）。
   * boxes：事業エリアの外枠 [x0, y0, x1, y1] の一覧。空なら解除する。
   */
  focus(msg, progress) {
    need();
    AD = null;
    const boxes = msg.boxes || [];
    const r = DEM.res, f = SDEngine.fineFactor(r);
    if (AN.factor <= f || !boxes.length) return { value: null };   // 全体がもう細かく解析されている
    let X0 = Infinity, Y0 = Infinity, X1 = -Infinity, Y1 = -Infinity;
    for (const [a, b, c, d] of boxes) { X0 = Math.min(X0, a); Y0 = Math.min(Y0, b); X1 = Math.max(X1, c); Y1 = Math.max(Y1, d); }
    const windowOf = (m) => ({
      i0: Math.max(0, Math.floor((X0 - m - DEM.x0) / r)), i1: Math.min(DEM.w, Math.ceil((X1 + m - DEM.x0) / r)),
      j0: Math.max(0, Math.floor((DEM.y0 - Y1 - m) / r)), j1: Math.min(DEM.h, Math.ceil((DEM.y0 - Y0 + m) / r)), m,
    });
    // 細かい格子から順に、上限に収まる一番広い余白を探す（格子の細かさを優先する）
    let ff = f, win = null;
    for (; r * ff < AN.res - 1e-6; ff++) {
      win = FOCUS_MARGIN.map(windowOf).find((q) => ((q.i1 - q.i0) / ff) * ((q.j1 - q.j0) / ff) <= SDEngine.MAX_FOCUS_CELLS);
      if (win) break;
    }
    if (!win) return { value: null };   // 全体の解析より細かくできない（事業エリアが広い）
    const { i0, i1, j0, j1 } = win, w = i1 - i0, h = j1 - j0;
    if (w < 8 || h < 8) return { value: null };
    progress('事業エリアを細かく解析し直し中…', 0.05);
    const data = new Float32Array(w * h);
    for (let j = 0; j < h; j++) data.set(DEM.data.subarray((j0 + j) * DEM.w + i0, (j0 + j) * DEM.w + i1), j * w);
    const sub = { data, w, h, res: r, x0: DEM.x0 + i0 * r, y0: DEM.y0 - j0 * r };
    AD = SDEngine.buildAnalysis(sub, (t, q) => progress('事業エリアを細かく解析中：' + t, q), { f: ff, inflow: AN, noRoads: true });
    const img = SDEngine.buildStreamImage(AD);
    return {
      value: { res: AD.res, stream: { w: AD.w, h: AD.h, res: AD.res, x0: AD.x0, y0: AD.y0, img } },
      transfer: [img.buffer],
    };
  },
  /**
   * 3D表示の地形（Ver.1.30）：範囲 box [x0, y0, x1, y1]（南西・北東）の高さを、頂点が maxVerts 以下になる間隔で返す。
   * 事業エリアを解析し直した範囲（AD）に収まればその値、そうでなければ全体の解析格子（AN）から双一次補間で取る。
   * 行は北から南、列は西から東の順。データのない所は NaN。
   */
  mesh(msg) {
    need();
    const [X0, Y0, X1, Y1] = msg.box;
    const A = pick([[X0, Y0], [X1, Y1]]);
    let step = A.res;
    while (((X1 - X0) / step + 1) * ((Y1 - Y0) / step + 1) > msg.maxVerts) step += A.res;
    const nx = Math.floor((X1 - X0) / step) + 1, ny = Math.floor((Y1 - Y0) / step) + 1;
    const z = new Float32Array(nx * ny);
    let zmin = Infinity, zmax = -Infinity;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const v = SDEngine.sampleBilinear(A, A.z, X0 + i * step, Y1 - j * step);
        z[j * nx + i] = v;
        if (v < zmin) zmin = v;
        if (v > zmax) zmax = v;
      }
    }
    if (!(zmax >= zmin)) throw new Error('3D表示の範囲に標高データがありません。');
    return { value: { nx, ny, step, x0: X0, y0: Y1, z, zmin, zmax }, transfer: [z.buffer] };
  },
  guides(msg) {
    need();
    return { value: SDEngine.guideLines(pickTargets(msg.targets), Object.assign(msg, { site: SITE })) };
  },
  /** 道から遠い場所と、その理由（道から斜面に沿って 間隔×0.75 より遠い所） */
  coverage(msg) {
    need();
    const c = SDEngine.coverage(pickTargets(msg.targets), Object.assign(msg, { site: SITE }));
    return { value: c, transfer: c.mask ? [c.mask.code.buffer] : [] };
  },
  branchPlan(msg) {
    need();
    return { value: SDEngine.branchPlan(pick(msg.lines.flatMap((l) => l.pts)), Object.assign(msg, { site: SITE })) };
  },
  /** 保存した路線の線形を評価し直す（プロジェクトを開くとき。探索はしないので保存時の形のまま） */
  evaluate(msg) {
    need();
    const ev = SDEngine.evaluate(pick(msg.line), msg.line, msg.params, msg.switchbacks || [], DEM);
    return { value: ev, transfer: Object.values(ev.profile).map((a) => a.buffer) };
  },
  /** 平面位置図の等高線・沢筋（Ver.1.38。枠 box が AD の範囲に収まれば AD） */
  planLines(msg) {
    need();
    const { box } = msg;
    return { value: SDEngine.planLines(pick([[box.x0, box.y0], [box.x1, box.y1]]), box, msg.cells) };
  },
  /** 横断・土量（Ver.1.36）：路線（数える順）・既設路網・計算する路線の key → 測点ごとの横断と土量 */
  earthwork(msg) {
    need();
    return { value: SDEngine.earthwork(DEM, msg.routes, msg.nets, msg.opts) };
  },
  route(msg, progress) {
    need();
    const r = SDEngine.route(pick(msg.points), msg.points, msg.params, progress, { areas: msg.areas, avoid: msg.avoid, site: SITE, corridor: msg.corridor, dem: DEM });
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
  AD = SITE = null;
  DEM = dem;   // 横断・土量は 0.5m のまま使う（Ver.1.36。Float32 で、400ha の 0.5m DEM なら約 64MB）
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
      name: dem.name, w: dem.w, h: dem.h, res: dem.res,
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

/**
 * DEM（GeoTIFF 1ファイル）を読む。位置情報が GeoTIFF に入っていないときは、同名のワールドファイル（.tfw 等）を一緒に渡す。
 * 複数のタイルはつながない（Ver.1.25。タイルに分かれた DEM は、配布サイト等で1枚に結合したものを開いてもらう）。
 * 読込のセル数が MAX_DEM_CELLS を超えるときは、整数倍に間引く。
 */
async function readDem(files, progress) {
  const f = files.find((q) => /\.tiff?$/i.test(q.name));   // .tif が2つ以上のときは、app が読む前に知らせて止める
  if (!f) throw new Error('GeoTIFF ファイル（.tif / .tiff）が見つかりません。');
  const base = f.name.replace(/\.[^.]+$/, '').toLowerCase();
  const world = files.find((q) => /\.(tfw|tifw|tiffw|wld)$/i.test(q.name) && q.name.replace(/\.[^.]+$/, '').toLowerCase() === base);
  progress(`ファイルを解析中…${f.name}`, 0.02);
  const tiff = await GeoTIFF.fromArrayBuffer(f.buffer);
  const img = await tiff.getImage();
  const w = img.getWidth(), h = img.getHeight();
  const gk = img.getGeoKeys() || {};
  let rx, ry, ox, oy;
  if (world) {
    const p = parseWorldFile(new TextDecoder().decode(world.buffer));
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
  const res = Math.abs(rx);
  if (Math.abs(Math.abs(ry) - res) / res > 0.01) throw new Error('縦と横で解像度（メッシュサイズ）が異なるファイルには対応していません。');
  const flipY = ry > 0;   // 下から上へ並ぶ稀なデータ
  const top = flipY ? oy + h * res : oy;
  const fmt = img.getSampleFormat(0), bps = img.getBitsPerSample(0);
  const dtype = fmt === 3 ? `Float${bps}` : fmt === 2 ? `Int${bps}` : `UInt${bps}`;
  const nd = img.getGDALNoData();
  let k = 1;
  while ((w / k) * (h / k) > MAX_DEM_CELLS) k++;
  const W = Math.ceil(w / k), H = Math.ceil(h / k);
  const data = new Float32Array(W * H).fill(NaN);
  // 帯状に読み込みながら（必要なら間引いて）並べる
  const strip = Math.max(k, Math.floor(1048576 / w / k) * k);
  for (let r0 = 0; r0 < h; r0 += strip) {
    progress('標高データを読込中…', 0.08 + 0.02 * r0 / h);
    const r1 = Math.min(h, r0 + strip);
    const band = (await img.readRasters({ window: [0, r0, w, r1], samples: [0] }))[0];
    for (let rr = r0; rr < r1; rr++) {
      const srcRow = flipY ? h - 1 - rr : rr;
      if (srcRow % k) continue;
      const J = srcRow / k, row = (rr - r0) * w;
      for (let c = 0; c < w; c += k) {
        const v = band[row + c];
        if (v === nd || !(v > -1000 && v < 9000)) continue; // NoData / NaN / 異常値を除外
        data[J * W + c / k] = v;
      }
    }
  }
  return {
    w: W, h: H, res: res * k, x0: ox, y0: top, data,
    epsg: CRS.detectFromGeoKeys(gk), crsText: [gk.GTCitationGeoKey, gk.PCSCitationGeoKey].filter(Boolean).join(' / '), dtype,
    decimated: k, name: f.name,
  };
}
