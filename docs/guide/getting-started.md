# はじめに

このページでは、ローカル環境でドキュメントをプレビューおよびビルドする手順を説明します。

## 1. 仮想環境のセットアップ

プロジェクトルートで仮想環境を作成し、必要なパッケージをインストールします。

=== "Windows (PowerShell)"

    ```powershell
    # 仮想環境の作成（未作成の場合）
    python -m venv .venv

    # 仮想環境の有効化
    .\.venv\Scripts\Activate.ps1

    # 依存パッケージのインストール
    pip install -r requirements.txt
    ```

=== "macOS / Linux"

    ```bash
    # 仮想環境の作成（未作成の場合）
    python3 -m venv .venv

    # 仮想環境の有効化
    source .venv/bin/activate

    # 依存パッケージのインストール
    pip install -r requirements.txt
    ```

!!! tip "uv を使う場合"
    `uv` がインストールされている環境では、以下のコマンドで高速にセットアップできます。

    ```powershell
    uv venv --seed .venv
    uv pip install --python .\.venv\Scripts\python.exe -r requirements.txt
    ```

## 2. ローカルサーバーでプレビュー

以下のコマンドを実行すると、ホットリロード対応の開発サーバーが起動します。

```bash
mkdocs serve -a 127.0.0.1:8000
```

ブラウザで `http://127.0.0.1:8000` を開くとサイトが表示されます（ポートを変更したい場合は `127.0.0.1:8080` などを指定できます）。
`docs/` 配下の Markdown ファイルを編集して保存すると、ブラウザの表示が自動で再読み込みされます。

## 3. 静的サイトをビルド

本番配布用の HTML / CSS / JS 一式を `site/` ディレクトリに出力します。

```bash
mkdocs build --strict --clean
```

!!! note "`--strict` と `--clean` オプションについて"
    `--strict` を付けると、リンク切れなどの警告（WARNING）があった場合にビルドをエラー終了させられます。
    `--clean` を併用すると古い生成物を削除してから出力するため、CI や Gitea Actions での検証に最適です。

## 4. 新しいページを追加する

1. `docs/` 配下に新しい `.md` ファイルを作成します（例: `docs/guide/new-page.md`）。
2. `mkdocs.yml` の `nav:` に項目を追加します。

```yaml title="mkdocs.yml"
nav:
  - ホーム: index.md
  - ガイド:
      - はじめに: guide/getting-started.md
      - 新しいページ: guide/new-page.md
```
