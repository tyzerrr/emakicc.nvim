#!/bin/sh
# ピンチを受け取る補助プログラム(macos/pinch.swift)の代役。本物は macOS の許可が要り、指での操作も再現できない。
# $1 のファイルに書き足された行を、補助プログラムの出力としてそのまま流す。
echo ready
exec tail -n +1 -F "$1" 2>/dev/null
