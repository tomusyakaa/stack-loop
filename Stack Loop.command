#!/bin/zsh
# Opens the Stack Loop dashboard. The server itself is a LaunchAgent
# (com.tomusiakanton.stack-loop) — it keeps running after Cursor/Grok quit.
#
# Stop:  launchctl bootout gui/$(id -u)/com.tomusiakanton.stack-loop
# Start: launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.tomusiakanton.stack-loop.plist
#        (or: launchctl kickstart -k gui/$(id -u)/com.tomusiakanton.stack-loop)

open "http://127.0.0.1:5630" 2>/dev/null || true
