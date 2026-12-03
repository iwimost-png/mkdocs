# バージョン差異・差分表示 不具合修正（表レンダリング崩れ・誤「追加」判定ほか）＆他リポジトリ水平展開 引き継ぎレポート

## 1. 背景・発生していた事象

バージョン比較機能に対して以下の2系統の不具合が発生していたため、根本原因の調査・修正および他要素への水平展開を一括実施しました。

1. **レンダリング崩れ（表および複合 Markdown / Material 要素）**:
   - 通常ページでは表形式で描画されるにもかかわらず、差分表示上では一部の表が表形式にならず崩れる（罫線・余白・見出しスタイルが消える、列が分裂する、1セルごとの小さな表に分解される等）。
   - 定義リスト・タブ切替・アドモニション・折りたたみ・タスクリスト・YAML フロントマター等にも同種の構造破壊・スタイル競合が存在していた。
2. **バージョン差異がないのに「追加」／「変更」と誤判定される不具合・その他エッジケース**:
   - 未変更のクリーンな作業ツリーにもかかわらず仮想バージョン `WORKING_TREE`（`[作業中]`）が生成されたり、既にコミット済みのファイルや未変更ブロック・列が「追加」「変更」扱いになるケースが複数条件下で発生していた。
   - URL クエリ処理、日本語 URL／画像パス、大規模ドキュメント差分、絵文字 SVG 差分、テーマ監視リーク、図タブ内の非表示ハンクへの誤ジャンプ等の不具合も合わせて修正した。

---

## 2. 根本原因と修正内容の対応表

### 2-1. 表・複合要素のレンダリング崩れ修正（#1〜#11）

