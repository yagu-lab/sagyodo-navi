/*
 * 作業道NAVI 3D表示（Ver.1.30〜）
 *  2D の地図とは別の画面で、地形と路線を立体に表示する（Three.js。lib/three.min.js をローカルから読む）。
 *  地形の高さは Worker の mesh、地形の模様は 2D の層を描いた1枚の絵（app.js の drapeImage）、
 *  路線は app.js の roads3D（路面の高さ・幅員・色・踊り場・排水施設）を受け取る。
 *  座標：東＝+X、上＝+Y、南＝+Z（北＝−Z）。範囲の中心を原点、高さは範囲の最低点を 0 にする。
 *  視点は鳥瞰（左ドラッグ＝回転・傾き、右ドラッグ＝移動、ホイール＝拡大・縮小）。描くのは操作したときだけ。
 *  Ver.1.32 から、2D と同じく地形をクリックして点（起点・経由点・終点）を置ける：短いクリック＝点の配置・路線の選択、
 *  点のドラッグ＝点の移動、点の右クリック＝削除。地形上の位置は、カーソルの光線と地形の交点（pick）を平面直角座標に戻して app に渡す。
 */
import * as THREE from '../lib/three.min.js';

const FOV = 40;
// 路線の帯と、地形を路面の高さに削る・盛るときの形（Ver.1.31）
//  のり面の勾配は指針 第2-4・仕様書 第6条：切土 6分（1:0.6）、盛土 1割（1:1.0）・盛土高 2m 超は 1割2分（1:1.2）
const CUT_SLOPE = 0.6, FILL_SLOPE = 1.0, FILL_SLOPE_HIGH = 1.2, FILL_HIGH = 2;
const REACH = 12;        // 路面の端からのり面を作る最大の水平距離 m（それより遠い地形は変えない）
const EDGE = 0.4;        // 帯の両側の白い縁取り m（路面の色が地形の模様に紛れないように）
const LIFT = 0.05;       // 帯を路面からわずかに浮かせる m（地形とのちらつきを防ぐ。描く順の補正と併用）
const MARK_LIFT = 0.5;   // 記号（SB・洗い越し・点のピン）を路面から浮かせる m
const CLICK_PX = 5;      // 押してから離すまでの動きがこれ以下ならクリック（点の配置・選択）、超えればドラッグ（視点の操作・点の移動）
const GLOW_PX = 10, GLOW_WHITE = 3.5, GLOW_LIFT = 4;   // 選択中の路線の光彩：帯の外の幅 px（うち白い縁取り）、奥行きを手前に寄せる長さ m
export const SLOPE_TINT = { cut: '#e2a85c', fill: '#9a6f3c' };   // 切土・盛土ののり面の色（凡例にも使う）

/** WebGL2（Three.js が必要とする機能）が使えるか */
export function supported() {
  try { return !!document.createElement('canvas').getContext('webgl2'); } catch (e) { return false; }
}

