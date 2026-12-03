# 既存 MkDocs プロジェクトへの「バージョン履歴・色付き差分比較」機能追加プロンプト

以下の枠内（`---` 〜 `---`）をコピーし、`【事前入力】` セクションの値を対象プロジェクトに合わせて書き換えて AI エージェントへ渡してください。

> **使い分けのヒント**
> - 本リポジトリ（参照元）をエージェントが読み取れる環境では、`参照元リポジトリ` を指定すると既存実装をベースに高速・正確に移植できます。
> - 本リポジトリにアクセスできない環境でも、下の仕様書だけで同等機能を新規実装できるように構成しています。

---

## プロンプト本文

既存の MkDocs プロジェクトに、**Git / Gitea のバージョン履歴（タグ・コミット）から任意の2バージョンを選択し、文章・表・コード・Mermaid 図（フローチャート／シーケンス図）・画像（SVG / PNG）の差分を色付きで比較できる機能**を追加してください。

### 【事前入力】（対象プロジェクトに合わせて書き換えてください）

- **参照元リポジトリ（任意・アクセス可能な場合）**: `c:\Users\User\OneDrive\デスクトップ\work\mkdocs\mkdocs`（または Gitea / GitHub の URL）
  - 参照可能な場合は、以下の実装をベースに対象プロジェクトの構成（テーマ・ディレクトリ・既存設定）へ適合させて移植すること：
    - `hooks/version_history.py`
    - `docs/version-diff.md`
    - `docs/javascripts/version-diff.js`
    - `docs/stylesheets/version-diff.css`
    - `.gitea/workflows/build-docs.yml`（任意）
- **Gitea リポジトリ URL（任意）**: `https://gitea.example.com/owner/repo`（未定の場合はコメントアウトで設定欄のみ用意）
- **対象 MkDocs の `docs_dir`**: `docs`（`mkdocs.yml` の設定を確認し、異なる場合はそちらに合わせる）
- **履歴取得の上限コミット数**: `50`（必要に応じて調整）
- **Gitea Actions ワークフロー作成**: 必要 / 不要（不要なら削除）

---

### 1. 事前調査と非破壊マージの原則

実装前に必ず対象リポジトリの `mkdocs.yml`、ディレクトリ構成、仮想環境／依存パッケージ、既存 Git 履歴（`git log` / `git tag`）を確認し、以下を守ってください。

1. **既存設定を破壊しない**: `mkdocs.yml` の既存の `nav`、`plugins`、`markdown_extensions`、`hooks`、`extra`、`extra_css`、`extra_javascript` は削除・上書きせず、必要な項目だけを追記・マージすること。
2. **テーマ互換性**:
   - Material for MkDocs（`theme.name: material`）の場合はライト／ダークモード（`default` / `slate`）、`hide: [navigation, toc]`、`#__config` の `base` パス、`document$.subscribe`（`navigation.instant`）に対応すること。
   - Material 以外のテーマ（`mkdocs` / `readthedocs` 等）が使われている場合は、CSS 変数フォールバックとサイトルート相対パス解決が崩れないよう調整すること。
3. **既存ドキュメントを変更しない**: 既存のページ本文やファイル名は原則変更せず、機能追加に必要なファイルのみを追加すること（確認用コミットやタグも勝手には作成しないこと）。
4. **監視ループ・ビルド警告を防ぐ**: 履歴 JSON と過去画像 blob は必ず `site/` 配下（`on_post_build`）へ出力し、`docs/` 配下にはビルド生成物を書かないこと。`mkdocs build --strict` で警告・エラーが出ないこと。

---

### 2. 実装要件

#### 2-1. ビルド時履歴抽出フック（`hooks/version_history.py`）

MkDocs 標準の `hooks:` 機能（`on_post_build`）で以下を実装してください。