| # | 対象 | 発生条件（いつ崩れるか） | 根本原因 | 修正内容 |
|---|---|---|---|---|
| 1 | **丸ごと追加・削除された表** | 新規ページ内の表、新規追加された表、削除された表 | `markWholeNode()` が `<table>` 要素本体へ直接 `class="vdiff-block-ins"` / `vdiff-block-del` を付与していた。Material for MkDocs のテーブル装飾は `.md-typeset table:not([class])` に限定されているため、**`class` 属性が付いた瞬間に枠線・セル余白・見出し太字・行区切りがすべて消滅**していた。 | `<table>` 本体には一切 `class` を付けず、ラッパー `<div class="vdiff-block-* vdiff-table-block">` で包む方式へ変更。 |
| 2 | **列数が変化した表（列の追加・削除）** | 既存テーブルに列を追加／削除した場合 | `diffPairedElements()` の `TR` 処理が `oldCells.length === newCells.length` の場合のみセル比較を行い、列数が異なる場合は **`diffInlineElements(oldTr, newTr)` へフォールバック**していた。その結果、単語ごとに `<td>`/`<th>` が複製され、`<tr>` 直下に `<ins><td>...</td></ins>` が挿入されて HTML 表構造が完全に破壊されていた。 | テーブル専用差分エンジン（`diffTableElement` / `buildColumnPlan` / `diffTableSection` / `diffTableRowFallback`）を新設。ヘッダーから列対応表 `colPlan` を構築し、列追加・削除を `td/th.vdiff-table-cell-ins` / `del` / `empty` で整列描画。`TR` が `diffInlineElements()` へ落ちる経路を完全に排除。`colspan`/`rowspan` を含む複雑な表は構造不整合時に表単位で安全にフォールバック。 |
| 3 | **差分ビューア内の通常表全般** | Material テーマで差分表示を開いた場合、またはカスタムクラス付き表・非 Material テーマ | Material 本体のランタイム JS は初期表示時に `table:not([class])` を `.md-typeset__scrollwrap > .md-typeset__table` でラップするが、差分ビューアは非同期 `fetch` 後に DOM を挿入するためラップされず、`display: inline-block` のままだった。また非 Material テーマやクラス付き表向けのフォールバック CSS が無かった。 | `enhanceRenderedDiffDom()` でコンテンツ表（`.highlighttable` / `.vdiff-source-table` を除外）を `.md-typeset__scrollwrap.vdiff-table-scroll > .md-typeset__table` で自動ラップ。CSS に詳細度 0（`:where(...)`）のフォールバックテーブルスタイルを追加。 |
| 4 | **`<dd>` / `<td>` / `<th>` / `<figure>` 内の表・ブロック要素** | 定義リスト `<dd>` 内の表、HTML 表のセル内 `<p>`・`<ul>`・表など | `diffPairedElements()` が `hasBlockChildren()` を **`LI` にしか適用していなかった**。そのため `<dd>` や `<td>` にブロック要素が含まれると `diffInlineElements()` に流れ、1単語ごとに `<table>` や `<p>` が分裂していた。 | `CONTAINER_TAGS` / `BLOCK_CHILD_TAGS` を拡張（`FIGURE`, `FIGCAPTION`, `HR`, `MAIN`, `ASIDE` 等を追加）し、全タグ共通で `CONTAINER_TAGS.has(tag) \|\| hasBlockChildren(oldEl) \|\| hasBlockChildren(newEl)` の場合は `diffChildNodes()` へ分岐。セル専用 `diffTableCell()` も同様にブロック子要素を再帰差分。 |
| 5 | **無関係な表同士の誤ペアリング & 行ペアリング失敗** | 旧表を削除して全く別の新表へ差し替えた場合／長文列を追加した場合 | `canPairElements()` が `TABLE` 同士を無条件に `true` としていたため別物の表が無理やり合成されていた。また長文列の追加時に行全体のトークン類似度が 0.25 未満になり行がペアリングされなかった。 | `canPairTables()` でヘッダー一致または本文類似度を確認し、無関係な表は「旧表削除＋新表追加」として分離表示。行類似度は `colPlan` の共通列のみで計算（`sharedRowSimilarity`）。 |
| 6 | **表の行ハイライト表示崩れ & セクション単位追加削除** | 行の追加・削除、`<thead>`/`<tbody>`/`<tfoot>` の追加・削除 | `tr.vdiff-row-ins td` が全列のセルに左太線を描画し、`tr.vdiff-row-del` には左線が無かった。また `markWholeNode()` が `<tbody>` 等に `vdiff-block-*` を直接付与していた。 | 左太線は `:first-child` セルのみに統一（追加＝緑・削除＝赤）。`THEAD`/`TBODY`/`TFOOT` の全体追加・削除は内部の `<tr>` へ `vdiff-row-*` を付与。 |
| 7 | **タブ切替（`.tabbed-set`）の崩れ・差分見落とし** | `pymdownx.tabbed` 内の表・コード等の変更、タブ追加／削除 | `diffChildNodes()` が `<input type="radio">` や `<label>` に `vdiff-block-*` を付与して `:nth-child` 連動を破壊していた。また非アクティブタブ内の差分が非表示になり、アクティブタブ下線も消えていた。 | 変更のある `.tabbed-set` を専用 `diffTabbedSetElement()` で全タブ可視のカード形式（`.vdiff-tabbed-diff`）として差分表示（`alternate_style: true` / `false` 両対応）。未変更タブは `enhanceRenderedDiffDom()` でラジオ `id`/`name`/`for` を一意に再採番し、CSS で選択中タブ下線を補完。 |
| 8 | **複合 Material コンポーネントの枠・余白崩れ** | アドモニション・`<details>`・コードブロック・リスト・引用・グリッドカード等の全体追加／削除 | `markWholeNode()` が要素本体へ直接 `.vdiff-block-*`（`padding` / `border-left` の `!important`）を付与し、Material 固有のタイトルバーや左線を破壊していた。また閉じた `???` `<details>` 内の差分が見えなかった。 | `shouldWrapWholeElement()` に該当する複合要素を `<div class="vdiff-block-* vdiff-wrap-block">` で包む方式へ統一。差分を含む `<details>` は `enhanceRenderedDiffDom()` で自動展開（`open`）。 |
| 9 | **タスクリストのチェックボックス消失・重なり** | タスクリスト項目の追加・削除、または `[ ]`→`[x]` と文章の一部同時変更 | `li.task-list-item.vdiff-block-*` でチェックアイコンが左枠線と重なっていた。またインライン差分時に空要素 `<span class="task-list-indicator"></span>` が `extractInlineAtoms()` で欠落してアイコンが消失していた。 | `<label class="task-list-control">` をチェック状態キー付きの不可分トークン（`<TASKBOX:...>`）として保持。CSS で `li.task-list-item.vdiff-block-*` の左余白とアイコン位置を補正し、インライン変更時の二重表示を抑制。 |
| 10 | **コードブロック変更時の未ペアリング & 混在テキスト差分** | 言語指定や `linenums` の有無変更（`<pre>` ↔ `<div class="highlight">`）、テキスト＋子リスト混在 `<li>` | `canPairElements()` が `tagName` 一致を先に判定し `<pre>` と `<div class="highlight">` をペアリングできなかった（また `<div class="highlight">` と通常 `<div>` の境界も曖昧だった）。`diffChildNodes()` がテキストノード同士をペアリングできず文全体が削除／追加になっていた。 | `isCodeBlockEl()` 判定（Mermaid 除外・両辺コードブロック必須）を `tagName` 比較より前に移動。`diffChildNodes()` でテキストノード同士のペアリングと語句単位差分（`diffTextNodes`）に対応。隣接インライン結合（`MERGEABLE`）へ `SPAN`, `MARK`, `KBD` 等を追加。 |
| 11 | **YAML フロントマター露出 & 拡張読み込み耐性** | フロントマター（`--- ... ---`）や UTF-8 BOM を含むページ、独自拡張を使う他リポジトリ | `hooks/version_history.py` が `mkdocs.utils.meta.get_data()` を通さず生 Markdown を変換していたため、フロントマターが `<hr><p>title: ...</p><hr>` として差分表示に露出していた。また `mdx_configs` の `copy.deepcopy` や1拡張の失敗で全拡張が 4 拡張フォールバックへ落ちていた。 | `_strip_frontmatter()` で BOM 除去＋フロントマター分離（タイトル抽出にも `meta["title"]` をフォールバック活用）。`_build_markdown_renderer()` で `tables`/`fenced_code` を保証し、設定コピー防御と拡張単位の個別フォールバックを実装。 |

