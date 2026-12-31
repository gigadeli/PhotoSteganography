# PhotoSteganography

JPEG / PNG の画像データそのものに任意のファイルを埋め込み、元画像なしで取り出すツールです。PNG では画素値、JPEG では量子化済み DCT 係数を変更し、EXIF、コメント、独自チャンク、EOI 以降への追記は使いません。ファイルモードの出力は入力と同じ形式(JPEG なら JPEG、PNG なら PNG)、SNS モードの出力は常に JPEG です。

| | ファイルモード | SNS モード |
|---|---|---|
| 渡し方 | ファイルのまま送る | 再エンコードするサイトに投稿する |
| 容量(4K の例) | JPEG 約 40〜80 KiB、PNG 数百 KiB〜 | 約 0.6〜1.0 KB(正方形なら最大約 1.7 KB) |
| 再圧縮、縮小 | 失われる | 復元を目指す(模擬変換での測定値は設計書 §9.7 と §13。保証はしない) |
| 変更の目立ちにくさ | 高い | 低い |

**バイト形式はまだ確定していません。** 確定(設計書 §14 の「形式の凍結」)までは、今の版で埋め込んだ画像を後の版で取り出せなくなる可能性があります。長期の保管には使わないでください。

## 必要なものと準備

Node.js 26 以上が必要です。リポジトリのフォルダーで依存パッケージをインストールします。

```powershell
npm install
```

## CLI の使い方

`src/cli/main.ts` を Node.js で直接実行します。以下はリポジトリのフォルダーで実行する例です(画像は Windows 付属の壁紙を使っています)。

```powershell
$img = "C:/Windows/Web/Wallpaper/ThemeA/img20.jpg"

# 埋め込める容量(ファイルモードと SNS モード)を表示する
node src/cli/main.ts capacity $img

# ファイルモードで埋め込む
node src/cli/main.ts embed $img secret.txt -o out.jpg --mode file --no-passphrase

# 取り出す(ファイルモードと SNS モードを自動で試す)
node src/cli/main.ts extract out.jpg -d restored --no-passphrase

# SNS モードで埋め込む(模擬変換の結果も表示される)
node src/cli/main.ts embed $img secret.txt -o post.jpg --mode sns --no-passphrase

# 試験画像を作る / 投稿後に取得し直した画像を調べる
node src/cli/main.ts probe make $img -o probe.jpg
node src/cli/main.ts probe read probe.jpg
```

- `--mode` は `file` か `sns` です。省略すると端末で用途を尋ね、対話できない環境ではエラーになります。
- パスフレーズは端末で尋ねられます(入力は表示されない)。`--pass-file <パス>`(UTF-8、4 KiB まで、BOM なし)でも指定でき、`--no-passphrase` は誰でも取り出せる公開モードです(上の例はそのまま動かせるよう `--no-passphrase` を使っています)。
- 出力ファイルは既存のものを上書きしません。
- 写真、べた塗りの多いイラスト、白黒の線画を自動で見分け、種類に合わせて処理します。SNS モードでは、白や黒の多い画像のコントラストをわずかに下げて復元しやすくします。`--kind` で種類を、`--no-headroom` でコントラストを変えないことを指定できます。
- その他のオプションは `node src/cli/main.ts --help` で確認できます。

## GUI

```powershell
npm run web
```

ビルドとプレビューが実行され、表示された localhost の URL をブラウザーで開くと GUI が使えます。画面は「埋め込む」「取り出す」の 2 つです。開発中は `npm run web:dev` を使います。

## 守られること、守られないこと

守られること(設計上の目標):

- 任意のバイナリ(複数ファイル可)をビット単位で復元する
- 十分な強度のパスフレーズを使うと、内容とファイル名が認証付き暗号で保護される
- 「データなし」「パスフレーズ違い」「破損」は同じエラーになり、区別されない
- 通信しない(ローカル完結)

守られないこと:

- **存在の秘匿**: 配置規則は公開で、ツールを知る人は埋め込みを識別できる。守られるのは内容だけ。
- **再圧縮・縮小**: ファイルモードは再圧縮で失われる。SNS モードは縦横比を保った縮小と再圧縮を想定しているが、切り抜き、回転、余白の追加、スクリーンショット、フィルター、文字の重ね書きには対応しない。SNS モードの結果は模擬変換での測定値(設計書 §9.7)で、成功を保証しない。
- **実際の SNS**: 実際の SNS での動作は未確認。投稿後に自分で画像を取得し直し、`probe` や `extract` で確かめる。サイトの仕様は変わるため、内蔵の一覧を根拠にしない。
- GIF、WebP、HEIC、動画への埋め込みには対応しない。

利用上の注意(設計書 §11):

- ファイルモードの出力は「ファイル」として送る。コピー&ペースト、編集後の保存、画像の自動最適化で失われる。
- SNS モードの出力は、投稿後に自分で取得し直して復元できるか確かめる。原寸に近い画像を保存し、投稿時に切り抜かない。
- 元画像を公開しない。使い回さない。比較すれば変更箇所がわかる。
- JPEG から変換した PNG は、JPEG の痕跡との食い違いが手がかりになりうるため勧めない。

## 開発

```powershell
npm test
npm run typecheck
```

- **Python による照合**: リポジトリ直下に `.venv` を作り、`tools/requirements.txt` を入れます。`.venv` がなければ該当する試験は省かれます。

  ```powershell
  python -m venv .venv
  .venv\Scripts\python -m pip install -r tools/requirements.txt
  ```

- **画像の種類の判定**: しきい値を変えたら、`node tools/measure-kinds.ts <画像のフォルダー>` で測り直します。
- **ブラウザ試験**: インストール済みの Edge か Chrome があれば動き、どちらもなければ省かれます。
- **固定テストベクトル**: `test/vectors/` の固定テストベクトルは、形式の凍結(設計書 §14)まで暫定です。作り直すには次を実行します。凍結後に値が変わった場合は互換性が壊れています。

  ```powershell
  node tools/make-vectors.ts
  ```
