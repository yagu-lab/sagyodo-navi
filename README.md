# 作業道NAVI

0.5m メッシュ等の DEM（数値標高モデル・GeoTIFF）から、林野庁「森林作業道作設指針」「森林作業道作設仕様書」の基準に沿った森林作業道の線形案を図上で自動提案・可視化するブラウザアプリ（PWA）です。

- すべての解析はブラウザ内で完結し、地形データや設計内容は外部へ送信しません（利用状況の把握のため、開いた日時・機種の種類などを記録します。地形データ・路線・座標などは記録しません）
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
- `sample/` … 「サンプルで試す」の地形データ（出典は下記・`sample/README.md`）

## ローカルでの起動
ブラウザの制約により `index.html` を直接開くと動作しません。Web サーバー経由で開いてください（例: `python3 -m http.server 8000` → http://localhost:8000/ ）。

## サンプルデータの出典
「サンプルで試す」の地形（`sample/sample_dem.tif`）は、以下の著作物を改変して利用しています。
兵庫県 50cmメッシュ DEM（2021～2022年度）、兵庫県（[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/deed.ja)）
