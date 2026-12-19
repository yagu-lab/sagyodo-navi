# 作業道NAVI

0.5m メッシュ等の DEM（数値標高モデル・GeoTIFF）から、林野庁「森林作業道作設指針」「森林作業道作設仕様書」の基準に沿った森林作業道の線形案を図上で自動提案・可視化するブラウザアプリ（PWA）です。

- すべての解析はブラウザ内で完結し、地形データや設計内容は外部へ送信されません
- 平面直角座標系 第1系〜第19系（JGD2011 / JGD2000）に対応
- 一度開けばオフラインでも動作します（背景地図を除く）

by YAGU-LAB

> 本線形案は図上検討の参考案であり、実際の作設にあたっては現地踏査および土質・水系の確認を行うこと。

変更履歴と現在の機能一覧は [アプリ変更メモ.md](アプリ変更メモ.md) を参照してください。

## 構成
- `index.html` … 本体
- `js/` … 画面処理（app / viewer / profile）、座標系（crs）、Shapefile・GeoJSON 読込（vector）、解析エンジン（engine）、Web Worker（worker）
- `lib/` … 同梱ライブラリ（geotiff.js, proj4js。ライセンスは `lib/LICENSES.txt`）
- `reference/` … 参照資料

## ローカルでの起動
ブラウザの制約により `index.html` を直接開くと動作しません。Web サーバー経由で開いてください（例: `python3 -m http.server 8000` → http://localhost:8000/ ）。
