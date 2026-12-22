/*
 * 作業道NAVI 3D表示（Ver.1.30・段階①）
 *  2D の地図とは別の画面で、地形を立体に表示する（Three.js。lib/three.min.js をローカルから読む）。
 *  地形の高さは Worker の mesh、地形の模様は 2D の層を描いた1枚の絵（app.js の drape）を受け取る。
 *  座標：東＝+X、上＝+Y、南＝+Z（北＝−Z）。範囲の中心を原点、高さは範囲の最低点を 0 にする。
 *  視点は鳥瞰（左ドラッグ＝回転・傾き、右ドラッグ＝移動、ホイール＝拡大・縮小）。描くのは操作したときだけ。
 */
import * as THREE from '../lib/three.min.js';

const FOV = 40;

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

  const group = new THREE.Group();   // 地形と側面。高さの強調は group の縦の倍率で行う
  scene.add(group);
  const material = new THREE.MeshLambertMaterial({ color: 0xffffff });
  const skirtMat = new THREE.MeshLambertMaterial({ color: 0xc2ad8c, side: THREE.DoubleSide });
  let terrain = null, skirt = null, width = 1, depth = 1, relief = 1, exag = 1;   // 範囲の東西・南北の長さ、高低差（m）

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
    render();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(host);

  /** 地形（Worker の mesh）と模様の絵を受け取って立体を作る */
  function setTerrain(m, tex, k) {
    const { nx, ny, step, z } = m;
    const base = m.zmin, W = (nx - 1) * step, D = (ny - 1) * step;
    width = W; depth = D;
    relief = Math.max(1, m.zmax - m.zmin);
    const pos = new Float32Array(nx * ny * 3), uv = new Float32Array(nx * ny * 2);
    for (let j = 0, p = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++, p++) {
        const v = z[p];
        pos[p * 3] = i * step - W / 2;
        pos[p * 3 + 1] = v === v ? v - base : 0;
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
    terrain = new THREE.Mesh(geo, material);
    skirt = buildSkirt(m, pos, Math.max(3, relief * 0.08));
    group.add(terrain, skirt);
    setTexture(tex);
    const size = Math.max(W, D);
    camera.near = size / 2000;
    camera.far = size * 20;
    controls.maxDistance = size * 5;
    exag = k;
    group.scale.y = k;
    resetView();
  }
  /** 範囲の外周に、地形の縁から最低点の bottom m 下まで側面（土の色）を付けて、ブロックのように見せる */
  function buildSkirt(m, pos, bottom) {
    const { nx, ny } = m, ring = [];
    for (let i = 0; i < nx; i++) ring.push(i);
    for (let j = 1; j < ny; j++) ring.push(j * nx + nx - 1);
    for (let i = nx - 2; i >= 0; i--) ring.push((ny - 1) * nx + i);
    for (let j = ny - 2; j > 0; j--) ring.push(j * nx);
    ring.push(0);
    const v = [];
    for (let t = 0; t < ring.length - 1; t++) {
      const a = ring[t], b = ring[t + 1];
      if (m.z[a] !== m.z[a] || m.z[b] !== m.z[b]) continue;
      const P = (p, y) => [pos[p * 3], y, pos[p * 3 + 2]];
      const at = P(a, pos[a * 3 + 1]), bt = P(b, pos[b * 3 + 1]), ab = P(a, -bottom), bb = P(b, -bottom);
      v.push(...at, ...ab, ...bt, ...bt, ...ab, ...bb);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(v), 3));
    geo.computeVertexNormals();
    return new THREE.Mesh(geo, skirtMat);
  }
  function clearTerrain() {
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
  /** 高さの強調（1.0／1.5／2.0倍）。見ている所が地形と一緒に上下するよう、注視点とカメラも縦に伸ばす */
  function setExaggeration(k) {
    const dy = controls.target.y * (k / exag - 1);
    exag = k;
    group.scale.y = k;
    controls.target.y += dy;
    camera.position.y += dy;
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
   * 画像の保存：今の画面の絵の下に、白い帯（lines の各行：題名・注意書き・出典など）を付け、左下に北の方位記号を描いた PNG の Blob を返す
   */
  function snapshot(lines) {
    render();
    const src = renderer.domElement, s = renderer.getPixelRatio();
    const lineH = Math.round(17 * s), pad = Math.round(10 * s);
    const band = pad * 2 + lineH * lines.length;
    const out = document.createElement('canvas');
    out.width = src.width; out.height = src.height + band;
    const g = out.getContext('2d');
    g.drawImage(src, 0, 0);
    drawNorth(g, Math.round(34 * s), src.height - Math.round(36 * s), Math.round(22 * s), controls.getAzimuthalAngle());
    g.fillStyle = '#fff';
    g.fillRect(0, src.height, out.width, band);
    g.fillStyle = '#3a4640';
    g.textBaseline = 'top';
    g.font = `${Math.round(12 * s)}px system-ui, -apple-system, "Hiragino Sans", "Yu Gothic", sans-serif`;
    lines.forEach((t, i) => g.fillText(t, pad, src.height + pad + i * lineH));
    return new Promise((resolve) => out.toBlob(resolve, 'image/png'));
  }
  function dispose() {
    ro.disconnect();
    controls.dispose();
    clearTerrain();
    if (material.map) material.map.dispose();
    material.dispose(); skirtMat.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    renderer.domElement.remove();
  }
  resize();
  return {
    maxTexture: renderer.capabilities.maxTextureSize,
    setTerrain, setTexture, setExaggeration, resetView, snapshot, dispose,
  };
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