- **Git 履歴・タグ抽出**:
  - `git -c core.quotepath=false` および UTF-8 指定、パス Unicode NFC 正規化・`repo_root` の `.resolve()`・大文字小文字吸収（Windows の `Docs` vs Git ツリー `docs` 等）により、日本語ファイル名・Windows / macOS・シンボリックリンク環境でも文字化けや誤検出を起こさない。
  - `git show-ref --tags -d` で軽量タグ・注釈付きタグ（`^{}` デリファレンス）の両方を対象コミット SHA へ正確に紐付け、タグ名は自然順（`v1.10.0 > v1.2.0`）で整列する。
  - `docs_dir` 配下を変更したコミット（最大 `max_commits` 件）に加え、`HEAD`（パス限定マージ簡略化で落ちた場合）およびタグ付きコミットも **件数上限で切り捨てず** 漏れなく含める。コミット順序は ISO-8601 文字列ソートを避け、`git log` の親子順序を維持しつつ別ブランチ等の追加タグを UTC コミッター UNIX 時刻（`%ct`）降順でマージする（タイムゾーン混在・リベース PR・PC 時刻ズレによる順序逆転を防止）。
  - Git リポジトリ外やコミット 0 件の環境でもクラッシュせず空履歴 JSON を出力する。
- **未コミット作業ツリー対応（`include_working_tree: true`）**:
  - `versions[0]` ではなく必ず実際の **`HEAD`** と比較し、`docs_dir` に `HEAD` と異なる未コミット変更がある場合のみ、先頭に仮想バージョン `WORKING_TREE`（`作業中`）を追加して `mkdocs serve` 中のリアルタイム比較を可能にする。作業ツリーがクリーンな場合は追加せず、不要な画像 blob も書き出さない。
  - 誤って `WORKING_TREE` や「追加」が検出されないよう、`.gitignore` 対象ファイル（`git check-ignore --stdin -z`、`docs_rel` 基準の大文字小文字正規化付き）の除外、Windows `core.autocrlf=true` による `.svg` の `\r\n` 正規化比較、大文字小文字非区別 FS での `os.path.samefile` による `HEAD` パス正規化、および `git ls-tree -r -l` による画像サイズ上限（`0 < size <= 1 MiB`）の完全一致を行うこと。
- **Markdown 事前レンダリングと重複排除**:
  - `git ls-tree -r -l` と `git cat-file -p` で各バージョンの `.md` を取得し、blob SHA 単位で重複排除する。
  - UTF-8 BOM（`\ufeff`）および YAML / MultiMarkdown フロントマター（`mkdocs.utils.meta.get_data` 相当）を除去してから HTML 変換・タイトル抽出を行い、フロントマターが `<hr>` や `<p>` として差分画面に露出しないようにする。
  - `config["markdown_extensions"]` と `config["mdx_configs"]` をディープコピー（コピー不可オブジェクトへの防御的フォールバック付き）して Python-Markdown で事前 HTML 化する（MkDocs 本体の設定オブジェクトは変更しない）。`tables` / `fenced_code` の有効化を保証し、一部拡張の初期化に失敗しても利用可能な拡張を個別に残すフォールバックとする。
  - 差分表示のノイズや ID 衝突を避けるため、履歴用レンダラーでは `toc.permalink = False`（`markdown.extensions.toc` 含む）、`pymdownx.highlight.anchor_linenums = False` とする。
  - `exclude_pages`（既定 `["version-diff.md"]`）は比較対象から除外する。