---

### 2-2. 「バージョン差異がないのに追加・変更になる」不具合およびその他監査修正（#12〜#24）

| # | 対象 | 発生条件（いつ誤検出・不具合が起きるか） | 根本原因 | 修正内容 |
|---|---|---|---|---|
| 12 | **クリーン環境での誤 `WORKING_TREE` 生成＆既コミットファイルの誤「追加」** | ① タイムゾーン混在（`+09:00` vs `Z`） ② リベース／チェリーピック PR（author 日時が親より古い） ③ 別ブランチに新しいタグがある ④ マージコミットが `git log -- docs` で簡略化 ⑤ 開発者間の PC 時刻ズレ | `_get_commits()` が ISO-8601 author 日時文字列（`%aI`）で文字列ソートしていたため順序が逆転し、さらに `on_post_build()` が作業ツリーを `HEAD` ではなく `versions[0]` と比較していた。結果、`versions[0] != HEAD` のとき常に `WORKING_TREE` が生成され、差分がない既コミットファイルまで「追加」扱いになっていた。 | `_get_commits()` は `git log` の親子順序を保持したまま別ブランチ等の追加タグを UTC コミッター UNIX 時刻（`%ct`）でマージ（`HEAD` 欠落時も自動補完）。`on_post_build()` は常に実 `HEAD`（`_get_head_sha` + `_list_commit_docs_entries`）と比較し、差分ゼロなら `WORKING_TREE` や未使用アセットを一切出力しないよう修正。 |
| 13 | **Windows `core.autocrlf=true` の `.svg` や >1 MiB 画像による誤 `WORKING_TREE`** | ① Windows で `.svg` が CRLF チェックアウトされた場合 ② `docs/` に 1 MiB 超または 0 バイトの画像がある場合 | ① `.svg` の `\r\n` と Git blob の `\n` で SHA が不一致になり常に `img_changed = True` となっていた。 ② `_collect_working_tree()` は `<= 1 MiB` で画像を絞る一方、`_list_commit_docs_entries()` はサイズ無制限だったためキー集合が必ず不一致になっていた。 | `.svg` 比較時に `_norm_svg_bytes()` で改行正規化して一致時は `HEAD` 側アセットを再利用。`_list_commit_docs_entries()` を `git ls-tree -r -l` に変更し、両側とも `0 < size <= MAX_ASSET_BYTES` に完全統一。 |
| 14 | **`.gitignore` 対象ファイル・パス大文字小文字・NFC/NFD・シンボリックリンクによる誤「追加」** | ① `docs/` 配下に `.gitignore` 対象の下書き `.md`/画像がある ② Windows/macOS で `Docs` vs `docs` やサブフォルダの大文字小文字が Git とズレる ③ macOS の NFD 日本語ファイル名 ④ シンボリックリンクや OneDrive 経由のパス | `docs_dir.rglob("*")` が `.gitignore` を無視して収集していた。`_find_repo_root()` が `.resolve()` しておらず `relative_to()` が `ValueError` で `"docs"` にフォールバックし、カスタム `docs_dir` や `.gitignore` 判定が破綻していた。大文字小文字や NFD/NFC の不一致で `HEAD` とファイルキーが合わず「追加＋削除」扱いになっていた。 | `_find_repo_root()` に `.resolve()` を追加。`_filter_gitignored()`（`git check-ignore --stdin -z`）で追跡対象外の無視ファイルを除外。`_norm_rel_path()` で NFC 正規化、`_resolve_git_docs_rel()` と `_collect_working_tree()` 内の `os.path.samefile` 照合で大文字小文字ズレを Git `HEAD` 側へ正規化。 |
| 15 | **連番自動 ID のズレによる未変更ブロックの誤「追加／変更」** | ページ上部にコードブロック・タブ・見出しを追加した場合（下部の未変更セクション） | `pymdownx.highlight`（`id="__span-N-M"`, `__codelineno-N-M`）、`pymdownx.tabbed`（`__tabbed_N_M`, `data-tabs`）、`toc`（重複見出し `id="_N"`, `id="foo_N"`）の連番 ID がシフトし、`nodeSignature()` / HTML 比較が不一致になって未変更ブロックが差分・追加として描画されていた。 | `canonicalHtml()` でこれらの可変連番属性を正規化し、`nodeSignature`・表・タブ・`diffRenderedHtml`・`computeChangedFiles` の比較へ適用。加えて HTML／コード／Mermaid／単一画像／タブのゼロ差分高速パスを追加。 |
| 16 | **ヘッダーなし HTML 表での誤「列追加」判定** | `<thead>` も `<th>` も持たない HTML `<table>` の 1 行目データだけ変更した場合 | `diffTableElement()` が 1 行目の `<td>` を列ヘッダー名と誤認して `buildColumnPlan()` を実行し、未変更の列まで削除＋追加列（`vdiff-table-cell-ins`）として誤描画していた。 | `tableHasHeaderRow()` を導入し、`<thead>` または先頭行 `<th>` がある場合のみヘッダー名ベースの `buildColumnPlan()` を使用。ヘッダーなし HTML 表は位置ベースで列対応するよう修正。 |
| 17 | **大規模ドキュメントでの `fallbackDiff` 誤「追加／削除」** | 変更区間が大きく LCS 行列が `450,000` セルを超えた場合 | `fallbackDiff()` が要素を文字列前提でマップしていたため、DOM ノードやインライン atom オブジェクトが一致判定できず、未変更ブロックが大量に削除／追加扱いになっていた。 | `diffSequence()` / `computeMiddleDiff()` / `fallbackDiff()` に `keyFn` 引数を追加し、`diffChildNodes()` から `nodeSignature` を渡すよう修正（atom オブジェクトも `v.key` を自動参照）。 |
| 18 | **BOM・改行コード・末尾改行のみ差異の誤「変更 +0 -0」 & ソース差分統計ズレ** | ファイル末尾改行1個や BOM の有無だけが変わったコミット／ソース差分タブ表示時 | `computeChangedFiles()` が blob SHA 不一致のみで即 `modified` にし、`変更 +0 -0` を表示していた。また Unified / Side-by-Side モードでツールバー統計にレンダリング統計が残っていた。 | `normalizeMarkdownForCompare()` と `splitLines()` で BOM・CRLF・CR・末尾改行を正規化し、実質差分（行差分または正規化 HTML 差分）が無いファイルは `unchanged` とする。ソース差分タブでは `computeLineStats()` の行数を正しく表示。 |
| 19 | **絵文字・Material SVG アイコン変更の未検出** | `:material-check:` → `:material-close:` 等のアイコン差し替え | `extractInlineAtoms()` が `<svg>` のキーに `node.innerHTML.slice(0, 40)` を使っており、先頭 40 文字（`<path d="M...` の前段）が一致する別アイコンが同一と誤認されていた。 | `node.innerHTML` 全文をキーとするよう修正。 |
| 20 | **「タグ付きのみ」に `WORKING_TREE` が混入 & URL クエリ `?to=` 上書き** | ① 作業ツリーありの状態で「タグ付きバージョンのみ」を有効化 ② `?to=v1.1.0` のみ指定して開いた場合 | ① `WORKING_TREE` の `tags` に `["作業中"]` が入っているためタグ付きと判定されていた。 ② `?to=` のみ指定時に `taggedVersions[0]` が `state.targetSha` を上書きしていた。 | `getFilteredVersions()` で `!v.is_working_tree` を条件に追加。`mountDiffApp()` で `paramTo` 指定時は上書きせず直前バージョンを自動選択。最新コミットにドキュメント差分が無い場合は直近の差分ありコミットを自動選択し、バージョン切替時に未固定ページを先頭変更ページへ追従。 |
| 21 | **日本語ファイル名・日本語画像・`use_directory_urls: false`・非 `docs` ディレクトリ** | ① 日本語パスの通常ページ上の「差分を比較」ボタン ② Markdown 内の URL エンコードされた日本語画像パス ③ `docs_dir` が `docs` 以外 ④ `use_directory_urls: false` | ① `window.location.pathname` がパーセントエンコードのまま `url_to_doc` と照合されていた。 ② `_rewrite_html_images()` が `unquote()` しておらず `data-vdiff-asset` が付かなかった。 ③ Gitea/GitHub リンクが `"docs/"` 固定だった。 ④ `version-diff/` がハードコードだった。 | `injectPageCompareButton()` で `decodeURIComponent` + NFC 正規化・末尾 `/` 揺れ・`use_directory_urls: false`（`version-diff.html`）に対応。`_rewrite_html_images()` に `unquote` + NFC フォールバックを追加。JSON へ `docs_rel` と `use_directory_urls` を追加し、`buildRepoLinks()` も `docs_rel` とパスセグメント URL エンコードを使用。 |
| 22 | **図差分カード内の非表示ソース差分行への誤ジャンプ** | Mermaid 図差分を含むページで `↓ 次の差分` / `↑ 前の差分` を押した場合 | `renderUnifiedDiff()` が非表示タブ（`data-dpane="source"`）内の `<tr>` にも `data-vdiff-hunk="1"` を付与しており、ジャンプ対象に混入してボタンが反応しないように見えていた。 | `render()` のハンク収集時に `.vdiff-diagram-pane` 内のネストハンクを除外し、可視のカード／ハンクのみを巡回するよう修正。 |
| 23 | **`navigation.instant` 環境での `MutationObserver` リーク** | Material の `navigation.instant` を有効化し、バージョン比較ページを複数回往復した場合 | `mountDiffApp()` が毎回 `document.body` に新しい `MutationObserver` を登録し、前回の Observer を解除していなかった。 | モジュール変数 `activeThemeObserver` を保持し、再マウント時および `container.isConnected === false` 時に確実に `disconnect()` するよう修正。 |
| 24 | **コードブロックと通常 `<div>` の誤ペアリング防止** | `<div class="highlight">` と通常 `<div>` が隣接して入れ替わった場合 | `canPairElements()` が片方だけ `isCodeBlockEl()` のときに `tagName === "DIV"` 判定へ抜けていた。 | `if (isCodeBlockEl(oldNode) \|\| isCodeBlockEl(newNode)) return isCodeBlockEl(oldNode) && isCodeBlockEl(newNode);` で明示分離。 |

