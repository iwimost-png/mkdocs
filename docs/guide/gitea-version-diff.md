# Gitea バージョン比較ガイド

このドキュメントサイトでは、**Gitea（Git）のバージョン履歴（タグ・コミット）** をビルド時に自動で取り込み、[バージョン比較](../version-diff.md) 画面で任意の2バージョン間の差分を色付きで比較できます。

## 仕組み

1. `mkdocs build` / `mkdocs serve` の実行時に、[hooks/version_history.py](https://www.mkdocs.org/user-guide/configuration/#hooks) が Git のタグ・コミット履歴と各バージョンの Markdown・レンダリング済み HTML を `site/assets/version-history.json` に出力します。
2. [バージョン比較](../version-diff.md) ページでは、クライアントサイド差分エンジンにより、以下の3モードをリアルタイムに切り替えて表示します。
   - **レンダリング差分**: 見出し・段落・表・アドモニション・コードブロックなどの見た目を維持したまま、<span class="vdiff-stat-ins">追加＝緑</span> / <span class="vdiff-stat-del">削除＝赤</span> で色付け表示
   - **図・フローチャート・シーケンス図の視覚差分**:
     - **Mermaid フローチャート**: 追加ノード・接続線を緑、変更ノードを黄（並列時は旧＝赤／新＝緑）、削除ノード・接続線を赤破線で自動色分けし、「ビジュアル並列比較」「統合図（1枚で色分け）」「Mermaid ソース差分」を切替可能
     - **Mermaid シーケンス図**: 追加アクター・処理行を緑帯、削除処理行を赤帯で強調し、並列比較・統合図・ソース差分を切替可能
     - **SVG / PNG 画像図**: 各コミット時点の画像アセットを履歴保存し、「並列比較」「スライダー比較」「重ね合わせ差分（`mix-blend-mode: difference`）」で比較可能
   - **ソース差分 (Unified)**: 行番号・単語ハイライト付きの統合差分表示
   - **ソース差分 (Side-by-Side)**: 旧バージョン（左）と新バージョン（右）の並列比較表示

## Gitea リポジトリとの連携設定

`mkdocs.yml` の `extra.version_diff.gitea_repo_url` に Gitea リポジトリの URL を設定すると、差分比較画面から Gitea の比較画面（`/compare/<旧>...<新>`）や対象コミットのファイル表示（`/src/commit/<SHA>/docs/...`）へ直接リンクできるようになります。

```yaml title="mkdocs.yml（抜粋）"
extra:
  version_diff:
    gitea_repo_url: https://gitea.example.com/owner/repo
    max_commits: 50
    include_working_tree: true
```

## Gitea Actions での自動ビルド

Gitea Actions でドキュメントをビルドする際は、**過去のコミット履歴とタグを取得するために `fetch-depth: 0` を必ず指定**してください。

リポジトリ内の `.gitea/workflows/build-docs.yml` にそのまま使えるワークフローを同梱しています。

```yaml title=".gitea/workflows/build-docs.yml（抜粋）"
steps:
  - name: Checkout full Git history and tags
    uses: actions/checkout@v4
    with:
      fetch-depth: 0
```

!!! tip "Gitea 本体の画面で2バージョンを比較したい場合"
    Gitea の Web UI 上でも、以下の URL 形式を使うと任意の2つのタグ・ブランチ・コミット間の色付き差分を直接開けます。

    ```text
    https://gitea.example.com/<owner>/<repo>/compare/v1.0.0...v2.0.0
    ```
