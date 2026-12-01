# MkDocs サンプルドキュメント

**MkDocs** と **Material for MkDocs** を使ったドキュメントサイトの動作確認用テンプレートです。
ナビゲーションタブ、日本語検索、ライト／ダークモード切替、コードコピー、Mermaid 図に加え、**Git / Gitea のバージョン履歴から2バージョンを比較して差分を色付き表示する機能** を備えています。

<div class="grid cards" markdown>

-   :material-file-compare:{ .lg .middle } **バージョン比較（色付き差分）**

    ---

    2つのタグ・コミットを選択し、追加（緑）・削除（赤）のハイライト付きでレンダリング差分やソース差分を比較できます。

    [:octicons-arrow-right-24: バージョン比較を開く](version-diff.md)

-   :material-rocket-launch:{ .lg .middle } **はじめに**

    ---

    仮想環境の起動からローカルプレビュー・静的ビルドまでの手順を確認できます。

    [:octicons-arrow-right-24: ガイドを見る](guide/getting-started.md)

-   :material-language-markdown:{ .lg .middle } **Markdown 表現サンプル**

    ---

    警告ボックス、コードハイライト、タブ切替、表、Mermaid 図などの表示を確認できます。

    [:octicons-arrow-right-24: サンプルを見る](guide/markdown-samples.md)

-   :material-cog:{ .lg .middle } **設定と構成**

    ---

    ディレクトリ構成と `mkdocs.yml` の主な設定項目の解説です。

    [:octicons-arrow-right-24: リファレンスを見る](reference/configuration.md)

-   :material-frequently-asked-questions:{ .lg .middle } **よくある質問 (FAQ)**

    ---

    ポート番号の変更や厳格ビルド、GitHub Pages への公開方法などをまとめています。

    [:octicons-arrow-right-24: FAQ を見る](reference/faq.md)

</div>

## クイック動作確認チェックリスト

- [x] 上部のナビゲーションタブ（ホーム / ガイド / リファレンス）が切り替わる
- [x] 右上の検索バーで日本語キーワード（例: `ビルド`, `Mermaid`）がヒットする
- [x] 右上のアイコンからライト／ダークモードが切り替わる
- [x] [Markdown 表現サンプル](guide/markdown-samples.md) の各コンポーネントが正しく表示される
- [x] [バージョン比較](version-diff.md) で2バージョン（例: `v1.0.0` と `v2.0.0`）の色付き差分が表示される