---

## 3. 変更したファイル一覧（本リポジトリ）

| ファイル | 変更種別 | 主な変更内容 |
|---|---|---|
| `hooks/version_history.py` | 修正 | BOM／フロントマター除去、拡張初期化耐障害化、`_find_repo_root` `.resolve()`、`_get_commits` の `git log` 順序保持＋UTC `%ct` マージ＋`HEAD` 補完、実 `HEAD` 比較による `WORKING_TREE` 誤検出防止、`.svg` CRLF 正規化、`git ls-tree -r -l` による画像サイズ条件統一、`.gitignore` 除外、NFC＆`samefile` 大文字小文字正規化、日本語画像 `unquote`、`docs_rel`/`use_directory_urls` 出力 |
| `docs/javascripts/version-diff.js` | 修正 | テーブル専用差分（ヘッダー有無判定含む）・タブ専用差分・ラッパー方式 `markWholeNode`・全タグ `hasBlockChildren`・`.task-list-control` 保護・`<pre>`↔`div.highlight` ペアリング・`diffTextNodes`・`enhanceRenderedDiffDom`・`canonicalHtml`（`__span`/`__codelineno`/`__tabbed`/`data-tabs`/重複見出し ID）・ゼロ差分高速パス・`fallbackDiff` `keyFn`・SVG 全文キー・`computeChangedFiles` 正規化・ソース統計修正・`tagsOnly`/URL クエリ/自動選択改善・図タブ内非表示ハンク除外・日本語 URL/`use_directory_urls: false`・`MutationObserver` 解除 |
| `docs/stylesheets/version-diff.css` | 修正 | `:where(...)` テーブルフォールバック CSS、`.vdiff-table-scroll` / `.vdiff-table-block` / `.vdiff-wrap-block`、行 `:first-child` 枠線統一、列セル差分（`.vdiff-table-cell-ins` / `del` / `empty`）、タスクリスト補正、`.vdiff-tabbed-diff` およびタブ下線スタイル |
| `PROMPT_ADD_VERSION_DIFF.md` | 更新 | 新規リポジトリ導入時の要件へ今回のレンダリング崩れ対策および誤「追加」判定・エッジケース対策をすべて反映 |
| `HANDOVER_DIFF_RENDERING_FIX.md` | 更新 | 本引き継ぎレポート（表レンダリング修正＋誤「追加」・監査修正の統合版） |

