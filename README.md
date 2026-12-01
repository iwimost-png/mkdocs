# MkDocs 動作確認用テンプレート

MkDocs と Material for MkDocs を使用したドキュメントサイトの動作確認用一式です。

## 構成

- `mkdocs.yml` — MkDocs / Material for MkDocs 設定ファイル
- `requirements.txt` — Python 依存パッケージ
- `docs/` — サンプルドキュメント（Markdown、カスタム CSS）
- `.gitignore` — `.venv/` や `site/` などの除外設定

## 動作確認手順

### すでにセットアップ済みの仮想環境 (`.venv`) を使う場合

```powershell
# ローカルサーバー起動（ブラウザで http://127.0.0.1:8000 を開く）
.\.venv\Scripts\mkdocs.exe serve

# 静的サイトビルド（site/ に出力）
.\.venv\Scripts\mkdocs.exe build --strict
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
