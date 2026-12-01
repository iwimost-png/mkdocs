# 設定と構成

## ディレクトリ構成

```text
.
├── .gitea/
│   └── workflows/
│       └── build-docs.yml          # Gitea Actions 用ビルドワークフロー
├── .gitignore
├── README.md
├── mkdocs.yml                      # MkDocs のメイン設定ファイル
├── requirements.txt                # 依存パッケージ一覧
├── hooks/
│   └── version_history.py          # ビルド時に Git 履歴・HTML を抽出するフック
└── docs/                           # ドキュメント本体（Markdown / 静的ファイル）
    ├── index.md                    # トップページ
    ├── version-diff.md             # バージョン履歴・色付き差分比較ページ
    ├── guide/
    │   ├── getting-started.md      # 使い方ガイド
    │   ├── markdown-samples.md     # Markdown 表現サンプル
    │   └── gitea-version-diff.md   # Gitea 連携・バージョン比較ガイド
    ├── reference/
    │   ├── configuration.md        # 本ページ
    │   └── faq.md                  # よくある質問
    ├── javascripts/
    │   └── version-diff.js         # 色付き差分エンジン（レンダリング／ソース）
    └── stylesheets/
        ├── extra.css               # カスタム CSS
        └── version-diff.css        # 差分ビューア用スタイル（ライト／ダーク対応）
```

!!! info "自動生成されるディレクトリ"
    - `.venv/` — ローカル実行用の Python 仮想環境（Git 管理対象外）
    - `site/` — `mkdocs build` で生成される静的サイト一式（Git 管理対象外）

## `mkdocs.yml` の主な設定

| キー | 役割 |
| :--- | :--- |
| `site_name` | サイト上部に表示されるタイトル |
| `theme` | テーマ（`material`）、言語（`ja`）、カラーパレット、UI 機能の設定 |
| `plugins` | 検索プラグイン（日本語・英語対応）などの設定 |
| `markdown_extensions` | アドモニション、コードハイライト、タブ、Mermaid 図などの拡張機能 |
| `extra_css` | 独自の CSS ファイルを読み込む設定 |
| `extra_javascript` | 差分ビューア用 JavaScript などの読み込み設定 |
| `hooks` | ビルド時に Git 履歴・HTML を抽出する Python フック（`hooks/version_history.py`） |
| `extra.version_diff` | Gitea リポジトリ URL や取得コミット数などのバージョン比較設定 |
| `nav` | サイドバー・タブに表示するページ階層 |

## テーマカラーの変更方法

`mkdocs.yml` の `theme.palette` 内にある `primary` と `accent` を変更するだけで配色を変えられます。

```yaml title="mkdocs.yml（抜粋）"
theme:
  name: material
  palette:
    - scheme: default
      primary: teal
      accent: amber
```

指定できる主な色: `red`, `pink`, `purple`, `indigo`, `blue`, `cyan`, `teal`, `green`, `orange`, `blue grey`, `black` など。