- **画像アセット（図）の履歴抽出**:
  - 各コミット時点の `docs_dir` 配下の画像ファイル（`.svg`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`、`0 < サイズ <= 1 MiB`）を `git cat-file blob` で抽出し、`site/assets/version-blobs/<blob_sha先頭16桁><拡張子>` へ重複排除して書き出す。
  - 履歴 HTML 内のローカル相対 `<img src="...">`（シングルクォート含む）を解決（URL エンコードされた日本語パスは `urllib.parse.unquote` + NFC 正規化、さらに大文字小文字フォールバックで解決）し、`data-vdiff-asset="<ファイル名>"` 属性を付与する。
  - ページ blob キーに参照画像ハッシュを含めることで、Markdown 本文が未変更で画像ファイルのみ差し替わったコミットも「変更あり」として検出できるようにする。
- **出力スキーマ（`site/assets/version-history.json`）**:
  - `generated_at`, `gitea_repo_url`, `gitea_configured`, `docs_rel`, `use_directory_urls`, `versions[]`（`sha`, `short_sha`, `date`, `author`, `subject`, `tags`, `is_working_tree`, `files`, `assets`）, `pages[]`（`path`, `title`, `url_path`）, `url_to_doc`, `blobs{}`（`markdown`, `html`）。
  - リポジトリ URL は `extra.version_diff.gitea_repo_url` → `repo_url` → `git remote get-url origin` の順で解決する。

#### 2-2. クライアントサイド色付き差分ビューア（`docs/javascripts/version-diff.js` / `docs/stylesheets/version-diff.css`）

外部差分ライブラリに依存せず、以下を実装してください。

- **基本 UI（`docs/version-diff.md` の `#vdiff-app` にマウント）**:
  - 比較元（旧バージョン）・比較先（新バージョン）のセレクトボックスと `⇄ 入れ替え` ボタン。
  - 「タグ付きバージョンのみ表示」フィルタ（`is_working_tree` はタグ付き一覧から除外し、切替時に新旧が同一バージョンにならないよう自動調整する）。
  - 2バージョン間の変更ドキュメント一覧（`追加` / `変更` / `削除` / `変更なし` バッジと `+N / -M` 件数、変更なし表示切替）。BOM・改行コード・末尾改行1個のみの差異や連番 ID ズレのみで `変更 +0 -0` にならないこと。またフロントマター・空行・コメント等の変更のみで本文差分がない場合は案内バナーを表示する。
  - 3つの表示モード切替タブ：**レンダリング差分** / **ソース差分 (Unified)** / **ソース差分 (Side-by-Side)**（ソース差分モードでもツールバー統計が正確な増減行数を表示すること）。
  - 凡例（追加＝緑／削除＝赤）、変更件数サマリー、`↑ 前の差分` / `↓ 次の差分` ジャンプボタン＋現在位置カウンター（`1 / N`、非表示の図タブ内ハンクはスキップし、可視差分およびソースハンク先頭のみ巡回すること）。
  - URL クエリ同期（`?from=<tag|sha>&to=<tag|sha>&page=<path>&mode=<rendered|unified|split>`、`?to=...` 単独指定時にデフォルト値で上書きしないこと。バージョン切替時は未固定のページを先頭の変更ページへ自動追従し、ドキュメント変更のない最新コミット時は直近の差分ありコミットを自動選択すること）。
  - Gitea 連携リンク：`gitea_repo_url` 設定時は `<repo>/compare/<base>...<target>` および `<repo>/src/commit/<sha>/<docs_rel>/<page>`（`docs_rel` 反映・パスセグメント URL エンコード、GitHub URL の場合は `/blob/<sha>/...` に自動切替）を表示。
  - 通常ドキュメントページ上部へ「⇄ このページのバージョン差分を比較」ショートカットボタンを自動挿入（`decodeURIComponent` + NFC 正規化・末尾 `/` 揺れ・`use_directory_urls: false`・非 Material テーマの `window.base_url` / `[role='main']` に対応し、`url_to_doc` で現在のページを特定）。
  - `navigation.instant` 等による再マウント時に前回の `MutationObserver` を確実に `disconnect()` してリーク・多重描画を防ぐこと。
- **日本語対応トークン化と差分エンジン**:
  - `Intl.Segmenter("ja", { granularity: "word" })`（未対応ブラウザ向け正規表現フォールバック付き）で日本語文章を単語単位に分割し、1文字修正で段落全体が赤緑にならないようにする。
  - 前後共通部分を除外した LCS 差分を実装し、巨大な入力に対する計算量ガード（フォールバック）では文字列以外の DOM ノード／オブジェクト比較でも一致判定できるよう `keyFn` を受け取れる設計にすること。
