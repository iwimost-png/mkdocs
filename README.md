# MkDocs 動作確認用テンプレート（Gitea バージョン差分比較対応）

MkDocs と Material for MkDocs を使用したドキュメントサイトの動作確認用一式です。
ビルド時に Git / Gitea のバージョン履歴（タグ・コミット）を取り込み、サイト上で任意の2バージョン間の差分を色付き（追加＝緑／削除＝赤）で比較できます。

## 構成

- `mkdocs.yml` — MkDocs / Material for MkDocs 設定ファイル
- `hooks/version_history.py` — ビルド時に Git 履歴・事前レンダリング HTML を `site/assets/version-history.json` へ出力するフック
- `hooks/wysiwyg_editor.py` / `tools/mkdocs_wysiwyg/` — `mkdocs serve` 中にブラウザ上で Word のように編集して `.md` へ反映する WYSIWYG エディタ（詳細: [`tools/mkdocs_wysiwyg/README.md`](tools/mkdocs_wysiwyg/README.md)）
- `docs/version-diff.md` — バージョン比較ページ
- `docs/javascripts/version-diff.js` / `docs/stylesheets/version-diff.css` — レンダリング差分・ソース差分（Unified / Side-by-Side）ビューア
- `.gitea/workflows/build-docs.yml` — Gitea Actions 用ビルドワークフロー（`fetch-depth: 0` 設定済み）
- `requirements.txt` — Python 依存パッケージ
- `docs/` — サンプルドキュメント（Markdown、カスタム CSS）

## 動作確認手順

### すでにセットアップ済みの仮想環境 (`.venv`) を使う場合

```powershell
# ローカルサーバー起動（ブラウザで http://127.0.0.1:8000 を開く）
.\.venv\Scripts\mkdocs.exe serve

# 静的サイトビルド（site/ に出力）
.\.venv\Scripts\mkdocs.exe build --strict
```

起動後、上部タブの **「バージョン比較」**（`http://127.0.0.1:8000/version-diff/`）を開くと、サンプルタグ（`v1.0.0` / `v1.1.0` / `v2.0.0`）間の色付き差分を確認できます。

### ブラウザ上での WYSIWYG 編集

`mkdocs serve` 起動中に任意のページを開くと、右下に **「✏️ 編集」「VS Code」「Git」** のボタンが表示されます。
「✏️ 編集」（または `Ctrl+E`）を押すと実際の Material テーマの見た目のまま編集でき、保存時には編集したブロックだけを Markdown に変換して `.md` ファイルへ反映します。`mkdocs build` 実行時には編集 UI やマーカーは一切出力されません。
設定オプション・ショートカット・他プロジェクトへの流用手順は [`tools/mkdocs_wysiwyg/README.md`](tools/mkdocs_wysiwyg/README.md) を参照してください。

### Gitea リポジトリとの連携

`mkdocs.yml` の `extra.version_diff.gitea_repo_url` に Gitea リポジトリ URL を指定すると、差分比較画面から Gitea の比較画面（`/compare/<旧>...<新>`）や対象コミットのファイルページへ直接リンクされます。

```yaml
extra:
  version_diff:
    gitea_repo_url: https://gitea.example.com/owner/repo
```

### 新規環境で最初からセットアップする場合

```powershell
# 仮想環境を作成して有効化
python -m venv .venv
.\.venv\Scripts\Activate.ps1

# 依存パッケージをインストール
pip install -r requirements.txt

# ローカルサーバー起動
mkdocs serve
```
