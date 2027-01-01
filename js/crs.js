/*
 * 作業道NAVI 座標参照系（平面直角座標系 第1系〜第19系）
 *  - JGD2011: EPSG:6669〜6687 / JGD2000: EPSG:2443〜2461
 *  - proj4js へ全系を事前登録し、GeoTIFF の GeoKey / .prj 文字列から自動判定する。
 */
(function (G) {
  'use strict';

  // [系番号, 原点緯度, 原点経度(度), 主な適用区域]
  const ZONES = [
    [1, 33, 129.5, '長崎・鹿児島の一部島しょ'],
    [2, 33, 131, '福岡・佐賀・熊本・大分・宮崎・鹿児島'],
    [3, 36, 132 + 10 / 60, '山口・島根・広島'],
    [4, 33, 133.5, '香川・愛媛・徳島・高知'],
    [5, 36, 134 + 20 / 60, '兵庫・鳥取・岡山'],
    [6, 36, 136, '京都・大阪・福井・滋賀・三重・奈良・和歌山'],
    [7, 36, 137 + 10 / 60, '石川・富山・岐阜・愛知'],
    [8, 36, 138.5, '新潟・長野・山梨・静岡'],
    [9, 36, 139 + 50 / 60, '東京・福島・栃木・茨城・埼玉・千葉・群馬・神奈川'],
    [10, 40, 140 + 50 / 60, '青森・秋田・山形・岩手・宮城'],
    [11, 44, 140.25, '北海道（西部：小樽・函館・伊達・後志 等）'],
    [12, 44, 142.25, '北海道（中央部：札幌・旭川・稚内・留萌 等）'],
    [13, 44, 144.25, '北海道（東部：北見・帯広・釧路・網走・根室）'],
    [14, 26, 142, '東京都（小笠原諸島）'],
    [15, 26, 127.5, '沖縄（沖縄本島周辺）'],
    [16, 26, 124, '沖縄（宮古・八重山）'],
    [17, 26, 131, '沖縄（大東諸島）'],
    [18, 20, 136, '東京都（沖ノ鳥島）'],
    [19, 26, 154, '東京都（南鳥島）'],
  ];
  const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X',
    'XI', 'XII', 'XIII', 'XIV', 'XV', 'XVI', 'XVII', 'XVIII', 'XIX'];

  const LIST = [];   // {epsg, zone, datum, label, short}
  const BY_EPSG = {};
  for (const [zone, lat0, lon0, area] of ZONES) {
    const def = `+proj=tmerc +lat_0=${lat0} +lon_0=${lon0} +k=0.9999 +x_0=0 +y_0=0 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs`;
    for (const [datum, base] of [['JGD2011', 6668], ['JGD2000', 2442]]) {
      const epsg = base + zone;
      const item = {
        epsg, zone, datum, lat0, lon0, area,
        label: `第${zone}系（${area}） - ${datum} (EPSG:${epsg})`,
        short: `第${zone}系 ${datum}`,
      };
      LIST.push(item);
      BY_EPSG[epsg] = item;
      if (G.proj4) G.proj4.defs(`EPSG:${epsg}`, def);
    }
  }

  /** GeoTIFF の geoKeys から EPSG を推定（見つからなければ null） */
  function detectFromGeoKeys(k) {
    if (!k) return null;
    const pcs = k.ProjectedCSTypeGeoKey;
    if (pcs && BY_EPSG[pcs]) return pcs;
    const cit = [k.GTCitationGeoKey, k.PCSCitationGeoKey, k.GeogCitationGeoKey].filter(Boolean).join(' ');
    const fromText = cit ? detectFromText(cit) : null;
    if (fromText) return fromText;
    // ユーザー定義の横メルカトル: 原点経緯度から系を照合
    const lon = k.ProjNatOriginLongGeoKey ?? k.ProjCenterLongGeoKey ?? k.ProjFalseOriginLongGeoKey;
    const lat = k.ProjNatOriginLatGeoKey ?? k.ProjCenterLatGeoKey ?? k.ProjFalseOriginLatGeoKey;
    if (lon != null && lat != null) {
      const z = ZONES.find(([, la, lo]) => Math.abs(la - lat) < 1e-4 && Math.abs(lo - lon) < 1e-4);
      if (z) return (/2000/.test(cit) ? 2442 : 6668) + z[0];
    }
    return null;
  }

  /** WKT / .prj / 引用文字列から EPSG を推定 */
  function detectFromText(s) {
    if (!s) return null;
    const t = String(s);
    // EPSG コード直書き（AUTHORITY["EPSG","6673"] など）。最後に現れる投影座標系コードを優先
    const codes = [...t.matchAll(/EPSG["',:\s]+(\d{4,5})/gi)].map((m) => +m[1]).filter((c) => BY_EPSG[c]);
    if (codes.length) return codes[codes.length - 1];
    const is2000 = /JGD[_\s-]?2000/i.test(t) && !/JGD[_\s-]?2011/i.test(t);
    const base = is2000 ? 2442 : 6668;
    let m = t.match(/Japan[_\s]Zone[_\s](\d{1,2})/i) || t.match(/平面直角座標系?\s*第?\s*(\d{1,2})\s*系/);
    if (m && +m[1] >= 1 && +m[1] <= 19) return base + +m[1];
    m = t.match(/Plane[_\s]Rectangular[_\s]CS[_\s]+([IVX]+)\b/i);
    if (m) {
      const z = ROMAN.indexOf(m[1].toUpperCase());
      if (z > 0) return base + z;
    }
    return null;
  }

  /** world(平面直角) → [lon, lat] */
  function toLonLat(epsg, x, y) { return G.proj4(`EPSG:${epsg}`, 'EPSG:4326', [x, y]); }
  /** [lon, lat] → world(平面直角) */
  function fromLonLat(epsg, lon, lat) { return G.proj4('EPSG:4326', `EPSG:${epsg}`, [lon, lat]); }

  G.CRS = { LIST, BY_EPSG, ZONES, detectFromGeoKeys, detectFromText, toLonLat, fromLonLat };
})(typeof self !== 'undefined' ? self : globalThis);