- **レンダリング差分（DOM 構造維持・誤差分ゼロ保証）**:
  - `DOMParser` で新旧 HTML を DOM ツリーとして比較し、HTML タグを壊さずに差分を描画する（HTML コメントノードは視覚差分へ露出させない）。
  - 連番でズレる自動生成属性（`id="__span-..."`、`__codelineno-...`、`__tabbed_...`、`data-tabs`、重複見出しの `id="..._N"`）を正規化（`canonicalHtml`）して比較し、上部にコード・タブ・見出しを追加しただけで下部の未変更ブロックが誤って変更／追加扱いにならないようにする。また HTML／コード／Mermaid／単一画像／タブのゼロ差分高速パスを設けること。
  - 見出し・段落・リスト・定義リスト（`<dl>/<dt>/<dd>`）・タスクリストのチェック状態（`.task-list-control` を欠損させず保持）・絵文字／Material SVG アイコン（`.twemoji` や単独 `<svg>` の全文をキー化して差分検出し、絵文字 `<img>` は画像比較カード化しない）・リンク `href` 変更検出・表・アドモニション（`.admonition-title` のインラインペアリング）・折りたたみ `<details>`（`<summary>` のインラインペアリング、差分を含む場合は自動展開）・タブ切替（`.tabbed-set`）・コードブロック（`div.highlight` / `div.codehilite` 含む行単位差分）に対応する。
  - **表（`<table>`）の崩れ防止**:
    - 追加・削除された表本体に `class` を直接付与せず（Material の `.md-typeset table:not([class])` を維持するため）、ラッパー `<div class="vdiff-block-* vdiff-table-block">` で包むこと。
    - レンダリング後処理で通常表（`.highlighttable` / `.vdiff-source-table` を除く）を `.md-typeset__scrollwrap > .md-typeset__table` でラップし、Material テーマと同等の表形式・横スクロール表示を再現すること。
    - 表や行の類似度判定ではセル単位テキストを空白区切りで連結し、隣接セル文字列の癒着による誤非ペアリングを防ぐこと。
    - 列の追加・削除を含む表の変更でも `<tr>` をインライン差分へフォールバックさせず、`<thead>` または `<th>` を持つ表はヘッダーに基づく列対応（`colPlan`）で列単位の追加・削除・セル差分を描画すること。ヘッダー行のない HTML テーブルは 1 行目データで誤って列追加判定せず位置ベースで列対応し、`colspan` / `rowspan` を含む複雑な表は同一レイアウトなら行単位で直接比較して構造破壊を防ぎ、不整合時は表単位で安全にフォールバックすること。
    - セル（`<td>` / `<th>`）や `<dd>`・`<li>` 等の内部にブロック要素（表・リスト・段落等）を含む場合は、インライン差分ではなく子ノード再帰差分で処理すること。
  - **複合コンポーネントの崩れ防止（水平展開）**:
    - アドモニション・`<details>`・コードブロック・タブ・リスト・引用・グリッドカード等の丸ごと追加／削除もラッパー `<div class="vdiff-block-* vdiff-wrap-block">` で包み、テーマ固有のパディングや枠線を破壊しないこと。
    - 変更のあるタブブロック（`.tabbed-set`）は全タブの変更内容を可視化するカード形式で差分表示し、非表示タブ内の変更見落としやラジオボタン崩れを防ぐこと（全タブの正規化内容が一致する場合は元のタブ UI のまま維持すること）。
  - インライン差分では `<code>`, `<strong>`, `<a>`, `<span>` 等の隣接する同一インラインタグを再結合して見た目の分断を防ぐ。
- **Mermaid 図（フローチャート・シーケンス図）の視覚差分**:
  - Mermaid 11 をオンデマンド読み込み（読み込み失敗時はリトライ可能にリセットし、オフライン時はソース表示へ安全にフォールバック）し、差分ビューア内の変更・追加・削除・未変更のすべての Mermaid 図を SVG 描画する。
  - 非表示の図タブ／閉じた `<details>`／非アクティブ `.tabbed-set` 内の SVG 幅崩れ（`getBBox` 0幅問題）を防ぐため表示中のみ描画し、タブ切替や `<details>` 展開時に遅延描画すること。ライト／ダークモード切替時にも `MutationObserver` で再描画すること。
  - **フローチャート（`flowchart` / `graph`）**:
    - ノード ID・ラベル・接続線（ラベル付き点線／太線／双方向エッジ含む）を解析し、追加ノード／接続線を緑、削除ノード／接続線を赤（破線）、変更ノードを並列時は旧＝赤・新＝緑／統合図では黄（＋旧→新ラベル一覧）で `classDef` / `class` / `linkStyle` 自動色分け。
    - 「ビジュアル並列比較」「統合図（1枚で色分け）」「Mermaid ソース差分」の3タブを提供（色分け非対応の図種別では凡例を誤解のない文言にする）。
  - **シーケンス図（`sequenceDiagram`）**:
    - アクター追加・削除と処理行の増減を解析し、削除処理を赤帯・追加処理を緑帯（`rect rgba(...) ... end`）で強調。
    - 「ビジュアル並列比較」「統合図（1枚で色分け：削除に `[削除]`・追加に `[追加]` 付与）」「Mermaid ソース差分」の3タブを提供。
  - 注釈付き Mermaid の描画に失敗した場合は自動で無加工の元ソース描画へフォールバックすること。
