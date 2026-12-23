/*
 * 作業道NAVI 3D表示（Ver.1.30〜）
 *  2D の地図とは別の画面で、地形と路線を立体に表示する（Three.js。lib/three.min.js をローカルから読む）。
 *  地形の高さは Worker の mesh、地形の模様は 2D の層を描いた1枚の絵（app.js の drapeImage）、
 *  路線は app.js の roads3D（路面の高さ・幅員・色・踊り場・排水施設）を受け取る。
 *  座標：東＝+X、上＝+Y、南＝+Z（北＝−Z）。範囲の中心を原点、高さは範囲の最低点を 0 にする。
 *  視点は鳥瞰（左ドラッグ＝回転・傾き、右ドラッグ＝移動、ホイール＝拡大・縮小）。描くのは操作したときだけ。
 *  Ver.1.32 から、2D と同じく地形をクリックして点（起点・経由点・終点）を置ける：短いクリック＝点の配置・路線の選択、
 *  点のドラッグ＝点の移動、点の右クリック＝削除。地形上の位置は、カーソルの光線と地形の交点（pick）を平面直角座標に戻して app に渡す。
 *  Ver.1.33 から走行視点（段階③）：選んだ路線を、路面から EYE m の運転席の高さで進む向きを見ながら走る（setDrive・setDrivePos）。
 *  鳥瞰と走行視点の切り替えは、カメラを FLY_MS かけて飛ばす。走行中は左ドラッグで見回す。
 *  Ver.1.34：切土ののり面の上端の外にできていた溝をなくした（carve は裾の近くだけ下げ、低い切土の上端の外は slopeGeometry の縁 rim でかぶせる）。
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
// 走行視点（Ver.1.33）
const EYE = 2;             // 運転席の目の高さ（路面から m。トラック・林業機械の運転席の目安）
const LOOK = 14;           // 前を見る距離 m（この先の路面の高さで、上り・下りに合わせて目線を上げ下げする）
const AHEAD = 16;          // 進む向きを決める先の長さ m（近いほど重く平均し、カーブの手前から少しずつ向きを変える）
const TURN_RATE = 2.5;     // 走っている間に向きを変える速さの上限（rad/秒。切り返しで向きが逆になる所も、ゆっくり振り向く）
const DRIVE_FOV = 60, DRIVE_NEAR = 0.25;   // 走行視点の画角（度）・手前の描く限界 m（鳥瞰は FOV）
const FLY_MS = 900;        // 鳥瞰と走行視点を切り替えるときにカメラを飛ばす時間 ms
const FOG_NEAR = 150;      // 走行視点のかすみ（遠くを空の色に溶かして奥行きを感じさせる）が始まる距離 m
const BG = new THREE.Color(0xe6ece8), SKY = new THREE.Color(0xcfe0ec);   // 背景：鳥瞰・走行視点（空）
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
  scene.background = BG.clone();
  scene.fog = new THREE.Fog(SKY, 1e9, 2e9);   // 走行視点だけ近づける（初めから付けておき、切り替えで描き方の作り直しが起きないように）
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
  // のり面の上端の外の縁（slopeGeometry の rim）：地形と同じ模様で、のり面と同じ補正で描く（削った地形の上にかぶせる）
  const rimMat = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 });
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
  let terrain = null, skirt = null, ribbon = null, slopes = null, rim = null, stripes = null, glow = null;
  let M = null, ground = null;   // M：地形の格子 {nx, ny, step, x0, y0, W, D, base}、ground：元の地盤の高さ（データなしは NaN）
  let carvedKey = '';           // 地形を削った路線の形の印（色・選択だけが変わったときは削り直さない）
  let width = 1, depth = 1, relief = 1, exag = 1;   // 範囲の東西・南北の長さ、高低差（m）、高さの強調
  let down = null;   // マウスのボタンを押している間 {sx, sy, button, moved, key（ピン）, off（カーソルからピンの先端まで）, hit（ドラッグの最後の位置）}
  let hoverXY = null, hoverRaf = 0;   // ボタンを押さずに動かしたときのカーソルの位置、その処理の予約
  // 走行視点（Ver.1.33）。drive：走る路線 {X, Y, Z（3D の座標）, d（距離）, len, s（今の距離）, dir（進む向き）, ang（カメラの向き）, yaw・pitch（見回し）}、
  // saved：戻る鳥瞰の視点 {pos, target, near}（走行視点と、鳥瞰へ戻るまでの間だけ。null＝鳥瞰）、fly：カメラを飛ばしている間 {raf}、fogA：かすみの濃さ 0〜1
  let drive = null, saved = null, fly = null, fogA = 0;
  const dirV = new THREE.Vector3(), lookV = new THREE.Vector3();

  /** 北の向き：鳥瞰は視点の操作の角度、走行視点・切り替えの途中はカメラの向きから */
  const azimuth = () => {
    if (!saved) return controls.getAzimuthalAngle();
    camera.getWorldDirection(dirV);
    return Math.atan2(-dirV.x, -dirV.z);
  };
  const render = () => {
    renderer.render(scene, camera);
    if (opts.onNorth) opts.onNorth(azimuth());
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
    material.map = rimMat.map = t;
    material.needsUpdate = rimMat.needsUpdate = true;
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
      const sg = slopeGeometry(spec.lines);
      ribbon = new THREE.Mesh(ribbonGeometry(spec.lines), ribbonMat);
      slopes = new THREE.Mesh(sg.slope, slopeMat);
      rim = new THREE.Mesh(sg.rim, rimMat);
      ribbon.renderOrder = 2;
      group.add(ribbon, slopes, rim);
    }
    if (spec.glow) {
      glowMat.uniforms.rib.value = spec.glow.width / 2 + EDGE;
      glowMat.uniforms.color.value.set(spec.glow.color);
      glow = new THREE.Mesh(glowGeometry(spec.glow.lines), glowMat);
      glow.renderOrder = 1;
      glow.frustumCulled = false;   // 頂点を画面の上で広げるので、元の形で画面の外と判定しない
      glow.visible = !saved;        // 走行視点では隠す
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
    for (const o of [ribbon, slopes, rim, stripes, glow]) if (o) { group.remove(o); o.geometry.dispose(); }
    ribbon = slopes = rim = stripes = glow = null;
    for (const s of marks.children.slice()) { marks.remove(s); s.material.dispose(); }
  }
  /** 記号・ピン・輪の位置（高さの強調に合わせる）と大きさ（画面上で一定の画素数。絵の userData の w・h） */
  function placeMarks() {
    const unit = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / Math.max(1, host.clientHeight);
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
   * 高さ 1m 前後ののり面は格子では表せない）、地形はそれより下に置いて、帯とのり面を隠さないようにする。
   * のり面の裾（路面の端）から e m の頂点の高さの上限：
   *  e が格子1つ分まで＝路面高、格子 1.5 個分まで＝格子1つ分外へずらした 1:0.6 の面（裾をまたぐ三角形が路面の端より上に出ないように）、
   *  その先＝1:0.6 の面（わずかに下げる）。裾をまたぐ三角形は格子 √2 個分より短いので、その先の頂点はのり面どおりの高さでよい
   *  （Ver.1.33 までは、その先もずらした面で下げていたため、のり面の上端の外に格子1つ分ほどの溝ができていた。Ver.1.34）。
   * 裾の近くで下げた頂点がのり面の上端より外に出る所（低い切土）は、slopeGeometry の縁（rim）でかぶせる。
   * 盛土の所は元の地形のまま（盛土ののり面がその上に載る）。頂点ごとに最も近い路線を使う。
   */
  function carve(lines) {
    const { nx, ny, step, W, D } = M, N = nx * ny;
    const geo = terrain.geometry, pa = geo.attributes.position.array;
    for (let p = 0; p < N; p++) pa[p * 3 + 1] = ground[p] === ground[p] ? ground[p] : 0;
    if (lines.length) {
      const best = new Float32Array(N).fill(Infinity), zr = new Float32Array(N), foot = new Float32Array(N);
      for (const l of lines) {
        const t0 = l.width / 2 + EDGE, R = t0 + step + REACH;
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
              if (d < R && d < best[p]) { best[p] = d; zr[p] = ay + (by - ay) * t; foot[p] = t0; }
            }
          }
        }
      }
      const near = 1.5 * step, lip = 0.05 * step;
      for (let p = 0; p < N; p++) {
        const g = ground[p];
        if (best[p] === Infinity || g !== g) continue;
        const e = best[p] - foot[p];
        pa[p * 3 + 1] = Math.min(g, zr[p] + (e < near ? Math.max(0, e - step) : e - lip) / CUT_SLOPE);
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
   * 切土＝淡い茶、盛土＝濃い茶。のり面のない所は幅 0。
   * rim：切土ののり面の上端から、裾から格子 3つ分の所までの縁。元の地盤（届かない所は 1:0.6 の面）に沿わせ、地形と同じ模様で描く。
   *  carve が裾の近くで下げた地形（低い切土では上端より外に出る）を覆い、のり面の上端が地形にすり付いて見えるようにする（Ver.1.34）。
   * ほかの路線の帯にかかる所（分岐点・踊り場の付け根）は、のり面も縁も描かない（相手の道を覆わないように。onRoad）
   */
  function slopeGeometry(lines) {
    const pos = [], col = [], cut = new THREE.Color(SLOPE_TINT.cut), fill = new THREE.Color(SLOPE_TINT.fill);
    const rp = [], ruv = [], ridx = [], E = 3 * M.step, J = Math.max(2, Math.ceil(E / 0.5));
    const qs = lines.map((l) => l.pts.map(([x, y, z]) => toLocal(x, y, z))), onRoad = roadMask(qs, lines);
    lines.forEach((l, li) => {
      const q = qs[li], n = q.length;
      if (n < 2) return;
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
        const at = (k, e) => [q[k][0] + nrm[k][0] * side * (t0 + e), q[k][2] + nrm[k][1] * side * (t0 + e)];   // 路面の端から e m の所 [X, Z]
        const P = (k, e) => {   // のり面上の点
          const [X, Z] = at(k, e), g = groundAt(X, Z), r = q[k][1];
          return [X, g === g ? slopeZ(r, g, e) : r, Z];
        };
        const rows = w.map((_, k) => {
          const e = w.slice(Math.max(0, k - 3), k + 4).sort((a, b) => a - b);
          const m = e[e.length >> 1], top = Math.abs(m), lo = P(k, 0), hi = P(k, top);   // lo＝裾（路面の端）、hi＝上端（盛土は下端）
          return { lo, hi, top, c: m >= 0 ? cut : fill, on: top > 0.05 && !onRoad(lo[0], lo[2], li) && !onRoad(hi[0], hi[2], li),
            rim: m > 0.05 && top < E && !onRoad(hi[0], hi[2], li) && !onRoad(...at(k, E), li) };
        });
        for (let k = 0; k < n - 1; k++) {
          const a = rows[k], b = rows[k + 1];
          if (!a.on && !b.on) continue;
          pos.push(...a.lo, ...a.hi, ...b.lo, ...b.lo, ...a.hi, ...b.hi);
          for (const c of [a.c, a.c, b.c, b.c, a.c, b.c]) col.push(c.r, c.g, c.b);
        }
        // 縁：点ごとに上端から E まで J 等分した点を並べ、隣の点と縁があれば面を張る
        if (!rows.some((r) => r.rim)) continue;
        const base = rp.length / 3;
        rows.forEach((row, k) => {
          const r = q[k][1];
          for (let j = 0; j <= J; j++) {
            const e = row.top + (Math.max(row.top, E) - row.top) * j / J, [X, Z] = at(k, e), g = groundAt(X, Z), y = r + e / CUT_SLOPE;
            rp.push(X, g === g ? Math.min(g, y) : y, Z);
            ruv.push((X + M.W / 2) / M.W, 1 - (Z + M.D / 2) / M.D);
          }
        });
        for (let k = 0; k < n - 1; k++) {
          if (!rows[k].rim || !rows[k + 1].rim) continue;
          for (let j = 0, a = base + k * (J + 1); j < J; j++, a++) ridx.push(a, a + 1, a + J + 1, a + J + 1, a + 1, a + J + 2);
        }
      }
    });
    const slope = new THREE.BufferGeometry();
    slope.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    slope.setAttribute('color', new THREE.BufferAttribute(new Float32Array(col), 3));
    slope.computeVertexNormals();
    const rim = new THREE.BufferGeometry();
    rim.setAttribute('position', new THREE.BufferAttribute(new Float32Array(rp), 3));
    rim.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(ruv), 2));
    rim.setIndex(ridx);
    rim.computeVertexNormals();
    return { slope, rim };
  }
  /**
   * ほかの路線の帯（幅員＋縁取り）の上にある点か（3D の座標 X, Z。li＝自分の路線の番号）。10m 升目の索引で、近くの区間だけ調べる
   */
  function roadMask(qs, lines) {
    const C = 10, cells = new Map(), cell = (X, Z) => Math.floor(X / C) * 65536 + Math.floor(Z / C);
    qs.forEach((q, li) => {
      const hw = lines[li].width / 2 + EDGE;
      for (let k = 0; k < q.length - 1; k++) {
        const a = q[k], b = q[k + 1];
        for (let X = Math.floor((Math.min(a[0], b[0]) - hw) / C) * C; X <= Math.max(a[0], b[0]) + hw; X += C) {
          for (let Z = Math.floor((Math.min(a[2], b[2]) - hw) / C) * C; Z <= Math.max(a[2], b[2]) + hw; Z += C) {
            const c = cell(X, Z);
            if (!cells.has(c)) cells.set(c, []);
            cells.get(c).push(li, k);
          }
        }
      }
    });
    return (X, Z, li) => {
      const list = cells.get(cell(X, Z)) || [];
      for (let t = 0; t < list.length; t += 2) {
        if (list[t] === li) continue;
        const q = qs[list[t]], a = q[list[t + 1]], b = q[list[t + 1] + 1], dx = b[0] - a[0], dz = b[2] - a[2], L2 = dx * dx + dz * dz;
        const u = L2 ? Math.min(1, Math.max(0, ((X - a[0]) * dx + (Z - a[2]) * dz) / L2)) : 0;
        if (Math.hypot(a[0] + dx * u - X, a[2] + dz * u - Z) < lines[list[t]].width / 2 + EDGE) return true;
      }
      return false;
    };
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
    const mpp = hit * 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / h / Math.max(0.4, Math.abs(d.y));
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
    if (saved) {   // 走行視点：左ドラッグで見回す（点の操作はしない。鳥瞰へ戻る途中は何もしない）
      if (!drive || e.button !== 0) return;
      down = { sx, sy, look: [drive.yaw, drive.pitch] };
      cvs.setPointerCapture(e.pointerId);
      cvs.style.cursor = 'grabbing';
      return;
    }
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
    if (down.look) {   // 見回す：つかんだ景色がカーソルに付いてくる向き（右へドラッグ＝左を向く、下へ＝上を向く）
      if (!drive) return;
      const k = THREE.MathUtils.degToRad(camera.fov) / Math.max(1, host.clientHeight);
      drive.yaw = down.look[0] + (sx - down.sx) * k;
      drive.pitch = Math.max(-1.2, Math.min(1.2, down.look[1] + (sy - down.sy) * k));
      placeDrive(null);
      return;
    }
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
    controls.enabled = !saved;
    showTag(null);
    if (d.key && d.hit) opts.onDrag(d.key, d.hit, 'end');
  };
  on('pointerup', (e) => {
    if (!down) return;
    const d = down;
    down = null;
    if (d.look) { cvs.style.cursor = saved ? 'grab' : ''; return; }
    endDrag(d);
    const [sx, sy] = posOf(e);
    if (!d.moved) {
      const hit = pick(sx, sy), key = d.key || (pinAt(sx, sy, hit) || {}).key || null;
      if (d.button === 0 && opts.onClick) opts.onClick(hit, key);
      else if (d.button === 2 && opts.onContext) opts.onContext(hit, key);
    }
    queueHover(sx, sy);
  });
  on('pointercancel', () => { if (down && !down.look) endDrag(down); down = null; });
  on('contextmenu', (e) => e.preventDefault());
  on('dblclick', () => { if (drive) { drive.yaw = 0; drive.pitch = 0; placeDrive(null); } });   // 前を向き直す
  cvs.addEventListener('pointerleave', () => { if (!down) { hoverXY = null; queueHover(); } }, { signal: ac.signal });
  /** ボタンを押さずに動かしたとき（描くたびに1回）：カーソルの形・吹き出し・吸い付く位置の輪を app に聞いて出す */
  function queueHover(sx, sy) {
    if (sx != null) hoverXY = [sx, sy];
    if (!hoverRaf) hoverRaf = requestAnimationFrame(doHover);
  }
  function doHover() {
    hoverRaf = 0;
    if (down || !opts.onHover) return;
    if (saved) { cvs.style.cursor = drive ? 'grab' : ''; showTag(null); setRing(null); return; }   // 走行視点：見回すだけ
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
    if (saved) { saved.pos.y *= r; saved.target.y *= r; }   // 走行視点から戻る鳥瞰の視点も合わせる
    if (drive) { placeDrive(null); return; }
    if (!saved) { controls.target.y *= r; camera.position.y *= r; controls.update(); }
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
  /* ---------------- 走行視点（Ver.1.33・段階③） ---------------- */
  /**
   * 走行視点に入る・出る。path：{x[], y[]（平面直角座標 m）, z[]（路面高）, d[]（起点からの距離 m）}（縦断プロファイルの点）、null で鳥瞰へ戻る。
   * 入るときは今の鳥瞰の視点を覚えて、カメラを起点の運転席へ飛ばす。走行中は視点の操作（OrbitControls）を止め、
   * 点のピン・吸い付く輪・選択の光彩を隠し、空の色の背景と遠くのかすみにする。出るときは覚えた鳥瞰へ飛んで戻す
   */
  function setDrive(path) {
    if (path && terrain) {
      const X = [], Y = [], Z = [], n = path.d.length;
      for (let i = 0; i < n; i++) { const q = toLocal(path.x[i], path.y[i], path.z[i]); X.push(q[0]); Y.push(q[1]); Z.push(q[2]); }
      if (!saved) saved = { pos: camera.position.clone(), target: controls.target.clone(), near: camera.near };
      drive = { X, Y, Z, d: path.d, len: path.d[n - 1], s: 0, dir: null, ang: null, yaw: 0, pitch: 0 };
      controls.enabled = false;
      camera.near = DRIVE_NEAR;
      pins.visible = ring.visible = false;
      if (glow) glow.visible = false;
      showTag(null);
      cvs.style.cursor = 'grab';
      const a0 = fogA;
      flyTo(() => drivePose(0), (e) => setFog(a0 + (1 - a0) * e));
    } else if (drive) {
      drive = null;
      const sv = saved, a0 = fogA;
      cvs.style.cursor = '';
      flyTo(() => ({ pos: sv.pos, look: sv.target, fov: FOV }), (e) => setFog(a0 * (1 - e)), () => {
        saved = null;
        camera.near = sv.near;
        camera.updateProjectionMatrix();
        controls.target.copy(sv.target);
        controls.enabled = true;
        controls.update();
        pins.visible = true;
        if (glow) glow.visible = true;
        render();
        queueHover();
      });
    }
  }
  /** 走行視点の位置（起点からの距離 m）。dt：前のコマからの秒数（走っている間。向きをゆっくり変える）、0 は向きもすぐ合わせる */
  function setDrivePos(s, dt = 0) {
    if (!drive) return;
    drive.s = Math.min(drive.len, Math.max(0, s));
    placeDrive(dt);
  }
  /** 走る路線の距離 s の点（3D の座標 [X, Y（強調前）, Z]。路線の外は端の点） */
  function pathAt(s) {
    const v = drive, d = v.d;
    s = Math.min(v.len, Math.max(0, s));
    let lo = 0, hi = d.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (d[m] <= s) lo = m; else hi = m; }
    const t = d[hi] > d[lo] ? (s - d[lo]) / (d[hi] - d[lo]) : 0, L = (A) => A[lo] + (A[hi] - A[lo]) * t;
    return [L(v.X), L(v.Y), L(v.Z)];
  }
  /**
   * 距離 s で進む向き（水平の単位ベクトル [X, Z]）：先 AHEAD m の区間の向きを近いほど重く平均。終点では手前の区間の向き。
   * 切り返し（向きが逆になる所）で平均がほとんど打ち消し合うときは、前の向きのまま
   */
  function heading(s) {
    const v = drive, n = 8, step = AHEAD / n;
    const sum = (sg) => {
      let hx = 0, hz = 0, w = 0;
      for (let k = 0; k < n; k++) {
        const p = pathAt(s + sg * step * k), q = pathAt(s + sg * step * (k + 1));
        const dx = (q[0] - p[0]) * sg, dz = (q[2] - p[2]) * sg, m = Math.hypot(dx, dz);
        if (m > 1e-6) { const wk = 1 - k / (n + 1); hx += dx / m * wk; hz += dz / m * wk; w += wk; }
      }
      return { hx, hz, w };
    };
    let h = sum(1);
    if (!h.w) h = sum(-1);
    const m = Math.hypot(h.hx, h.hz);
    if (m < 0.3 * h.w && v.dir) return v.dir;
    return m > 1e-9 ? (v.dir = [h.hx / m, h.hz / m]) : v.dir || [0, -1];
  }
  /**
   * 運転席のカメラ {pos, look, fov}：路面高（強調後）＋EYE の高さで、進む向きを見る。目線は LOOK m 先の路面の少し上へ向け、
   * 見回しの角度（yaw：左が正、pitch：上が正）を足す。dt：走っている間は向きを TURN_RATE までの速さで変える（0 はすぐ合わせる、null は今の向きのまま）
   */
  function drivePose(dt) {
    const v = drive, a = pathAt(v.s), [hx, hz] = heading(v.s), target = Math.atan2(hz, hx);
    if (v.ang == null || dt === 0) v.ang = target;
    else if (dt) {
      const diff = Math.atan2(Math.sin(target - v.ang), Math.cos(target - v.ang)), lim = TURN_RATE * dt;
      v.ang += Math.max(-lim, Math.min(lim, diff));
    }
    const eyeY = a[1] * exag + EYE, b = pathAt(v.s + LOOK), hd = Math.hypot(b[0] - a[0], b[2] - a[2]);
    const p0 = hd > 2 ? Math.max(-0.45, Math.min(0.45, Math.atan2(b[1] * exag + EYE / 2 - eyeY, hd))) : -0.07;
    const ang = v.ang - v.yaw, pitch = Math.max(-1.4, Math.min(1.4, p0 + v.pitch)), c = Math.cos(pitch);
    const pos = new THREE.Vector3(a[0], eyeY, a[2]);
    const look = new THREE.Vector3(Math.cos(ang) * c, Math.sin(pitch), Math.sin(ang) * c).multiplyScalar(LOOK).add(pos);
    return { pos, look, fov: DRIVE_FOV };
  }
  /** 運転席のカメラを置いて描く（カメラを飛ばしている間は、行き先を毎コマ計算し直すので任せる） */
  function placeDrive(dt) {
    if (fly) return;
    const q = drivePose(dt);
    camera.position.copy(q.pos);
    camera.lookAt(q.look);
    render();
  }
  /** 走行視点のかすみと空の色（a：0＝なし〜1＝走行視点） */
  function setFog(a) {
    fogA = a;
    const far = Math.max(600, Math.max(width, depth) * 1.2);
    scene.fog.near = a > 1e-3 ? FOG_NEAR / a : 1e9;
    scene.fog.far = a > 1e-3 ? far / a : 2e9;
    scene.background.lerpColors(BG, SKY, a);
  }
  /** カメラを今の位置・向きから to()（{pos, look, fov}。毎コマ計算し直す）へ FLY_MS かけて動かす。step(e)：途中の割合 0〜1、done：着いたとき */
  function flyTo(to, step, done) {
    if (fly) cancelAnimationFrame(fly.raf);
    camera.getWorldDirection(dirV);
    const from = { pos: camera.position.clone(), look: camera.position.clone().addScaledVector(dirV, camera.position.distanceTo(controls.target)), fov: camera.fov };
    const t0 = performance.now(), f = { raf: 0 };
    fly = f;
    const tick = (now) => {
      const t = Math.min(1, (now - t0) / FLY_MS), e = t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) * (1 - t), b = to();
      camera.position.lerpVectors(from.pos, b.pos, e);
      lookV.lerpVectors(from.look, b.look, e);
      camera.fov = from.fov + (b.fov - from.fov) * e;
      camera.updateProjectionMatrix();
      camera.lookAt(lookV);
      step(e);
      placeMarks();
      render();
      if (t < 1) { f.raf = requestAnimationFrame(tick); return; }
      fly = null;
      if (done) done();
    };
    f.raf = requestAnimationFrame(tick);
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
    drawNorth(g, Math.round(34 * s), src.height - Math.round(36 * s), Math.round(22 * s), azimuth());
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
    if (fly) cancelAnimationFrame(fly.raf);
    tag.remove();
    controls.dispose();
    clearTerrain();
    if (material.map) material.map.dispose();
    for (const m of [material, skirtMat, ribbonMat, slopeMat, rimMat, stripeMat, glowMat, ring.material]) m.dispose();
    for (const s of pins.children) s.material.dispose();
    for (const t of [...Object.values(markTex), ...pinTex.values(), ring.material.map]) t.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    renderer.domElement.remove();
  }
  resize();
  return {
    maxTexture: renderer.capabilities.maxTextureSize,
    setTerrain, setTexture, setRoads, setPins, setExaggeration, resetView, setDrive, setDrivePos, snapshot, dispose,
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