> **互換性メモ**: `site/assets/version-history.json` に `docs_rel` と `use_directory_urls` フィールドを任意追加していますが、**100% 後方互換**です（未出力の旧 JSON でも JS 側が既定値へフォールバックします）。既存リポジトリの `mkdocs.yml` や既存ドキュメント `.md` ファイルの変更は不要です。

---

## 4. 他リポジトリへの水平展開手順

### パターン A：本テンプレートからそのまま導入済みのリポジトリ（推奨・最短）

対象リポジトリで `hooks/version_history.py`、`docs/javascripts/version-diff.js`、`docs/stylesheets/version-diff.css` を独自カスタマイズしていない場合は、以下の **3ファイルを上書き差し替え** するだけで完了します。

1. 以下の 3 ファイルを本リポジトリの最新版で上書きコピーする（`docs_dir` が `docs` 以外の場合はパスを読み替える）：
   - `hooks/version_history.py`
   - `docs/javascripts/version-diff.js`
   - `docs/stylesheets/version-diff.css`
2. 構文チェックおよびビルド確認を実行する：
   ```bash
   node --check docs/javascripts/version-diff.js
   mkdocs build --strict --clean
   ```
3. `mkdocs serve` でバージョン比較画面を開き、セクション 5 の確認項目をチェックする。

