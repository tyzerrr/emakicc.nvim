#!/bin/sh
# 計測スクリプトを新しい Ghostty ウィンドウで実行し、終わるまで待つ。
# 使い方: bench/run-in-ghostty.sh <完了を示すファイル> <コマンド...>
done_file="$1"; shift
rm -f "$done_file"
wrapper="$(mktemp -t emakicc-run).sh"
{
  echo '#!/bin/sh'
  echo "cd '$(pwd)'"
  printf '%s ' "$@"; echo
  echo "touch '$done_file'"
} > "$wrapper"
chmod +x "$wrapper"
open -na Ghostty --args --window-width="${EMAKICC_COLS:-220}" --window-height="${EMAKICC_ROWS:-60}" --confirm-close-surface=false --quit-after-last-window-closed=true -e "$wrapper"
i=0
while [ ! -f "$done_file" ] && [ $i -lt "${EMAKICC_TIMEOUT:-120}" ]; do sleep 1; i=$((i+1)); done
[ -f "$done_file" ] && echo "done in ${i}s" || echo "TIMEOUT after ${i}s"
