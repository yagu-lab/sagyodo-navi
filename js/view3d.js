/*
 * 作業道NAVI 3D表示（Ver.1.30〜）
 *  2D の地図とは別の画面で、地形と路線を立体に表示する（Three.js。lib/three.min.js をローカルから読む）。
 *  地形の高さは Worker の mesh、地形の模様は 2D の層を描いた1枚の絵（app.js の drapeImage）、
 *  路線は app.js の roads3D（路面の高さ・幅員・色・踊り場・排水施設）を受け取る。
 *  座標：東＝+X、上＝+Y、南＝+Z（北＝−Z）。範囲の中心を原点、高さは範囲の最低点を 0 にする。
 *  視点は鳥瞰（左ドラッグ＝回転・傾き、右ドラッグ＝移動、ホイール＝拡大・縮小）。描くのは操作したときだけ。
 */
import * as THREE from '../lib/three.min.js';

const FOV = 40;
// 路線の帯と、地形を路面の高さに削る・盛るときの形（Ver.1.31）
//  のり面の勾配は指針 第2-4・仕様書 第6条：切土 6分（1:0.6）、盛土 1割（1:1.0）・盛土高 2m 超は 1割2分（1:1.2）
const CUT_SLOPE = 0.6, FILL_SLOPE = 1.0, FILL_SLOPE_HIGH = 1.2, FILL_HIGH = 2;
const REACH = 12;        // 路面の端からのり面を作る最大の水平距離 m（それより遠い地形は変えない）
const EDGE = 0.4;        // 帯の両側の縁取り m（路面の色が地形の模様に紛れないように）
const LIFT = 0.05;       // 帯を路面からわずかに浮かせる m（地形とのちらつきを防ぐ。描く順の補正と併用）
const MARK_LIFT = 0.5;   // 記号（SB・洗い越し）を路面から浮かせる m
export const SLOPE_TINT = { cut: '#e2a85c', fill: '#9a6f3c' };   // 切土・盛土ののり面の色（凡例にも使う）

/** WebGL2（Three.js が必要とする機能）が使えるか */
export function supported() {
  try { return !!document.createElement('canvas').getContext('webgl2'); } catch (e) { return false; }
}

/**
 * host（地図の上にかぶせる要素）に 3D の画面を作る。
 * opts.onNorth(rad)：北の向き（画面上の上から時計回りの角度）が変わったら呼ぶ。方位記号を回すため。
 */
