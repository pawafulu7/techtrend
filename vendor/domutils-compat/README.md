# domutils-compat

cheerio 1.2.0（npm の最新版）は domutils 3 に依存する。domutils 3 には修正版の無い脆弱性
（GHSA-67qx-9g9r-35qr・GHSA-qx47-vpjg-465w）があり、修正版の 4 系は `isTag` を無くしたので、
上書きするだけでは cheerio のセレクタがすべて `adapter.isTag is not a function` で失敗する。
ここでは domutils 4.1.2 に `isTag` だけを足して渡す。

## 消す時期

domutils 4 に対応した cheerio が npm に出たら（上流の main は対応済み）、cheerio を上げて次を消す。

- このディレクトリ
- `package.json` の `dependencies.domutils` と `overrides.cheerio`
- `Dockerfile`・`Dockerfile.test`・`Dockerfile.playwright` の `COPY ... vendor`
