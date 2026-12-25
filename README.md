# WEB版MMLDRV（公開用プレイヤー）

mmldrv2 の MML をブラウザだけで再生するプレイヤーです。
YM2151 / YM2608 / SPW(SPPCM) の複数モジュールを同時再生します
（FMコアは fmgen 008 の WebAssembly 版が既定）。

**曲データは同梱していません。** お手持ちの MML をエディタに貼り付けて
（または .mml ファイルを読み込んで）再生する使い方を想定しています。
SPW を使う曲では、別途サンプルファイル（.wav / .mpd）の追加が必要です（.zip のまま追加すれば中身を展開して登録します）。
まず試す場合は、UI の「デモを読み込む」ボタンで同梱のデモ曲
（`demo.mml`、動作確認用の自作フレーズ）が再生できます。

## 使い方

1. ページを開く
2. 「デモを読み込む」を押す → 「読み込む」→「▶ 再生」
   （自分の曲は、MML を貼り付けるか .mml ファイルを選んで読み込む）
3. エディタは純正 mmldrv2 付属エディタ準拠の色分け・行番号付き。
   編集して「読み込む」を押せば再コンパイルされます
   （Ctrl+Enter = 読み込んで再生、Tab = タブ挿入）

## GitHub Pages での公開手順

このフォルダの中身がそのまま公開用一式です（フラット版：全ファイルを
ルートに平置きする構成です）。

1. GitHub で新しいリポジトリを作成する（Public）
2. このフォルダの**中身すべて**をリポジトリのルートにアップロードする
   - 全ファイルが平置き構成なので、フォルダは作らず、ファイルを
     そのまま「Add file → Upload files」へドラッグ＆ドロップ
     してください（アップロード時にフォルダ構造は不要です）
3. リポジトリの Settings → Pages で、Source を「Deploy from a
   branch」、Branch を `main` / `(root)` に設定して Save
4. 数分待つと `https://<ユーザー名>.github.io/<リポジトリ名>/`
   で公開されます（サブパス公開でも相対パスで動作します）

### ホスティング時の注意

- **http(s) 配信が必須**です。AudioWorklet は secure context
  （https、または localhost）でのみ動作し、`file://` では動きません。
  GitHub Pages は https なので問題ありません
- **.wasm の MIME タイプ**: `fmgen.wasm` と
  `ymfm.wasm` が `application/wasm` で配信される
  必要があります。GitHub Pages では正しく配信されます。
  他のホスティングを使う場合は MIME 設定をご確認ください
  （WASM が読めない場合は FM コアの選択肢が JS 近似コアに
  フォールバックします）
- 全リソースは**相対パス**参照です。ドメイン直下でも
  サブパス（`/<リポジトリ名>/`）でもそのまま動作します
- `presets/` フォルダは公開版には含まれていません。UI の
  プリセット節は `presets/manifest.json` が無い場合に自動で
  非表示になります

## ローカルで試す場合

```
cd <このフォルダ>
python3 -m http.server 8765
```

Chrome で http://127.0.0.1:8765/ を開いてください。

## 構成

- `index.html` — プレイヤー UI（MML エディタ内蔵）
- `compiler.js` — mmldrv2 方言 MML コンパイラ
- `src/zip-extract.js` — サンプル ZIP の展開（無圧縮 / deflate 対応、外部ライブラリ不使用）
- `ym2151.js` / `ym2608.js` / `spw.js` — YM2151 / YM2608(FM+SSG) / SPW ドライバ
- `worklet.js` ほか — AudioWorklet エンジンと FM コアアダプタ
  - `fmgen.js` / `fmgen.wasm` — fmgen 008（cisc 氏）を自前で WASM 化したもの（既定コア）
  - `ymfm.js` / `ymfm.wasm` — ymfm（Aaron Giles 氏）を自前で WASM 化したもの
  - `fm-core.js` — 自作 JS FM コア（フォールバック用）
- `demo.mml` — 動作確認用デモ曲（オリジナルフレーズ）
- `fmgen-readme.txt` / `fmgen-CREDITS.txt` / `ymfm-LICENSE.txt` — 使用ライブラリのライセンス・クレジット

## ライセンス / クレジット

- FM コア「fmgen」は cisc 氏作（FM Sound Generator, Copyright (C)
  cisc 1998, 2003）。ソースコードは無改変で使用し、WASM 化の
  wrapper / アダプタのみ本プロジェクトが追加しました。条件の原文は
  `fmgen-readme.txt`（配布物 readme の無改変複製）、
  クレジットと追加点の明示は `fmgen-CREDITS.txt` を参照
  してください。本プレイヤーは fmgen の条件に従い、無償・非商用で
  公開しています
- FM コア「ymfm」は Aaron Giles 氏作（BSD 3-Clause License、
  `ymfm-LICENSE.txt`）
- 本プレイヤー本体（MML コンパイラ／ドライバ／UI）は mmldrv2 の
  MML 仕様を独自に再実装したものです
- mmldrv2       Copyright(C) 2024- gasshi