- **画像・図（SVG / PNG 等）の視覚差分**:
  - `data-vdiff-asset` から新旧バージョンの画像 blob URL を解決する（`.twemoji` 等インライン絵文字画像は除外）。
  - 画像変更時は「並列比較（旧＝赤枠 vs 新＝緑枠）」「スライダー比較（`clip-path` レンジスライダー）」「重ね合わせ差分（`mix-blend-mode: difference`）」の3タブを提供。
- **ソース差分（Unified / Side-by-Side）**:
  - Unified 表示では置換ハンク内の `-` 行と `+` 行をブロック単位でまとめて視認性を高め、類似度の低い行ペアには過剰な語句ハイライトを掛けず、「変更周辺のみ（前後3行）」折りたたみ切替を提供する。
- **スタイリング**:
  - ライトモード・ダークモードの両方で視認性の高い赤／緑ハイライトを CSS カスタムプロパティ（非 Material テーマ用フォールバック値付き）で定義する。
  - 非 Material テーマやカスタムクラス付きテーブルでも表形式が崩れないよう、詳細度 0（`:where(...)`）のテーブルフォールバック CSS を備えること。

#### 2-3. `mkdocs.yml` と CI 設定

- `mkdocs.yml` に以下を非破壊で追加：
  - `hooks:` に `hooks/version_history.py`
  - `extra.version_diff:`（`gitea_repo_url` コメント例、`max_commits`、`include_working_tree`、`exclude_pages`）
  - `extra_css:` に `stylesheets/version-diff.css`
  - `extra_javascript:` に `javascripts/version-diff.js`
  - `nav:` に `バージョン比較: version-diff.md`（既存の `nav` が未定義の場合は自動生成を壊さないよう配慮する）
- Gitea Actions を利用する場合は、`actions/checkout` に **`fetch-depth: 0`**（全履歴とタグ取得に必須）を設定したワークフロー例（`.gitea/workflows/build-docs.yml`）を追加または既存ワークフローへ反映する。

---

### 3. 完了条件・検証手順

実装後、必ず以下を実行・確認して結果を報告してください。

1. **厳格ビルド確認**: 対象プロジェクトの Python 環境で `mkdocs build --strict` を実行し、警告・エラーが 0 件であること。
2. **生成物確認**:
   - `site/assets/version-history.json` が生成され、既存 Git 履歴のバージョン・ページ・blob が正しく格納されていること。
   - 履歴に画像ファイルが含まれる場合、`site/assets/version-blobs/` に過去版アセットが出力されていること。
   - `site/version-diff/index.html` から CSS / JS が正しく読み込まれること。
3. **構文・動作検証**:
   - `node --check docs/javascripts/version-diff.js`（Node.js がある場合）で構文エラーがないこと。
   - `mkdocs serve` で起動エラー・監視ループが発生しないことを確認し、検証後は一時起動したサーバーを停止すること。
4. **最終報告**: 追加・変更したファイル一覧、`mkdocs.yml` の変更箇所、ローカルでの確認 URL（例: `http://127.0.0.1:8000/version-diff/`）、および Gitea 連携時に設定が必要な項目（`gitea_repo_url` と CI の `fetch-depth: 0`）を簡潔にまとめること。
