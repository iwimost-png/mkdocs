# よくある質問 (FAQ)

## ポート 8000 がすでに使われている場合は？

`-a`（`--dev-addr`）オプションで別のポート番号を指定できます。

```bash
mkdocs serve -a 127.0.0.1:8001
```

## PowerShell で仮想環境の有効化がブロックされる場合は？

Windows PowerShell の実行ポリシーにより `Activate.ps1` が実行できない場合は、以下のいずれかで対応できます。

1. 仮想環境を有効化せず、実行ファイルを直接指定する（もっとも手軽）

    ```powershell
    .\.venv\Scripts\mkdocs.exe serve
    ```

2. 現在のユーザーに対して実行ポリシーを許可する

    ```powershell
    Set-ExecutionPolicy -ExecutionPolicy RemoteSigned -Scope CurrentUser
    ```

## GitHub Pages に公開するには？

もっとも簡単な方法は `mkdocs gh-deploy` コマンドです。

```bash
mkdocs gh-deploy --force
```

リポジトリの `gh-pages` ブランチにビルド結果が自動でプッシュされます。
GitHub Actions で自動デプロイしたい場合は、`.github/workflows/` にビルド・デプロイ用ワークフローを追加してください。

## リンク切れを事前にチェックできますか？

`--strict` オプションを付けてビルドすることで、存在しない内部リンクや設定警告をエラーとして検知できます。

```bash
mkdocs build --strict
```