export function create(host, opts = {}) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });   // 画像の保存のため描いた絵を残す
  renderer.setPixelRatio(window.devicePixelRatio || 1);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  host.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xe6ece8);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8a7a, 2.2));
  const sun = new THREE.DirectionalLight(0xffffff, 1.6);   // 北西の上から（陰影起伏図と同じ向き）
  sun.position.set(-1, 1.6, -1);
  scene.add(sun);

  const camera = new THREE.PerspectiveCamera(FOV, 1, 1, 1e5);
  const controls = new THREE.OrbitControls(camera, renderer.domElement);
  controls.screenSpacePanning = false;   // 右ドラッグは地面に沿って動かす
  controls.zoomToCursor = true;
  controls.maxPolarAngle = THREE.MathUtils.degToRad(88);   // 地面の下からは見ない

  const group = new THREE.Group();   // 地形・側面・路線の帯。高さの強調は group の縦の倍率で行う
  scene.add(group);
  const marks = new THREE.Group();   // 記号（SB・洗い越し）。画面上で一定の大きさなので縦に伸ばさず、位置だけ倍率に合わせる
  scene.add(marks);
  const material = new THREE.MeshLambertMaterial({ color: 0xffffff });
  const skirtMat = new THREE.MeshLambertMaterial({ color: 0xc2ad8c, side: THREE.DoubleSide });
  // 帯・横断溝は地形の上に重ねるので、奥行きを手前に補正して描く（ちらつき防止）
  const flatMat = (k) => new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2 * k, polygonOffsetUnits: -4 * k });
  const ribbonMat = flatMat(1), stripeMat = flatMat(2);
  // のり面は陰影を付けて立体に見せる。帯より奥（補正を弱く）に描く
  const slopeMat = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 });
  const markTex = { sb: markTexture('sb'), ford: markTexture('ford') };
  let terrain = null, skirt = null, ribbon = null, slopes = null, stripes = null;
  let M = null, ground = null;   // M：地形の格子 {nx, ny, step, x0, y0, W, D, base}、ground：元の地盤の高さ（データなしは NaN）
  let carvedKey = '';           // 地形を削った路線の形の印（色・選択だけが変わったときは削り直さない）
  let width = 1, depth = 1, relief = 1, exag = 1;   // 範囲の東西・南北の長さ、高低差（m）、高さの強調

  const render = () => {
    renderer.render(scene, camera);
    if (opts.onNorth) opts.onNorth(controls.getAzimuthalAngle());
  };
  controls.addEventListener('change', render);
  const resize = () => {
    const w = Math.max(1, host.clientWidth), h = Math.max(1, host.clientHeight);
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    placeMarks();
    render();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(host);

  /** 平面直角座標（m）と標高 → 3D の座標 [X, Y, Z] */
  const toLocal = (x, y, z) => [x - M.x0 - M.W / 2, z - M.base, M.y0 - y - M.D / 2];

  /** 地形（Worker の mesh）と模様の絵を受け取って立体を作る */
  function setTerrain(m, tex, k) {
    const { nx, ny, step, z } = m;
    const W = (nx - 1) * step, D = (ny - 1) * step;
    M = { nx, ny, step, x0: m.x0, y0: m.y0, W, D, base: m.zmin };
    width = W; depth = D;
    relief = Math.max(1, m.zmax - m.zmin);
    const N = nx * ny, pos = new Float32Array(N * 3), uv = new Float32Array(N * 2);
    ground = new Float32Array(N);
    for (let j = 0, p = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++, p++) {
        ground[p] = z[p] - M.base;   // NaN はそのまま
        pos[p * 3] = i * step - W / 2;
        pos[p * 3 + 1] = z[p] === z[p] ? ground[p] : 0;
        pos[p * 3 + 2] = j * step - D / 2;
        uv[p * 2] = i / (nx - 1);
        uv[p * 2 + 1] = 1 - j / (ny - 1);
      }
    }
    // データのない頂点を含む三角形は作らない
    const ok = (p) => z[p] === z[p];
    const idx = [];
    for (let j = 0; j < ny - 1; j++) {
      for (let i = 0; i < nx - 1; i++) {
        const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
        if (ok(a) && ok(c) && ok(b)) idx.push(a, c, b);
        if (ok(b) && ok(c) && ok(d)) idx.push(b, c, d);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(new THREE.BufferAttribute(new Uint32Array(idx), 1));
    geo.computeVertexNormals();
    clearTerrain();
    carvedKey = '';
    terrain = new THREE.Mesh(geo, material);
    group.add(terrain);
    buildSkirt();
    setTexture(tex);
    const size = Math.max(W, D);
    camera.near = size / 2000;
    camera.far = size * 20;
    controls.maxDistance = size * 5;
    exag = k;
    group.scale.y = k;
    resetView();
  }
  /** 範囲の外周に、地形の縁から最低点の少し下まで側面（土の色）を付けて、ブロックのように見せる */
  function buildSkirt() {
    if (skirt) { group.remove(skirt); skirt.geometry.dispose(); }
    const { nx, ny } = M, pos = terrain.geometry.attributes.position.array, ring = [];
    const bottom = Math.max(3, relief * 0.08);
    for (let i = 0; i < nx; i++) ring.push(i);
    for (let j = 1; j < ny; j++) ring.push(j * nx + nx - 1);
    for (let i = nx - 2; i >= 0; i--) ring.push((ny - 1) * nx + i);
    for (let j = ny - 2; j > 0; j--) ring.push(j * nx);
    ring.push(0);
    const v = [];
    for (let t = 0; t < ring.length - 1; t++) {
      const a = ring[t], b = ring[t + 1];
      if (ground[a] !== ground[a] || ground[b] !== ground[b]) continue;
      const P = (p, y) => [pos[p * 3], y, pos[p * 3 + 2]];
      const at = P(a, pos[a * 3 + 1]), bt = P(b, pos[b * 3 + 1]), ab = P(a, -bottom), bb = P(b, -bottom);
      v.push(...at, ...ab, ...bt, ...bt, ...ab, ...bb);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(v), 3));
    geo.computeVertexNormals();
    skirt = new THREE.Mesh(geo, skirtMat);
    group.add(skirt);
  }
  function clearTerrain() {
    clearRoads();
    for (const o of [terrain, skirt]) if (o) { group.remove(o); o.geometry.dispose(); }
    terrain = skirt = null;
  }
  /** 地形の模様（2D の層を描いた絵）を貼り替える */
  function setTexture(canvas) {
    if (material.map) material.map.dispose();
    const t = new THREE.CanvasTexture(canvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = renderer.capabilities.getMaxAnisotropy();
    material.map = t;
    material.needsUpdate = true;
    render();
  }

  /**
   * 路線（Ver.1.31・段階②）。spec：
   *  lines   [{pts:[[x, y, 路面高]], cols:[区間ごとの色], width:幅員, edge:縁の色}]（路線と踊り場）
   *  stripes [{x, y, z, ang:路線の向き(rad), len:長さ, depth:奥行き, color}]（横断溝・踊り場の止め線。路線を横切る帯）
   *  marks   [{x, y, z, type:'sb'|'ford'}]（SB 記号・洗い越しのひし形）
   * 地形は路面の高さに削り・盛り、その上に帯と、のり面（切土・盛土）の面を重ねる。
   */
  function setRoads(spec) {
    if (!terrain) return;
    clearRoads();
    const key = spec.lines.map((l) => { const a = l.pts[0], b = l.pts[l.pts.length - 1]; return [l.width, l.pts.length, a[0], a[1], a[2], b[0], b[1], b[2]].join(','); }).join(';');
    if (key !== carvedKey) { carve(spec.lines); carvedKey = key; }
    if (spec.lines.length) {
      ribbon = new THREE.Mesh(ribbonGeometry(spec.lines), ribbonMat);
      slopes = new THREE.Mesh(slopeGeometry(spec.lines), slopeMat);
      group.add(ribbon, slopes);
    }
    if (spec.stripes.length) { stripes = new THREE.Mesh(stripeGeometry(spec.stripes), stripeMat); group.add(stripes); }
    for (const q of spec.marks) {
      // 手前の山に隠れる所は隠す（奥行きで判定）。記号は点から上へ立てる（地図のピンのように。後ろの斜面に下半分が埋もれないように）
      const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: markTex[q.type], sizeAttenuation: false }));
      s.center.set(0.5, 0);
      const [X, Y, Z] = toLocal(q.x, q.y, q.z);
      s.position.set(X, 0, Z);
      s.userData.y = Y + MARK_LIFT;
      s.renderOrder = 10;
      marks.add(s);
    }
    placeMarks();
    render();
  }
  function clearRoads() {
    for (const o of [ribbon, slopes, stripes]) if (o) { group.remove(o); o.geometry.dispose(); }
    ribbon = slopes = stripes = null;
    for (const s of marks.children.slice()) { marks.remove(s); s.material.dispose(); }
  }
  /** 記号の位置（高さの強調に合わせる）と大きさ（画面上で一定の画素数。markTexture の w・h） */
  function placeMarks() {
    const unit = 2 * Math.tan(THREE.MathUtils.degToRad(FOV / 2)) / Math.max(1, host.clientHeight);
    for (const s of marks.children) {
      const t = s.material.map.userData;
      s.position.y = s.userData.y * exag;
      s.scale.set(t.w * unit, t.h * unit, 1);
    }
  }
  /** のり面の高さ：路面の端から水平に e m 離れた所（路面高 r、元の地盤高 g） */
  const slopeZ = (r, g, e) => (g > r ? Math.min(g, r + e / CUT_SLOPE) : Math.max(g, r - e / (r - g > FILL_HIGH ? FILL_SLOPE_HIGH : FILL_SLOPE)));
  /** 元の地盤高（3D の座標 X, Z。双一次補間。範囲外・データなしは NaN） */
  function groundAt(X, Z) {
    const fi = (X + M.W / 2) / M.step, fj = (Z + M.D / 2) / M.step;
    const i = Math.floor(fi), j = Math.floor(fj);
    if (i < 0 || j < 0 || i >= M.nx - 1 || j >= M.ny - 1) return NaN;
    const u = fi - i, v = fj - j, p = j * M.nx + i;
    return (ground[p] * (1 - u) + ground[p + 1] * u) * (1 - v) + (ground[p + M.nx] * (1 - u) + ground[p + M.nx + 1] * u) * v;
  }
  /**
   * 路線の通る所の地形を削る（切土の所だけ下げる）。のり面そのものは slopeGeometry で細かく描くので（地形の格子は 1m 以上で、
   * 高さ 1m 前後ののり面は格子では表せない）、地形はそれより下に置いて、帯とのり面を隠さないようにする：
   * 路面（幅員＋縁取り）と格子1つ分の外までは路面高以下、その外は格子1つ分外へずらした 1:0.6 の面以下。
   * 盛土の所は元の地形のまま（盛土ののり面がその上に載る）。頂点ごとに最も近い路線を使う。
   */
  function carve(lines) {
    const { nx, ny, step, W, D } = M, N = nx * ny;
    const geo = terrain.geometry, pa = geo.attributes.position.array;
    for (let p = 0; p < N; p++) pa[p * 3 + 1] = ground[p] === ground[p] ? ground[p] : 0;
    if (lines.length) {
      const best = new Float32Array(N).fill(Infinity), zr = new Float32Array(N), flat = new Float32Array(N);
      for (const l of lines) {
        const f = l.width / 2 + EDGE + step, R = f + REACH;
        const q = l.pts.map(([x, y, z]) => toLocal(x, y, z));
        for (let k = 0; k < q.length - 1; k++) {
          const [ax, ay, az] = q[k], [bx, by, bz] = q[k + 1], dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz;
          const i0 = Math.max(0, Math.floor((Math.min(ax, bx) - R + W / 2) / step)), i1 = Math.min(nx - 1, Math.ceil((Math.max(ax, bx) + R + W / 2) / step));
          const j0 = Math.max(0, Math.floor((Math.min(az, bz) - R + D / 2) / step)), j1 = Math.min(ny - 1, Math.ceil((Math.max(az, bz) + R + D / 2) / step));
          for (let j = j0; j <= j1; j++) {
            const Z = j * step - D / 2;
            for (let i = i0; i <= i1; i++) {
              const X = i * step - W / 2, p = j * nx + i;
              const t = L2 ? Math.min(1, Math.max(0, ((X - ax) * dx + (Z - az) * dz) / L2)) : 0;
              const d = Math.hypot(ax + dx * t - X, az + dz * t - Z);
              if (d < R && d < best[p]) { best[p] = d; zr[p] = ay + (by - ay) * t; flat[p] = f; }
            }
          }
        }
      }
      for (let p = 0; p < N; p++) {
        const g = ground[p];
        if (best[p] === Infinity || g !== g) continue;
        pa[p * 3 + 1] = Math.min(g, zr[p] + Math.max(0, best[p] - flat[p]) / CUT_SLOPE);
      }
    }
    geo.attributes.position.needsUpdate = true;
    geo.computeVertexNormals();
    buildSkirt();
  }
  /** 各点で路線に直交する水平の向き。前後 3点（約3m）から求める（探索の格子の階段状の折れで向きが振れないように） */
  function normals(q) {
    const n = q.length;
    return q.map((_, k) => {
      const a = q[Math.max(0, k - 3)], b = q[Math.min(n - 1, k + 3)], dx = b[0] - a[0], dz = b[2] - a[2], L = Math.hypot(dx, dz) || 1;
      return [-dz / L, dx / L];
    });
  }
  /** 路線の帯：中央＝路面（幅員どおり。区間ごとの色）、両側＝縁取り（edge の色） */
  function ribbonGeometry(lines) {
    const pos = [], col = [], c = new THREE.Color(), e = new THREE.Color();
    for (const l of lines) {
      const q = l.pts.map(([x, y, z]) => toLocal(x, y, z)), n = q.length;
      if (n < 2) continue;
      const nrm = normals(q);
      const hw = l.width / 2, offs = [hw + EDGE, hw, -hw, -hw - EDGE];
      const P = (k, o) => [q[k][0] + nrm[k][0] * o, q[k][1] + LIFT, q[k][2] + nrm[k][1] * o];
      e.set(l.edge);
      for (let k = 0; k < n - 1; k++) {
        c.set(l.cols[k]);
        for (let s = 0; s < 3; s++) {
          const A = P(k, offs[s]), B = P(k, offs[s + 1]), C = P(k + 1, offs[s]), Dd = P(k + 1, offs[s + 1]);
          pos.push(...A, ...B, ...C, ...C, ...B, ...Dd);
          const cc = s === 1 ? c : e;
          for (let t = 0; t < 6; t++) col.push(cc.r, cc.g, cc.b);
        }
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(col), 3));
    return geo;
  }
  /**
   * のり面：帯の外側（縁取りの外）から、切土 1:0.6・盛土 1:1.0（2m 超 1:1.2）で元の地盤に届く所までの面。
   * 点ごとに左右の横断を 0.2m 刻みで調べ（地形の格子より細かい）、のり面の幅を路線に沿った前後 3点の中央値にする（地形の細かな凸凹でぎざぎざにしない）。
   * 急斜面で REACH 以内に地盤へ届かない盛土は、のり面をそこで止める（構造物が要る所）。
   * 切土＝淡い茶、盛土＝濃い茶。のり面のない所は幅 0
   */
  function slopeGeometry(lines) {
    const pos = [], col = [], cut = new THREE.Color(SLOPE_TINT.cut), fill = new THREE.Color(SLOPE_TINT.fill);
    for (const l of lines) {
      const q = l.pts.map(([x, y, z]) => toLocal(x, y, z)), n = q.length;
      if (n < 2) continue;
      const t0 = l.width / 2 + EDGE;
      const nrm = normals(q);
      for (const side of [1, -1]) {
        // のり面の幅（切土は正、盛土は負）
        const w = q.map((c, k) => {
          const nx = nrm[k][0] * side, nz = nrm[k][1] * side, r = c[1];
          let sign = 0, e = 0;
          for (; e <= REACH; e += 0.2) {
            const g = groundAt(c[0] + nx * (t0 + e), c[2] + nz * (t0 + e));
            if (g !== g) break;
            if (!sign) { if (Math.abs(g - r) < 0.05) break; sign = g > r ? 1 : -1; }
            if (Math.abs(slopeZ(r, g, e) - g) < 0.01) break;
          }
          return sign * e;
        });
        const P = (k, e) => {   // 路面の端から e m の、のり面上の点
          const X = q[k][0] + nrm[k][0] * side * (t0 + e), Z = q[k][2] + nrm[k][1] * side * (t0 + e), g = groundAt(X, Z), r = q[k][1];
          return [X, g === g ? slopeZ(r, g, e) : r, Z];
        };
        const rows = w.map((_, k) => {
          const e = w.slice(Math.max(0, k - 3), k + 4).sort((a, b) => a - b);
          const m = e[e.length >> 1];
          return [P(k, 0), P(k, Math.abs(m)), m >= 0 ? cut : fill, Math.abs(m) > 0.05];
        });
        for (let k = 0; k < n - 1; k++) {
          const A = rows[k], B = rows[k + 1];
          if (!A[3] && !B[3]) continue;
          pos.push(...A[0], ...A[1], ...B[0], ...B[0], ...A[1], ...B[1]);
          for (const c of [A[2], A[2], B[2], B[2], A[2], B[2]]) col.push(c.r, c.g, c.b);
        }
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(col), 3));
    geo.computeVertexNormals();
    return geo;
  }
  /** 路線を横切る短い帯（横断溝・踊り場の止め線）。路面より少し上に置く */
  function stripeGeometry(list) {
    const pos = [], col = [], c = new THREE.Color();
    for (const s of list) {
      const [X, Y, Z] = toLocal(s.x, s.y, s.z), y = Y + LIFT * 2;
      const ux = Math.cos(s.ang), uz = -Math.sin(s.ang);   // 路線の向き（北＝−Z）
      const vx = -uz, vz = ux;                             // それに直交する向き
      const a = s.len / 2, b = s.depth / 2;
      const P = (p, q) => [X + vx * p + ux * q, y, Z + vz * p + uz * q];
      pos.push(...P(-a, -b), ...P(a, -b), ...P(-a, b), ...P(-a, b), ...P(a, -b), ...P(a, b));
      c.set(s.color);
      for (let t = 0; t < 6; t++) col.push(c.r, c.g, c.b);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(col), 3));
    return geo;
  }

  /** 高さの強調（1.0／1.5／2.0倍）。注視点とカメラの高さも同じ倍率で伸ばす（地形と一緒に伸ばすので、近づいて見ていても地面の下に入らない） */
  function setExaggeration(k) {
    const r = k / exag;
    exag = k;
    group.scale.y = k;
    placeMarks();
    controls.target.y *= r;
    camera.position.y *= r;
    controls.update();
    render();
  }
  /** 全体を見渡す鳥瞰（南の上空から北を向き、少し斜めから）。範囲を包む球が画面の縦・横どちらにも収まる距離にする */
  function resetView() {
    const h = relief * exag;
    controls.target.set(0, h * 0.35, 0);
    const half = THREE.MathUtils.degToRad(FOV / 2), hHalf = Math.atan(Math.tan(half) * camera.aspect);
    const R = Math.hypot(width, depth, h) / 2;
    const dist = 0.9 * R / Math.sin(Math.min(half, hHalf)),   // 球は実際の形より大きいので少し寄せる
      polar = THREE.MathUtils.degToRad(52), az = THREE.MathUtils.degToRad(-18);
    camera.position.set(
      dist * Math.sin(polar) * Math.sin(az),
      h * 0.35 + dist * Math.cos(polar),
      dist * Math.sin(polar) * Math.cos(az),
    );
    controls.update();
    render();
  }
  /**
   * 画像の保存：今の画面の絵の下に、白い帯（lines の各行：題名・凡例・注意書き・出典など）を付け、左下に北の方位記号を描いた PNG の Blob を返す
   */
  function snapshot(lines) {
    render();
    const src = renderer.domElement, s = renderer.getPixelRatio();
    const lineH = Math.round(17 * s), pad = Math.round(10 * s);
    const out = document.createElement('canvas'), g = out.getContext('2d');
    const font = `${Math.round(12 * s)}px system-ui, -apple-system, "Hiragino Sans", "Yu Gothic", sans-serif`;
    g.font = font;
    // 画像の幅に収まらない行は折り返す（1文字ずつ測る）
    const rows = lines.flatMap((t) => {
      const res = [];
      let cur = '';
      for (const ch of t) { if (cur && g.measureText(cur + ch).width > src.width - pad * 2) { res.push(cur); cur = '　' + ch; } else cur += ch; }
      return res.concat(cur);
    });
    const band = pad * 2 + lineH * rows.length;
    out.width = src.width; out.height = src.height + band;
    g.drawImage(src, 0, 0);
    drawNorth(g, Math.round(34 * s), src.height - Math.round(36 * s), Math.round(22 * s), controls.getAzimuthalAngle());
    g.fillStyle = '#fff';
    g.fillRect(0, src.height, out.width, band);
    g.fillStyle = '#3a4640';
    g.textBaseline = 'top';
    g.font = font;   // 大きさを変えると設定が消えるので、もう一度
    rows.forEach((t, i) => g.fillText(t, pad, src.height + pad + i * lineH));
    return new Promise((resolve) => out.toBlob(resolve, 'image/png'));
  }
  function dispose() {
    ro.disconnect();
    controls.dispose();
    clearTerrain();
    if (material.map) material.map.dispose();
    for (const m of [material, skirtMat, ribbonMat, slopeMat, stripeMat]) m.dispose();
    for (const t of Object.values(markTex)) t.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    renderer.domElement.remove();
  }
  resize();
  return {
    maxTexture: renderer.capabilities.maxTextureSize,
    setTerrain, setTexture, setRoads, setExaggeration, resetView, snapshot, dispose,
  };
}

