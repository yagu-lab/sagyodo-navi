/*
 * 作業道NAVI ベクタデータ読込（Shapefile / GeoJSON）
 *  - ZIP（.shp/.dbf/.shx/.prj/.cpg 一式）または個別ファイルの複数選択に対応
 *  - 属性(.dbf)は .cpg または内容から UTF-8 / Shift_JIS を判定
 *  - .prj・GeoJSON の crs から座標系を判定し、表示中の平面直角座標系へ変換する
 * 出力: { features: [{kind:'line'|'polygon', parts:[[[x,y],...],...], props}], suggestedEpsg, notes }
 */
(function (G) {
  'use strict';

  /* ---------------- ZIP 展開（ブラウザ標準の DecompressionStream を使用） ---------------- */
  async function inflateRaw(u8) {
    const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  async function unzip(buf) {
    const dv = new DataView(buf), u8 = new Uint8Array(buf);
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('ZIP ファイルを読み取れませんでした。');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const out = [];
    for (let n = 0; n < count; n++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const flags = dv.getUint16(p + 8, true), method = dv.getUint16(p + 10, true);
      const csize = dv.getUint32(p + 20, true);
      const nl = dv.getUint16(p + 28, true), el = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
      const lo = dv.getUint32(p + 42, true);
      const name = new TextDecoder(flags & 0x800 ? 'utf-8' : 'shift_jis').decode(u8.subarray(p + 46, p + 46 + nl));
      p += 46 + nl + el + cl;
      if (name.endsWith('/') || /(^|\/)__MACOSX\//.test(name)) continue;
      const start = lo + 30 + dv.getUint16(lo + 26, true) + dv.getUint16(lo + 28, true);
      const raw = u8.subarray(start, start + csize);
      let data;
      if (method === 0) data = raw.slice();
      else if (method === 8) data = await inflateRaw(raw);
      else throw new Error(`ZIP 内の ${name} は未対応の圧縮形式です。`);
      out.push({ name: name.split('/').pop(), buffer: data.buffer });
    }
    return out;
  }

  /* ---------------- Shapefile ---------------- */
  function parseShp(buf) {
    const dv = new DataView(buf);
    const end = Math.min(buf.byteLength, dv.getInt32(24, false) * 2);
    const recs = [];
    let p = 100;
    while (p + 12 <= end) {
      const len = dv.getInt32(p + 4, false) * 2, rp = p + 8;
      const st = dv.getInt32(rp, true), base = st % 10;
      let rec = null;
      if (base === 3 || base === 5) {
        const np = dv.getInt32(rp + 36, true), npt = dv.getInt32(rp + 40, true);
        const idx = [];
        for (let i = 0; i < np; i++) idx.push(dv.getInt32(rp + 44 + 4 * i, true));
        idx.push(npt);
        const pp = rp + 44 + 4 * np, parts = [];
        for (let i = 0; i < np; i++) {
          const part = [];
          for (let k = idx[i]; k < idx[i + 1]; k++) part.push([dv.getFloat64(pp + 16 * k, true), dv.getFloat64(pp + 16 * k + 8, true)]);
          if (part.length > 1) parts.push(part);
        }
        if (parts.length) rec = { kind: base === 3 ? 'line' : 'polygon', parts };
      }
      recs.push(rec); // dbf と行を揃えるため null も保持
      p = rp + len;
    }
    return recs;
  }

  function dbfEncoding(cpg, u8) {
    const c = (cpg || '').trim();
    if (/utf-?8/i.test(c)) return 'utf-8';
    if (/(sjis|shift|932)/i.test(c)) return 'shift_jis';
    if (/euc/i.test(c)) return 'euc-jp';
    if (u8[29] === 0x13) return 'shift_jis'; // 言語ドライバID: 日本語
    try { new TextDecoder('utf-8', { fatal: true }).decode(u8); return 'utf-8'; } catch (e) { return 'shift_jis'; }
  }
  function parseDbf(buf, cpg) {
    const u8 = new Uint8Array(buf), dv = new DataView(buf);
    const dec = new TextDecoder(dbfEncoding(cpg, u8));
    const n = dv.getUint32(4, true), hl = dv.getUint16(8, true), rl = dv.getUint16(10, true);
    const fields = [];
    for (let o = 32; o + 32 <= hl && u8[o] !== 0x0d; o += 32) {
      let e = o; while (e < o + 11 && u8[e]) e++;
      fields.push({ name: dec.decode(u8.subarray(o, e)), type: String.fromCharCode(u8[o + 11]), len: u8[o + 16] });
    }
    const rows = [];
    for (let i = 0; i < n; i++) {
      const b = hl + i * rl, row = {};
      if (b + rl > u8.length) break;
      let off = 1;
      for (const f of fields) {
        const s = dec.decode(u8.subarray(b + off, b + off + f.len)).trim();
        row[f.name] = (f.type === 'N' || f.type === 'F') && s !== '' && isFinite(+s) ? +s : s;
        off += f.len;
      }
      rows.push(row);
    }
    return rows;
  }

  /* ---------------- GeoJSON ---------------- */
  function parseGeoJSON(text) {
    const gj = JSON.parse(text);
    const crsName = gj.crs && gj.crs.properties && gj.crs.properties.name;
    const feats = [];
    const addGeom = (g, props) => {
      if (!g) return;
      switch (g.type) {
        case 'LineString': feats.push({ kind: 'line', parts: [g.coordinates], props }); break;
        case 'MultiLineString': feats.push({ kind: 'line', parts: g.coordinates, props }); break;
        case 'Polygon': feats.push({ kind: 'polygon', parts: g.coordinates, props }); break;
        case 'MultiPolygon': feats.push({ kind: 'polygon', parts: g.coordinates.flat(), props }); break;
        case 'GeometryCollection': g.geometries.forEach((x) => addGeom(x, props)); break;
        default: break; // 点データは対象外
      }
    };
    const list = gj.type === 'FeatureCollection' ? gj.features : gj.type === 'Feature' ? [gj] : [{ geometry: gj, properties: {} }];
    for (const f of list) addGeom(f.geometry, f.properties || {});
    for (const f of feats) f.parts = f.parts.map((pt) => pt.map((c) => [c[0], c[1]])).filter((pt) => pt.length > 1);
    return { feats: feats.filter((f) => f.parts.length), crsText: crsName || '' };
  }

  /* ---------------- 座標変換 ---------------- */
  function looksGeographic(feats) {
    for (const f of feats) for (const part of f.parts) for (const [x, y] of part) {
      if (!(x >= 100 && x <= 170 && y >= 15 && y <= 50)) return false;
    }
    return true;
  }
  /**
   * 元データの座標系 → 表示中の平面直角座標系 への変換関数を作る
   * @returns {fn, suggestedEpsg, note}
   */
  function makeTransform(crsText, feats, targetEpsg) {
    const CRS = G.CRS;
    const srcEpsg = CRS.detectFromText(crsText);
    const id = (p) => p;
    if (srcEpsg) {
      if (!targetEpsg || srcEpsg === targetEpsg) return { fn: id, suggestedEpsg: srcEpsg };
      const t = G.proj4(`EPSG:${srcEpsg}`, `EPSG:${targetEpsg}`);
      return { fn: (p) => t.forward(p), note: `EPSG:${srcEpsg} から EPSG:${targetEpsg} へ変換しました。` };
    }
    const geographic = /GEOGCS|CRS84|EPSG::?(4326|6668|4612)\b/i.test(crsText) && !/PROJCS/i.test(crsText);
    if (geographic || (!crsText && looksGeographic(feats))) {
      if (!targetEpsg) throw new Error('このデータは緯度経度で記録されています。先に画面上部の「座標系」で系番号を選んでください。');
      return { fn: (p) => CRS.fromLonLat(targetEpsg, p[0], p[1]), note: '緯度経度から平面直角座標へ変換しました。' };
    }
    if (crsText && /PROJCS/i.test(crsText)) {
      if (!targetEpsg) throw new Error('データの座標系を変換するため、先に画面上部の「座標系」で系番号を選んでください。');
      try {
        const t = G.proj4(crsText, `EPSG:${targetEpsg}`);
        return { fn: (p) => t.forward(p), note: '.prj の座標系から変換しました。' };
      } catch (e) { throw new Error('座標系（.prj）を解釈できませんでした。平面直角座標系で保存し直してください。'); }
    }
    return { fn: id, note: '座標系の情報がないため、DEMデータと同じ座標系とみなしました。' };
  }

  /**
   * ファイル群を読み込む
   * @param files File[]（ZIP・shp一式・geojson を混在可）
   * @param targetEpsg 表示中の EPSG（null 可）
   */
  async function readVectorFiles(files, targetEpsg) {
    let entries = [];
    for (const f of files) {
      if (/\.zip$/i.test(f.name)) entries = entries.concat(await unzip(await f.arrayBuffer()));
      else entries.push({ name: f.name, buffer: await f.arrayBuffer() });
    }
    const byBase = {};
    const sets = [];
    for (const e of entries) {
      const m = e.name.match(/^(.*)\.([^.]+)$/);
      if (!m) continue;
      const ext = m[2].toLowerCase(), base = m[1].toLowerCase();
      if (ext === 'geojson' || ext === 'json') {
        const r = parseGeoJSON(new TextDecoder().decode(e.buffer));
        sets.push({ name: e.name, feats: r.feats, crsText: r.crsText });
      } else if (['shp', 'dbf', 'prj', 'cpg', 'shx'].includes(ext)) {
        (byBase[base] = byBase[base] || {})[ext] = e;
      }
    }
    for (const [base, g] of Object.entries(byBase)) {
      if (!g.shp) continue;
      const recs = parseShp(g.shp.buffer);
      const rows = g.dbf ? parseDbf(g.dbf.buffer, g.cpg ? new TextDecoder().decode(g.cpg.buffer) : '') : [];
      const feats = [];
      recs.forEach((r, i) => { if (r) feats.push(Object.assign(r, { props: rows[i] || {} })); });
      sets.push({ name: g.shp.name || base, feats, crsText: g.prj ? new TextDecoder().decode(g.prj.buffer) : '' });
    }
    if (!sets.length) throw new Error('Shapefile（.shp）または GeoJSON が見つかりませんでした。.shp は .dbf .shx .prj と一緒に（または ZIP のまま）選んでください。');
    const features = [], notes = [];
    let suggestedEpsg = null;
    for (const s of sets) {
      if (!s.feats.length) { notes.push(`${s.name}: 線・面のデータがありませんでした。`); continue; }
      const tr = makeTransform(s.crsText, s.feats, targetEpsg || suggestedEpsg);
      if (tr.suggestedEpsg && !targetEpsg) suggestedEpsg = tr.suggestedEpsg;
      if (tr.note) notes.push(`${s.name}: ${tr.note}`);
      for (const f of s.feats) {
        features.push({ kind: f.kind, parts: f.parts.map((pt) => pt.map(tr.fn)), props: f.props, source: s.name });
      }
    }
    return { features, suggestedEpsg, notes };
  }

  /** 属性から表示名らしきものを選ぶ */
  function featureName(props) {
    if (!props) return '';
    const keys = Object.keys(props);
    const k = keys.find((x) => /名|name|路線|nm/i.test(x)) || keys.find((x) => typeof props[x] === 'string' && props[x]);
    return k ? String(props[k]) : '';
  }

  G.VectorIO = { readVectorFiles, featureName, parseShp, parseDbf, parseGeoJSON, unzip };
})(typeof self !== 'undefined' ? self : globalThis);