---

### パターン B：独自カスタマイズが入っているリポジトリへの差分マージ

対象リポジトリ側で UI 文言や配色・機能等を独自変更している場合は、以下の単位でピンポイント移植してください。

1. **`hooks/version_history.py`**
   - ヘルパー追加：`_norm_rel_path` / `_norm_text_lf` / `_norm_svg_bytes` / `_get_head_sha` / `_filter_gitignored` / `_resolve_git_docs_rel` / `_strip_frontmatter`
   - `_find_repo_root` の `.resolve()`、`_get_commits` の `git log` 順序保持＋`%ct` マージ＋`HEAD` 補完、`_list_commit_docs_entries` の `git ls-tree -r -l` サイズ制限一致
   - `_extract_title` / `_render_md` のフロントマター除去、`_build_markdown_renderer` の `tables`/`fenced_code` 保証と個別拡張フォールバック、`_rewrite_html_images` の `unquote` + NFC
   - `_collect_working_tree` の `.gitignore` 除外・`samefile` 大文字小文字正規化・`0 < size <= MAX_ASSET_BYTES`、および `on_post_build` の実 `HEAD` 比較＋`.svg` CRLF 正規化＋`docs_rel`/`use_directory_urls` 出力
2. **`docs/javascripts/version-diff.js`**
   - `diffSequence` / `computeMiddleDiff` / `fallbackDiff` への `keyFn` 追加、`splitLines` の BOM/CR 正規化
   - `Rendered HTML Visual Diff Engine` セクション全体（`canonicalHtml` 〜 `diffRenderedHtml`）および `buildMermaidDiffElement` ゼロ差分ガードを差し替え
   - `UI Rendering & State Management` の `normalizeMarkdownForCompare`・`computeChangedFiles`・`buildRepoLinks`・`getFilteredVersions`・URL クエリ初期選択・ソース統計・可視ハンク抽出・`activeThemeObserver` 解除・`injectPageCompareButton` を反映
