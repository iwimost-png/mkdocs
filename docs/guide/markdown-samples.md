# Markdown 表現サンプル

このページでは、本テンプレートで有効化されている Markdown 拡張機能の表示を確認できます。

## アドモニション（強調ボックス）

!!! note "補足 (Note)"
    一般的な補足説明を記述するときに使います。

!!! tip "ヒント (Tip)"
    便利な使い方やベストプラクティスを紹介するときに便利です。

!!! warning "注意 (Warning)"
    操作時の注意点や破壊的変更など、必ず確認してほしい制約事項を目立たせたいときに使います。

??? info "折りたたみ可能なボックス（クリックで開閉）"
    `???` を使うと、初期状態で折りたたまれた詳細ブロックを作成できます。
    `???+` にすると初期状態で開いた状態になります。

## コードブロック

タイトル・行番号・コピーボタン付きのコードブロックです。

```python title="hello.py" linenums="1"
def greet(name: str, version: str = "v1.1.0") -> str:
    """バージョン付きの挨拶メッセージを返す。"""
    return f"こんにちは、{name} ({version}) さん！"


if __name__ == "__main__":
    print(greet("MkDocs"))
```

インラインコードハイライトの例: `#!python print("Hello, MkDocs!")`

## タブ切替

同じグループ名のタブはページ全体で連動します（`content.tabs.link` 有効）。

=== "Python"

    ```python
    print("Hello from Python")
    ```

=== "JavaScript"

    ```javascript
    console.log("Hello from JavaScript");
    ```

=== "PowerShell"

    ```powershell
    Write-Output "Hello from PowerShell"
    ```

## 表（テーブル）

| コマンド | 用途 | 備考 |
| :--- | :--- | :--- |
| `mkdocs serve` | ローカル確認用サーバー起動 | 既定は `http://127.0.0.1:8000`（ホットリロード対応） |
| `mkdocs build` | 静的サイト生成 | `site/` に出力 |
| `mkdocs build --strict` | 厳格モードでビルド | 警告をエラーとして扱う |
| `mkdocs gh-deploy` | GitHub Pages へ公開 | `gh-pages` ブランチへプッシュ |
| `git tag -a v1.1.0` | バージョンタグ付与 | バージョン比較画面の候補に追加 |

## タスクリスト

- [x] MkDocs と Material テーマの導入
- [x] 日本語検索の設定
- [x] サンプルページの作成
- [x] バージョン間の差分ハイライト確認用データを整備

## Mermaid 図（フローチャート）

フローチャートを Markdown 内に直接記述できます。バージョン比較画面では、追加・変更・削除されたノードと接続線が色分け表示されます。

```mermaid
flowchart LR
    A[docs/*.md を編集] --> B{確認方法}
    B -->|開発中| C[mkdocs serve]
    B -->|公開前| D[mkdocs build --strict --clean]
    C --> E[ブラウザで自動リロード確認]
    D --> F[Gitea Actions で自動デプロイ]
    D --> G[バージョン比較画面で差分確認]
    G --> I[図・シーケンスの視覚差分を確認]
```

## Mermaid 図（シーケンス図）

処理の流れをシーケンス図として記述できます。バージョン比較画面では、追加されたやり取りが緑帯・削除されたやり取りが赤帯でハイライトされます。

```mermaid
sequenceDiagram
    participant U as 作成者
    participant G as Gitea
    participant CI as Gitea Actions
    participant S as MkDocs サイト
    U->>G: Markdown・図を編集してタグ (v2.2.0) を push
    G->>CI: ビルドジョブを起動 (fetch-depth: 0)
    CI->>CI: Git 履歴から version-history.json と図履歴を生成
    CI->>CI: mkdocs build --strict を実行
    CI->>S: 静的サイトを自動デプロイ
    U->>S: 2バージョンの図・文章差分を色付きで閲覧
```

## システム構成図（SVG 画像）

SVG や PNG などの図・画像ファイルも各コミット時点の履歴を保持し、並列比較・スライダー比較・重ね合わせ差分で確認できます。

![システム構成図](../images/architecture.svg)

## 脚注

MkDocs は Python 製の静的サイトジェネレーターです[^1]。

[^1]: 公式ドキュメントは [mkdocs.org](https://www.mkdocs.org/) で参照できます。
