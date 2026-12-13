#!/bin/zsh
# Finder starts a new, disposable development profile on every launch.
set -eu
desktop="${0:A:h:h}/apps/desktop"
electron="$desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
if [[ ! -f "$desktop/dist/main.js" || ! -f "$desktop/dist/renderer/index.html" ]]; then
  print -u2 'アプリを起動するには、プロジェクト直下で pnpm install --frozen-lockfile と pnpm build を実行してください。'
  exit 1
fi
if [[ ! -x "$electron" ]]; then
  # Electron fetches its platform binary on first use. The development build
  # alone may only have installed the package and its local CLI.
  electron="$desktop/node_modules/.bin/electron"
  if [[ ! -x "$electron" ]] || ! command -v node >/dev/null; then
    print -u2 '初回は Node.js 22 で README のインストールと起動手順を実行してください。'
    exit 1
  fi
fi
profile=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/turnstone-demo.XXXXXXXX")
print "今回だけのデモ用フォルダ  $profile"
exec "$electron" "--user-data-dir=$profile" "$desktop"