3. **`docs/stylesheets/version-diff.css`**
   - 既存の `tr.vdiff-row-ins` / `tr.vdiff-row-del` ブロックを置換し、`:where(...)` フォールバック・`.vdiff-table-scroll` / `.vdiff-table-block` / `.vdiff-wrap-block`・タスクリスト補正・列セル差分・`.vdiff-tabbed-diff` / タブ下線ブロックを追加

---

### パターン C：他リポジトリで AI エージェントに水平展開を依頼するプロンプト例

他リポジトリを開いた状態で、以下のプロンプトをそのまま渡せば安全に水平展開できます。

```markdown
参照元リポジトリのバージョン比較機能の不具合修正（`HANDOVER_DIFF_RENDERING_FIX.md`）を、このリポジトリへ水平展開してください。

### 対象ファイル（このリポジトリの構成に合わせてパス確認すること）
- `hooks/version_history.py`
- `docs/javascripts/version-diff.js`
- `docs/stylesheets/version-diff.css`

### 実施ルール
1. まずこのリポジトリの `mkdocs.yml` と上記 3 ファイルを確認し、このリポジトリ固有のカスタマイズ（配色・文言・パス設定・独自機能など）がある場合は破壊せず維持すること。
2. 以下の修正を漏れなく反映すること：
   - `hooks/version_history.py`:
     - BOM・YAML フロントマター除去（`_strip_frontmatter`）、`_extract_title` の frontmatter `title` 対応、`tables`/`fenced_code` 保証および個別拡張フォールバック。
     - 誤 `WORKING_TREE` / 誤「追加」防止：`_find_repo_root` の `.resolve()`、`_get_commits` の `git log` 順序保持＋UTC `%ct` マージ＋`HEAD` 補完、作業ツリーを常に実 `HEAD` と比較、`.svg` CRLF 正規化、`git ls-tree -r -l` による画像サイズ上限（`0 < size <= 1 MiB`）一致、`.gitignore` 除外（`git check-ignore --stdin -z`）、NFC 正規化・`docs_rel` / `os.path.samefile` 大文字小文字正規化、URL エンコード日本語画像の `unquote`、`docs_rel`・`use_directory_urls` 出力。
   - `docs/javascripts/version-diff.js`:
     - 表・複合要素の崩れ防止：`markWholeNode` のラッパー方式（`<table>` へ直接 `class` を付けず `.vdiff-table-block` で包む／複合 Material ブロックを `.vdiff-wrap-block` で包む）、テーブル専用差分エンジン（`diffTableElement` / `tableHasHeaderRow` / `buildColumnPlan` / `diffTableCell`）、全要素への `hasBlockChildren` 適用、`diffTabbedSetElement`、`.task-list-control` 保護、`<pre>`↔`div.highlight` ペアリング、`diffTextNodes`、`enhanceRenderedDiffDom`。
     - 誤差分・誤「追加」・UI 不具合防止：`canonicalHtml`（`__span` / `__codelineno` / `__tabbed` / `data-tabs` / 重複見出し ID 正規化）、ゼロ差分高速パス（HTML/コード/Mermaid/画像/タブ）、ヘッダーなし HTML 表の位置合わせ、`fallbackDiff` の `keyFn`、SVG 全文キー、`computeChangedFiles` / `splitLines` の BOM・改行正規化、ソース差分統計、`tagsOnly` から `WORKING_TREE` 除外、`?to=` 単独指定保持、非表示図タブ内ハンクのジャンプ除外、日本語 URL/`use_directory_urls: false` 対応、`MutationObserver` 解除。
   - `docs/stylesheets/version-diff.css`:
     - 詳細度 0（`:where(...)`）テーブルフォールバック、`.vdiff-table-scroll` / `.vdiff-table-block` / `.vdiff-wrap-block`、行左枠線 `:first-child` 統一、列セル差分（`.vdiff-table-cell-ins/del/empty`）、タスクリスト位置補正、`.vdiff-tabbed-diff` およびアクティブタブ下線。
3. 既存ドキュメント（`.md`）や `mkdocs.yml` は原則変更しないこと。
4. 修正後に `node --check`（JS）および `mkdocs build --strict --clean` を実行し、警告・エラー 0 件であること、クリーンな作業ツリーで `WORKING_TREE` が誤生成されないこと、および表・複合要素の差分表示が正常であることを確認して報告すること。
```