/**
 * host（地図の上にかぶせる要素）に 3D の画面を作る。
 * opts.onNorth(rad)：北の向き（画面上の上から時計回りの角度）が変わったら呼ぶ。方位記号を回すため。
 * マウス操作（Ver.1.32）。hit＝カーソルの下の地形の点 {x, y（平面直角座標 m）, mpp（画面 1px に当たる長さ m）, dist}（空なら null）、key＝点のピンの印：
 *  opts.onClick(hit, key)・opts.onContext(hit, key)：短い左・右クリック
 *  opts.onDrag(key, hit, 'move'|'end')：ピンのドラッグ。{p:[x, y]（吸い付いた位置）, tag} を返す
 *  opts.onHover(hit, key)：ボタンを押さずに動かしたとき（null, null＝画面の外）。{cursor, tag（吹き出しの文字）, snap:[x, y]（吸い付く位置の輪）} を返す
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
  const pins = new THREE.Group();    // 点のピン（起点・経由点・終点）。並びの後ろほど前面（クリックで先に当たる）
  scene.add(pins);
  const pinTex = new Map();          // ピンの絵（色・文字・大きさごとに使い回す）
  const ring = new THREE.Sprite(new THREE.SpriteMaterial({ map: ringTexture(), sizeAttenuation: false, depthTest: false }));   // 吸い付く位置の輪
  ring.visible = false;
  ring.renderOrder = 30;
  scene.add(ring);
  const tag = document.createElement('div');   // カーソルのそばの吹き出し（「幹線から分岐」「クリックで選択：○○」）
  tag.className = 'v3d-tag';
  tag.hidden = true;
  host.appendChild(tag);
  const material = new THREE.MeshLambertMaterial({ color: 0xffffff });
  const skirtMat = new THREE.MeshLambertMaterial({ color: 0xc2ad8c, side: THREE.DoubleSide });
  // 帯・横断溝は地形の上に重ねるので、奥行きを手前に補正して描く（ちらつき防止）
  const flatMat = (k) => new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2 * k, polygonOffsetUnits: -4 * k });
  const ribbonMat = flatMat(1), stripeMat = flatMat(2);
  // のり面は陰影を付けて立体に見せる。帯より奥（補正を弱く）に描く
  const slopeMat = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 });
  /*
   * 選択中の路線の光彩（Ver.1.32。2D の選択の強調と同じ考え）：帯のまわりに、画面上で一定の幅の白い縁取り（GLOW_WHITE px）と
   * 種類の色のぼかし（GLOW_PX px）。帯の幅は画面上の大きさに直して足すので、近づいても帯に隠れない。
   * 奥行きだけ GLOW_LIFT m 手前に寄せて（画面上の位置は変わらない）、路線の脇ののり面には隠れず、手前の山には隠れるようにする。
   * 地形・のり面の後、帯の前に描く（不透明の組で重ねる順を決め、色だけ混ぜる）
   */
  const glowMat = new THREE.ShaderMaterial({
    uniforms: { res: { value: new THREE.Vector2(1, 1) }, rib: { value: 2 }, color: { value: new THREE.Color() } },
    vertexShader: `
      uniform vec2 res; uniform float rib;
      attribute vec3 prev; attribute vec3 next; attribute float side;
      varying float vPx; varying float vRib;
      vec4 clipOf(vec3 p, float k) { vec4 m = modelViewMatrix * vec4(p, 1.0); return projectionMatrix * vec4(m.xyz * k, 1.0); }
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        float k = max(0.05, 1.0 - ${GLOW_LIFT.toFixed(1)} / length(mv.xyz));
        vec4 c = projectionMatrix * vec4(mv.xyz * k, 1.0), a = clipOf(prev, k), b = clipOf(next, k);
        vec2 d = (b.xy / b.w - a.xy / a.w) * res;
        d = length(d) > 1e-6 ? normalize(d) : vec2(1.0, 0.0);
        float ribPx = rib * res.y * 0.5 * projectionMatrix[1][1] / max(1e-3, -mv.z), hw = ribPx + ${GLOW_PX.toFixed(1)};
        c.xy += vec2(-d.y, d.x) * side * hw * 2.0 / res * c.w;
        vPx = side * hw; vRib = ribPx;
        gl_Position = c;
      }`,
    fragmentShader: `
      uniform vec3 color; varying float vPx; varying float vRib;
      void main() {
        gl_FragColor = abs(vPx) - vRib < ${GLOW_WHITE.toFixed(1)} ? vec4(1.0, 1.0, 1.0, 0.95) : vec4(color, 0.4);
        #include <colorspace_fragment>
      }`,
    depthWrite: false, blending: THREE.CustomBlending, side: THREE.DoubleSide,
  });
  const markTex = { sb: markTexture('sb'), ford: markTexture('ford') };
  let terrain = null, skirt = null, ribbon = null, slopes = null, stripes = null, glow = null;
  let M = null, ground = null;   // M：地形の格子 {nx, ny, step, x0, y0, W, D, base}、ground：元の地盤の高さ（データなしは NaN）
  let carvedKey = '';           // 地形を削った路線の形の印（色・選択だけが変わったときは削り直さない）
  let width = 1, depth = 1, relief = 1, exag = 1;   // 範囲の東西・南北の長さ、高低差（m）、高さの強調
  let down = null;   // マウスのボタンを押している間 {sx, sy, button, moved, key（ピン）, off（カーソルからピンの先端まで）, hit（ドラッグの最後の位置）}
  let hoverXY = null, hoverRaf = 0;   // ボタンを押さずに動かしたときのカーソルの位置、その処理の予約

  const render = () => {
    renderer.render(scene, camera);
    if (opts.onNorth) opts.onNorth(controls.getAzimuthalAngle());
  };
  controls.addEventListener('change', () => { render(); if (hoverXY && !down) queueHover(...hoverXY); });   // 視点が変われば吹き出しも合わせ直す
  const resize = () => {
    const w = Math.max(1, host.clientWidth), h = Math.max(1, host.clientHeight);
    renderer.setSize(w, h);
    glowMat.uniforms.res.value.set(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    placeMarks();
    render();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(host);

  /** 平面直角座標（m）と標高 → 3D の座標 [X, Y, Z] */
  const toLocal = (x, y, z) => [x - M.x0 - M.W / 2, z - M.base, M.y0 - y - M.D / 2];
  /** 3D の座標 X, Z → 平面直角座標 [x, y] */
  const toPlane = (X, Z) => [X + M.x0 + M.W / 2, M.y0 - Z - M.D / 2];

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
   *  lines   [{pts:[[x, y, 路面高]], cols:[区間ごとの色], width:幅員}]（路線と踊り場）
   *  stripes [{x, y, z, ang:路線の向き(rad), len:長さ, depth:奥行き, color}]（横断溝・踊り場の止め線。路線を横切る帯）
   *  marks   [{x, y, z, type:'sb'|'ford'}]（SB 記号・洗い越しのひし形）
   *  glow    {lines:[[[x, y, 路面高]]], width, color}（選択中の路線と踊り場。光彩で強調）か null
   * 地形は路面の高さに削り・盛り、その上に帯と、のり面（切土・盛土）の面を重ねる。
   */
  function setRoads(spec) {
    if (!terrain) return;
    clearRoads();
    const key = spec.lines.map((l) => { const a = l.pts[0], b = l.pts[l.pts.length - 1]; return [l.width, l.pts.length, a[0], a[1], a[2], b[0], b[1], b[2]].join(','); }).join(';');
    if (key !== carvedKey) { carve(spec.lines); carvedKey = key; pins.children.forEach(placePin); }
    if (spec.lines.length) {
      ribbon = new THREE.Mesh(ribbonGeometry(spec.lines), ribbonMat);
      slopes = new THREE.Mesh(slopeGeometry(spec.lines), slopeMat);
      ribbon.renderOrder = 2;
      group.add(ribbon, slopes);
    }
    if (spec.glow) {
      glowMat.uniforms.rib.value = spec.glow.width / 2 + EDGE;
      glowMat.uniforms.color.value.set(spec.glow.color);
      glow = new THREE.Mesh(glowGeometry(spec.glow.lines), glowMat);
      glow.renderOrder = 1;
      glow.frustumCulled = false;   // 頂点を画面の上で広げるので、元の形で画面の外と判定しない
      group.add(glow);
    }
    if (spec.stripes.length) { stripes = new THREE.Mesh(stripeGeometry(spec.stripes), stripeMat); stripes.renderOrder = 3; group.add(stripes); }
    for (const q of spec.marks) {
      // 手前の山に隠れる所は隠す（奥行きで判定）。記号は点から上へ立てる（地図のピンのように。後ろの斜面に下半分が埋もれないように）
      const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: markTex[q.type], sizeAttenuation: false }));
      s.center.set(0.5, 0);
      const [X, Y, Z] = toLocal(q.x, q.y, q.z);
      s.position.set(X, 0, Z);
      s.userData.h = Y + MARK_LIFT;
      s.renderOrder = 10;
      marks.add(s);
    }
    placeMarks();
    render();
  }
  /**
   * 点のピン（Ver.1.32）。list：[{key, x, y, z（路面高。分からなければ null）, color, label, small, stroke}]（app の markerList と同じ色・文字）。
   * 同じ印のピンは使い回して位置だけ直す（ドラッグ中に何度も呼ばれるため）
   */
  function setPins(list) {
    const old = new Map(pins.children.map((s) => [s.userData.key, s]));
    pins.remove(...pins.children);
    for (const q of list) {
      const tk = [q.color, q.label, q.small, q.stroke].join('|');
      if (!pinTex.has(tk)) pinTex.set(tk, pinTexture(q));
      let s = old.get(q.key);
      if (s && s.material.map !== pinTex.get(tk)) { s.material.dispose(); s = null; }
      if (!s) {
        s = new THREE.Sprite(new THREE.SpriteMaterial({ map: pinTex.get(tk), sizeAttenuation: false }));
        s.center.set(0.5, 0);   // 先端（絵の下端）が点の位置
        s.renderOrder = 20;
      }
      old.delete(q.key);
      Object.assign(s.userData, { key: q.key, x: q.x, y: q.y, z: q.z });
      if (terrain) placePin(s);
      pins.add(s);
    }
    for (const s of old.values()) s.material.dispose();
    placeMarks();
    render();
  }
  /** ピンの高さ：今の地形（削った後）と路面高の高い方の少し上 */
  function placePin(s) {
    const u = s.userData, [X, , Z] = toLocal(u.x, u.y, 0), h = heightAt(X, Z);
    s.position.set(X, 0, Z);
    u.h = Math.max(h === h ? h : 0, u.z == null ? -Infinity : u.z - M.base) + MARK_LIFT;
  }
  /** ドラッグ中のピンをその場で動かす（app の点の更新を待たずに、カーソルに付いてくるように） */
  function movePin(key, p) {
    const s = pins.children.find((c) => c.userData.key === key);
    if (!s) return;
    s.userData.x = p[0]; s.userData.y = p[1]; s.userData.z = null;
    placePin(s);
    placeMarks();
    render();
  }
  /** 吸い付く位置の輪（null で隠す） */
  function setRing(p) {
    const show = !!(p && terrain);
    if (show) {
      const [X, , Z] = toLocal(p[0], p[1], 0), h = heightAt(X, Z);
      ring.position.set(X, 0, Z);
      ring.userData.h = (h === h ? h : 0) + MARK_LIFT;
      placeMarks();
    }
    if (show || ring.visible) { ring.visible = show; render(); }
  }
  function clearRoads() {
    for (const o of [ribbon, slopes, stripes, glow]) if (o) { group.remove(o); o.geometry.dispose(); }
    ribbon = slopes = stripes = glow = null;
    for (const s of marks.children.slice()) { marks.remove(s); s.material.dispose(); }
  }
  /** 記号・ピン・輪の位置（高さの強調に合わせる）と大きさ（画面上で一定の画素数。絵の userData の w・h） */
  function placeMarks() {
    const unit = 2 * Math.tan(THREE.MathUtils.degToRad(FOV / 2)) / Math.max(1, host.clientHeight);
    for (const s of [...marks.children, ...pins.children, ring]) {
      const t = s.material.map.userData;
      s.position.y = (s.userData.h || 0) * exag;
      s.scale.set(t.w * unit, t.h * unit, 1);
    }
  }
  /** のり面の高さ：路面の端から水平に e m 離れた所（路面高 r、元の地盤高 g） */
  const slopeZ = (r, g, e) => (g > r ? Math.min(g, r + e / CUT_SLOPE) : Math.max(g, r - e / (r - g > FILL_HIGH ? FILL_SLOPE_HIGH : FILL_SLOPE)));
  /**
   * 格子の値の双一次補間（3D の座標 X, Z。範囲外・データなしは NaN）。arr[p×k＋o] を使う：
   * 元の地盤高＝groundAt（ground）、今の地形（路線で削った後）の高さ＝heightAt（地形の頂点の y）
   */
  function bilerp(X, Z, arr, k, o) {
    const fi = (X + M.W / 2) / M.step, fj = (Z + M.D / 2) / M.step;
    if (!(fi >= 0 && fj >= 0 && fi <= M.nx - 1 && fj <= M.ny - 1)) return NaN;
    const i = Math.min(M.nx - 2, Math.floor(fi)), j = Math.min(M.ny - 2, Math.floor(fj)), u = fi - i, v = fj - j, p = j * M.nx + i, q = p + M.nx;
    if (ground[p] !== ground[p] || ground[p + 1] !== ground[p + 1] || ground[q] !== ground[q] || ground[q + 1] !== ground[q + 1]) return NaN;
    const a = (n) => arr[n * k + o];
    return (a(p) * (1 - u) + a(p + 1) * u) * (1 - v) + (a(q) * (1 - u) + a(q + 1) * u) * v;
  }
  const groundAt = (X, Z) => bilerp(X, Z, ground, 1, 0);
  const heightAt = (X, Z) => bilerp(X, Z, terrain.geometry.attributes.position.array, 3, 1);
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
  /** 路線の帯：中央＝路面（幅員どおり。区間ごとの色）、両側＝白い縁取り */
  function ribbonGeometry(lines) {
    const pos = [], col = [], c = new THREE.Color(), e = new THREE.Color(0xffffff);
    for (const l of lines) {
      const q = l.pts.map(([x, y, z]) => toLocal(x, y, z)), n = q.length;
      if (n < 2) continue;
      const nrm = normals(q);
      const hw = l.width / 2, offs = [hw + EDGE, hw, -hw, -hw - EDGE];
      const P = (k, o) => [q[k][0] + nrm[k][0] * o, q[k][1] + LIFT, q[k][2] + nrm[k][1] * o];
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
  /** 光彩の形：点ごとに中心と左右（side −1・0・+1）の3つの頂点。左右へは画面の上で広げる（glowMat）ので、前後の点も持たせる */
  function glowGeometry(lines) {
    const pos = [], prev = [], next = [], side = [], idx = [];
    for (const pts of lines) {
      const q = pts.map(([x, y, z]) => toLocal(x, y, z)), n = q.length, b = pos.length / 3;
      if (n < 2) continue;
      q.forEach((c, k) => {
        const a = q[Math.max(0, k - 1)], d = q[Math.min(n - 1, k + 1)];
        for (const sd of [-1, 0, 1]) { pos.push(c[0], c[1] + LIFT, c[2]); prev.push(a[0], a[1] + LIFT, a[2]); next.push(d[0], d[1] + LIFT, d[2]); side.push(sd); }
      });
      for (let k = 0; k < n - 1; k++) {
        const L = b + k * 3, C = L + 1, R = L + 2;
        idx.push(L, C, L + 3, C, C + 3, L + 3, C, R, C + 3, R, R + 3, C + 3);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    geo.setAttribute('prev', new THREE.BufferAttribute(new Float32Array(prev), 3));
    geo.setAttribute('next', new THREE.BufferAttribute(new Float32Array(next), 3));
    geo.setAttribute('side', new THREE.BufferAttribute(new Float32Array(side), 1));
    geo.setIndex(idx);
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

  /* ---------------- マウス操作（Ver.1.32） ---------------- */
  const raycaster = new THREE.Raycaster(), ndc = new THREE.Vector2(), v3 = new THREE.Vector3();
  /**
   * 画面の点（host の左上からの px）の下にある地形の点。光線を地形の範囲の箱で切り、水平に格子の半分ずつ進めて
   * 地形（路線で削った後。高さの強調を戻して比べる）より下に入った所を二分法で詰める。地形に当たらなければ null。
   * mpp は画面 1px に当たる地面の長さ（斜めに見下ろすと奥行き方向に長くなるので、見下ろす角で割る）
   */
  function pick(sx, sy) {
    if (!terrain) return null;
    const w = host.clientWidth, h = host.clientHeight;
    raycaster.setFromCamera(ndc.set(sx / w * 2 - 1, 1 - sy / h * 2), camera);
    const o = raycaster.ray.origin, d = raycaster.ray.direction, oy = o.y / exag, dy = d.y / exag;
    let t0 = 0, t1 = Infinity;
    const slab = (a, da, lo, hi) => {
      if (Math.abs(da) < 1e-12) return a >= lo && a <= hi;
      const p = (lo - a) / da, q = (hi - a) / da;
      t0 = Math.max(t0, Math.min(p, q)); t1 = Math.min(t1, Math.max(p, q));
      return t0 <= t1;
    };
    if (!slab(o.x, d.x, -M.W / 2, M.W / 2) || !slab(o.z, d.z, -M.D / 2, M.D / 2) || !slab(oy, dy, -1, relief + 5)) return null;
    const f = (t) => oy + dy * t - heightAt(o.x + d.x * t, o.z + d.z * t);   // 光線の高さ − 地形の高さ（データなしは NaN）
    const dt = M.step / 2 / Math.max(Math.hypot(d.x, d.z), 1e-9);
    let tp = t0, fp = f(t0), hit = -1;
    for (let t = t0; hit < 0; t += dt) {
      const tt = Math.min(t, t1), v = f(tt);
      if (v <= 0 && fp > 0) {
        let a = tp, b = tt;
        for (let k = 0; k < 14; k++) { const m = (a + b) / 2; if (f(m) > 0) a = m; else b = m; }
        hit = b;
      }
      if (tt >= t1) break;
      tp = tt; fp = v;
    }
    if (hit < 0) return null;
    const [x, y] = toPlane(o.x + d.x * hit, o.z + d.z * hit);
    const mpp = hit * 2 * Math.tan(THREE.MathUtils.degToRad(FOV / 2)) / h / Math.max(0.4, Math.abs(d.y));
    return { x, y, mpp, dist: hit };
  }
  /** 画面の点の下にあるピン {key, px, py（先端の画面位置）}。手前の山に隠れたピンは除く（hit：同じ点の pick） */
  function pinAt(sx, sy, hit) {
    const w = host.clientWidth, h = host.clientHeight;
    for (let i = pins.children.length - 1; i >= 0; i--) {
      const s = pins.children[i], t = s.material.map.userData;
      v3.copy(s.position).project(camera);
      if (Math.abs(v3.z) > 1) continue;
      const px = (v3.x + 1) / 2 * w, py = (1 - v3.y) / 2 * h;
      if (Math.hypot(sx - px, sy - (py - t.cy)) > t.r + 3) continue;
      const dist = camera.position.distanceTo(s.position);
      if (hit && hit.dist < dist * 0.99 - 1) continue;
      return { key: s.userData.key, px, py };
    }
    return null;
  }
  function showTag(text, sx, sy) {
    tag.hidden = !text;
    if (!text) return;
    tag.textContent = text;
    tag.style.left = `${sx + 16}px`;
    tag.style.top = `${sy + 8}px`;
  }
  // 点の上で押したときだけ視点の操作（OrbitControls）を止めて点を動かす。そのため子の canvas より先に受け取る（capture）
  const cvs = renderer.domElement, ac = new AbortController();
  const on = (type, fn) => host.addEventListener(type, fn, { capture: true, signal: ac.signal });
  const posOf = (e) => { const b = host.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
  on('pointerdown', (e) => {
    if (e.target !== cvs) return;
    if (down) { down.moved = true; return; }   // 2本目の指（拡大・縮小）はクリックにしない
    const [sx, sy] = posOf(e);
    showTag(null);
    down = { sx, sy, button: e.button, moved: false, key: null, off: null, hit: null };
    if (e.button !== 0 || !opts.onDrag) return;
    const pin = pinAt(sx, sy, pick(sx, sy));
    if (!pin) return;
    down.key = pin.key;
    down.off = [pin.px - sx, pin.py - sy];
    controls.enabled = false;
    cvs.setPointerCapture(e.pointerId);
  });
  on('pointermove', (e) => {
    const [sx, sy] = posOf(e);
    if (!down) { queueHover(sx, sy); return; }
    if (!down.moved && Math.hypot(sx - down.sx, sy - down.sy) > CLICK_PX) down.moved = true;
    if (!down.key || !down.moved) return;
    const hit = pick(sx + down.off[0], sy + down.off[1]);
    if (!hit) return;
    down.hit = hit;
    const r = opts.onDrag(down.key, hit, 'move') || {};
    movePin(down.key, r.p || [hit.x, hit.y]);
    showTag(r.tag, sx, sy);
  });
  const endDrag = (d) => {
    controls.enabled = true;
    showTag(null);
    if (d.key && d.hit) opts.onDrag(d.key, d.hit, 'end');
  };
  on('pointerup', (e) => {
    if (!down) return;
    const d = down;
    down = null;
    endDrag(d);
    const [sx, sy] = posOf(e);
    if (!d.moved) {
      const hit = pick(sx, sy), key = d.key || (pinAt(sx, sy, hit) || {}).key || null;
      if (d.button === 0 && opts.onClick) opts.onClick(hit, key);
      else if (d.button === 2 && opts.onContext) opts.onContext(hit, key);
    }
    queueHover(sx, sy);
  });
  on('pointercancel', () => { if (down) endDrag(down); down = null; });
  on('contextmenu', (e) => e.preventDefault());
  cvs.addEventListener('pointerleave', () => { if (!down) { hoverXY = null; queueHover(); } }, { signal: ac.signal });
  /** ボタンを押さずに動かしたとき（描くたびに1回）：カーソルの形・吹き出し・吸い付く位置の輪を app に聞いて出す */
  function queueHover(sx, sy) {
    if (sx != null) hoverXY = [sx, sy];
    if (!hoverRaf) hoverRaf = requestAnimationFrame(doHover);
  }
  function doHover() {
    hoverRaf = 0;
    if (down || !opts.onHover) return;
    let r = null;
    if (hoverXY && terrain) {
      const hit = pick(...hoverXY), pin = pinAt(...hoverXY, hit);
      r = opts.onHover(hit, pin && pin.key);
    } else opts.onHover(null, null);
    r = r || {};
    cvs.style.cursor = r.cursor || '';
    showTag(hoverXY && r.tag, ...(hoverXY || []));
    setRing(r.snap || null);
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
    ac.abort();
    cancelAnimationFrame(hoverRaf);
    tag.remove();
    controls.dispose();
    clearTerrain();
    if (material.map) material.map.dispose();
    for (const m of [material, skirtMat, ribbonMat, slopeMat, stripeMat, glowMat, ring.material]) m.dispose();
    for (const s of pins.children) s.material.dispose();
    for (const t of [...Object.values(markTex), ...pinTex.values(), ring.material.map]) t.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    renderer.domElement.remove();
  }
  resize();
  return {
    maxTexture: renderer.capabilities.maxTextureSize,
    setTerrain, setTexture, setRoads, setPins, setExaggeration, resetView, snapshot, dispose,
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

/**
 * 点のピンの絵（Ver.1.32）：2D の丸い記号（色・文字・縁）に、点の位置を指す下向きの先を付ける（先端が絵の下端）。
 * userData：画面上の大きさ w・h、丸の半径 r、先端から丸の中心までの高さ cy（px）
 */
function pinTexture(q) {
  const r = q.small ? 7.5 : 11, lw = q.small ? 2 : 2.5, tip = q.small ? 6 : 8, k = 4;
  const w = Math.ceil(2 * r + lw + 6), cy = r + lw / 2 + 3, h = Math.ceil(cy + r + tip), cx = w / 2;
  const c = document.createElement('canvas'), g = c.getContext('2d');
  c.width = w * k; c.height = h * k;
  g.scale(k, k);
  const D = h - 1 - cy, a = Math.acos(r / D);   // 先端から丸に引いた接線の向き
  g.beginPath();
  g.moveTo(cx, h - 1);
  g.arc(cx, cy, r, Math.PI / 2 + a, Math.PI / 2 - a + Math.PI * 2);
  g.closePath();
  g.fillStyle = q.color; g.shadowColor = 'rgba(0,0,0,.35)'; g.shadowBlur = 3; g.fill();
  g.shadowBlur = 0; g.lineWidth = lw; g.strokeStyle = q.stroke; g.stroke();
  g.font = `bold ${q.small ? 9 : 11}px system-ui, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillStyle = '#fff'; g.fillText(q.label, cx, cy + 0.5);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.userData = { w, h, r, cy: h - cy };
  return t;
}
/** 吸い付く位置の輪（2D の地図と同じ：白い輪に薄い影） */
function ringTexture() {
  const k = 4, n = 24, c = document.createElement('canvas'), g = c.getContext('2d');
  c.width = c.height = n * k;
  g.scale(k, k);
  g.beginPath(); g.arc(n / 2, n / 2, 9, 0, Math.PI * 2);
  g.lineWidth = 4; g.strokeStyle = 'rgba(0,0,0,.35)'; g.stroke();
  g.lineWidth = 2.5; g.strokeStyle = '#fff'; g.stroke();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.userData = { w: n, h: n };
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
