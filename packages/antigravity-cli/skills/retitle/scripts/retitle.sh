#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 ]]; then
  printf 'Usage: %s <title>\n' "$0" >&2
  exit 2
fi

if ! command -v jq >/dev/null 2>&1; then
  printf 'jq is required to retitle an Antigravity conversation.\n' >&2
  exit 1
fi

if ! command -v curl >/dev/null 2>&1; then
  printf 'curl is required to retitle an Antigravity conversation.\n' >&2
  exit 1
fi

raw_title="$*"

# Collapse control characters and whitespace to single spaces, then trim.
title="$(
  jq -nr --arg raw "$raw_title" '
    $raw
    | explode
    | map(if . <= 31 or (. >= 127 and . <= 159) then 32 else . end)
    | implode
    | gsub("\\s+"; " ")
    | sub("^ +"; "")
    | sub(" +$"; "")
  '
)"

if [[ -z "$title" ]]; then
  printf 'A conversation title cannot be blank.\n' >&2
  exit 1
fi

: "${ANTIGRAVITY_LS_ADDRESS:?ANTIGRAVITY_LS_ADDRESS is not set}"
: "${ANTIGRAVITY_CSRF_TOKEN:?ANTIGRAVITY_CSRF_TOKEN is not set}"
: "${ANTIGRAVITY_CONVERSATION_ID:?ANTIGRAVITY_CONVERSATION_ID is not set}"

payload="$(
  jq -nc \
    --arg conversationId "$ANTIGRAVITY_CONVERSATION_ID" \
    --arg title "$title" \
    '{conversationId: $conversationId, annotations: {title: $title}}'
)"

response_file="$(mktemp)"
trap 'rm -f "$response_file"' EXIT

http_code="$(
  curl -sS -o "$response_file" -w '%{http_code}' -X POST \
    "http://${ANTIGRAVITY_LS_ADDRESS}/product.v1.ConversationService/UpdateConversation" \
    -H "Content-Type: application/json" \
    -H "Connect-Protocol-Version: 1" \
    -H "x-antigravity-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
    -d "$payload"
)"

if [[ "$http_code" -lt 200 || "$http_code" -ge 300 ]]; then
  printf 'UpdateConversation failed (HTTP %s): %s\n' "$http_code" "$(cat "$response_file")" >&2
  exit 1
fi

saved_title="$(jq -r '.annotations.title // empty' "$response_file" 2>/dev/null || true)"
if [[ -z "$saved_title" ]]; then
  saved_title="$title"
fi

rex_status="skipped"
if [[ "${REX_BLOCK:-}" == block:* ]] && command -v rex >/dev/null 2>&1; then
  rex_label="$(jq -nr --arg t "$saved_title" '$t[0:128]')"
  if inspect_json="$(rex --autostart=false block inspect --session "$REX_BLOCK" --json -- "$REX_BLOCK" 2>/dev/null)"; then
    session_id="$(jq -r '.session_id // empty' <<<"$inspect_json" 2>/dev/null || true)"
    block_id="$(jq -r '.block.block_id // empty' <<<"$inspect_json" 2>/dev/null || true)"
    window_id="$(jq -r '.block.window_id // empty' <<<"$inspect_json" 2>/dev/null || true)"
    if [[ "$block_id" == "$REX_BLOCK" && -n "$session_id" && -n "$window_id" ]]; then
      if rex --autostart=false window rename --session "$session_id" -- "$window_id" "$rex_label" >/dev/null 2>&1; then
        rex_status="updated"
      else
        rex_status="failed"
      fi
    else
      rex_status="unavailable"
    fi
  else
    rex_status="unavailable"
  fi
fi

printf 'title=%s\nrex_tab=%s\n' "$saved_title" "$rex_status"