/** 記号の絵（2D の地図と同じ意匠）：SB＝濃い灰色の角丸に白字、洗い越し＝青いひし形に白い縁。userData に画面上の大きさ（px） */
function markTexture(type) {
  const k = 4, c = document.createElement('canvas'), g = c.getContext('2d');
  const [w, h] = type === 'sb' ? [30, 18] : [18, 18];
  c.width = w * k; c.height = h * k;
  g.scale(k, k);
  g.lineWidth = 1.6; g.strokeStyle = '#fff';
  if (type === 'sb') {
    g.beginPath(); g.roundRect(1, 1, w - 2, h - 2, (h - 2) / 2);
    g.fillStyle = '#343a40'; g.fill(); g.stroke();
    g.font = 'bold 10px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillStyle = '#fff'; g.fillText('SB', w / 2, h / 2 + 0.5);
  } else {
    g.beginPath(); g.moveTo(w / 2, 1.5); g.lineTo(w - 1.5, h / 2); g.lineTo(w / 2, h - 1.5); g.lineTo(1.5, h / 2); g.closePath();
    g.fillStyle = '#1971c2'; g.fill(); g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.userData = { w, h };
  return t;
}

/** 北の方位記号（画像の保存用。画面では HTML の記号を回す） */
function drawNorth(g, cx, cy, r, rad) {
  g.save();
  g.translate(cx, cy);
  g.fillStyle = 'rgba(255,255,255,.85)';
  g.beginPath(); g.arc(0, 0, r, 0, Math.PI * 2); g.fill();
  g.strokeStyle = '#1f2a24'; g.lineWidth = Math.max(1, r / 14); g.stroke();
  g.rotate(rad);
  g.fillStyle = '#c92a2a';
  g.beginPath(); g.moveTo(0, -r * 0.78); g.lineTo(r * 0.3, r * 0.05); g.lineTo(-r * 0.3, r * 0.05); g.closePath(); g.fill();
  g.fillStyle = '#1f2a24';
  g.beginPath(); g.moveTo(0, r * 0.62); g.lineTo(r * 0.3, r * 0.05); g.lineTo(-r * 0.3, r * 0.05); g.closePath(); g.fill();
  g.font = `bold ${Math.round(r * 0.55)}px system-ui, sans-serif`;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillStyle = '#c92a2a';
  g.fillText('N', 0, -r * 1.25);
  g.restore();
}