---

## 5. 検証チェックリスト（水平展開後の確認項目）

他リポジトリへ適用後、以下を確認してください。

1. **ビルド・構文確認**
   - [ ] `node --check <docs_dir>/javascripts/version-diff.js` がエラー 0 件で通過する
   - [ ] `mkdocs build --strict --clean` が警告・エラー 0 件で完了する
   - [ ] `site/assets/version-history.json` が正常生成され、`docs_rel` / `use_directory_urls` が正しく入っている
2. **誤「追加」・誤 `WORKING_TREE`・誤差分ゼロの確認**
   - [ ] **クリーンな作業ツリー**: `git status` がクリーンな状態（Windows の CRLF `.svg`・`.gitignore` 対象ファイル・1 MiB 超画像がある場合を含む）で `[作業中]`（`WORKING_TREE`）が誤生成されない
   - [ ] **同一バージョン比較**: 同じバージョン同士（または内容同一のバージョン同士）を比較して「変更 0 件」「+0箇所 / -0箇所」になる
   - [ ] **連番 ID シフト**: ページ上部にコードブロック（`linenums` 含む）・タブ・見出しを追加した際、下部の未変更ブロックが差分・追加扱いにならない
   - [ ] **ヘッダーなし HTML 表**: `<thead>` / `<th>` のない HTML 表の 1 行目変更で偽の列追加が起きない
   - [ ] **フィルタ・URL・ナビゲーション**: 「タグ付きのみ」に `WORKING_TREE` が入らない、`?to=` 単独指定が上書きされない、日本語 URL ページでも「差分を比較」ボタンが表示される、`↓ 次の差分` が非表示タブで止まらない
3. **表（テーブル）のレンダリング確認**
   - [ ] **新規追加ページ／新規追加テーブル／削除テーブル**: 枠線・ヘッダー太字・セル余白・行区切りが通常ページと同じ表形式で表示され、外側が緑／赤枠で囲まれる
   - [ ] **列を追加・削除したテーブル**: 列ずれや単語単位のセル分裂が起きず、追加列が緑・削除列が赤で整列表示される
   - [ ] **行を追加・削除したテーブル**: 左アクセント線が行先頭列のみに表示され、既存セルの文字差分も維持される
   - [ ] **定義リスト（`<dd>`）・引用・折りたたみ・タブ・セル内の表／リスト**: 表が 1 セルごとに分解されず表形式を維持する
   - [ ] **ソース差分（Unified / Side-by-Side）およびコードブロック（`linenums` 付き）**: `.vdiff-source-table` と `.highlighttable` が通常テーブル用ラップや CSS の影響を受けていない
4. **その他複合要素（水平展開分）の確認**
   - [ ] **YAML フロントマター付きページ**: `title:` や `tags:` が `<hr>` / `<p>` として差分表示に出ていない
   - [ ] **タブ切替（`.tabbed-set`）**: 変更のあるタブは全タブの差分がカード表示され、未変更のタブはクリック切替と選択中下線が機能する
   - [ ] **折りたたみ（`???` `<details>`）**: 内部に差分がある場合は自動で開いた状態で表示され、`↑ 前の差分` / `↓ 次の差分` でジャンプできる
   - [ ] **タスクリスト・SVG アイコン**: 追加／削除行でチェックアイコンが左枠線と重ならず、チェック状態変更時もアイコンが消えず、SVG アイコン差し替えが差分検出される
   - [ ] **ライト／ダークモード両対応**: 両テーマでコントラストと罫線が見やすい
