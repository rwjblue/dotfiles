#!/usr/bin/env bash
set -euo pipefail

# Antigravity lifecycle hook: mirror the active conversation title to the
# containing Rex window tab when running interactively inside Rex.
# Always emit valid empty JSON on stdout and exit 0 so hook issues never
# disrupt the agent loop.

emit_ok() {
  printf '{}\n'
  exit 0
}

find_agy_bin() {
  if [[ -n "${AGY_BIN:-}" && -x "${AGY_BIN}" ]]; then
    printf '%s\n' "$AGY_BIN"
    return 0
  fi
  if [[ -n "${ANTIGRAVITY_AGENTAPI_EXE:-}" && -x "${ANTIGRAVITY_AGENTAPI_EXE}" ]]; then
    printf '%s\n' "$ANTIGRAVITY_AGENTAPI_EXE"
    return 0
  fi
  command -v agy 2>/dev/null || return 1
}

is_noninteractive_agy_ancestor() {
  local pid="${PPID:-}"
  local depth=0
  while [[ -n "$pid" && "$pid" -gt 1 && "$depth" -lt 8 ]]; do
    local comm args next_ppid
    comm="$(ps -o comm= -p "$pid" 2>/dev/null | tr -d '[:space:]' || true)"
    args="$(ps -o args= -p "$pid" 2>/dev/null || true)"
    case "${comm##*/}" in
      agy)
        case " $args " in
          *' -p '*|*' -p='*|*' --print '*|*' --print='*|*' --prompt '*|*' --prompt='*|*' acp '*)
            return 0
            ;;
        esac
        return 1
        ;;
    esac
    next_ppid="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ -z "$next_ppid" || "$next_ppid" == "$pid" ]]; then
      break
    fi
    pid="$next_ppid"
    depth=$((depth + 1))
  done
  return 1
}

lookup_title() {
  local agy_bin="$1"
  local cid="$2"
  local raw

  raw="$(
    "$agy_bin" conversations list --limit 0 2>/dev/null | awk -v cid="$cid" '
      title_col == 0 && /^ID[[:space:]]+/ {
        pos = index($0, "TITLE")
        if (pos > 0) title_col = pos
        next
      }
      title_col > 0 && index($0, cid " ") == 1 {
        print substr($0, title_col)
        exit
      }
    ' || true
  )"

  if [[ -z "$raw" ]]; then
    return 0
  fi

  local clean
  clean="$(
    jq -nr --arg raw "$raw" '
      $raw
      | explode
      | map(if . <= 31 or (. >= 127 and . <= 159) then 32 else . end)
      | implode
      | gsub("\\s+"; " ")
      | sub("^ +"; "")
      | sub(" +$"; "")
    ' 2>/dev/null || true
  )"

  if [[ -z "$clean" || "$clean" == "(untitled)" ]]; then
    return 0
  fi

  printf '%s\n' "$clean"
}

read_cached_title() {
  local cache_file="$1"
  local block_id="$2"
  [[ -f "$cache_file" ]] || return 0
  jq -r --arg block "$block_id" 'if .blockId == $block then (.title // empty) else empty end' "$cache_file" 2>/dev/null || true
}

write_cached_title() {
  local cache_file="$1"
  local block_id="$2"
  local title="$3"
  local dir tmp
  dir="$(dirname "$cache_file")"
  mkdir -p "$dir" 2>/dev/null || return 0
  tmp="$(mktemp "$dir/.rex-title-sync.XXXXXX" 2>/dev/null)" || return 0
  if jq -nc --arg block "$block_id" --arg title "$title" '{blockId: $block, title: $title}' >"$tmp" 2>/dev/null; then
    mv -f "$tmp" "$cache_file" 2>/dev/null || rm -f "$tmp"
  else
    rm -f "$tmp"
  fi
}

sync_rex_title() {
  local block_id="$1"
  local title="$2"
  local cache_file="${3:-}"

  if [[ -n "$cache_file" ]]; then
    local cached
    cached="$(read_cached_title "$cache_file" "$block_id")"
    if [[ "$cached" == "$title" ]]; then
      return 0
    fi
  fi

  local rex_label inspect_json session_id inspected_block window_id
  rex_label="$(jq -nr --arg t "$title" '$t[0:128]' 2>/dev/null || true)"
  [[ -n "$rex_label" ]] || return 0

  inspect_json="$(rex --autostart=false block inspect --session "$block_id" --json -- "$block_id" 2>/dev/null)" || return 0
  session_id="$(jq -r '.session_id // empty' <<<"$inspect_json" 2>/dev/null || true)"
  inspected_block="$(jq -r '.block.block_id // empty' <<<"$inspect_json" 2>/dev/null || true)"
  window_id="$(jq -r '.block.window_id // empty' <<<"$inspect_json" 2>/dev/null || true)"

  if [[ "$inspected_block" != "$block_id" || -z "$session_id" || -z "$window_id" ]]; then
    return 0
  fi

  if rex --autostart=false window rename --session "$session_id" -- "$window_id" "$rex_label" >/dev/null 2>&1; then
    if [[ -n "$cache_file" ]]; then
      write_cached_title "$cache_file" "$block_id" "$title"
    fi
  fi
}

watch_for_initial_title() {
  local agy_bin="$1"
  local cid="$2"
  local block_id="$3"
  local cache_file="$4"
  local parent_pid="$5"

  local seen_title=""
  local delay
  for delay in 1 2 4; do
    sleep "$delay"
    if [[ -n "$parent_pid" && "$parent_pid" -gt 1 ]] && ! kill -0 "$parent_pid" 2>/dev/null; then
      return 0
    fi
    local title
    title="$(lookup_title "$agy_bin" "$cid")"
    if [[ -n "$title" ]]; then
      sync_rex_title "$block_id" "$title" "$cache_file"
      seen_title="$title"
      break
    fi
  done

  # Re-check once more in case agy replaces a prompt-fallback summary with an
  # LLM-generated title shortly after the first turn settles.
  if [[ -n "$seen_title" ]]; then
    sleep 3
    if [[ -n "$parent_pid" && "$parent_pid" -gt 1 ]] && ! kill -0 "$parent_pid" 2>/dev/null; then
      return 0
    fi
    local updated_title
    updated_title="$(lookup_title "$agy_bin" "$cid")"
    if [[ -n "$updated_title" && "$updated_title" != "$seen_title" ]]; then
      sync_rex_title "$block_id" "$updated_title" "$cache_file"
    fi
  fi
}

main() {
  local block_id="${REX_BLOCK:-}"
  if [[ "$block_id" != block:* ]]; then
    emit_ok
  fi

  # Skip nested invocations running inside another agent's shell.
  if [[ -n "${ANTIGRAVITY_AGENT:-}" ]]; then
    emit_ok
  fi

  if [[ "${REX_TITLE_SYNC_ALLOW_NONINTERACTIVE:-0}" != "1" ]] && is_noninteractive_agy_ancestor; then
    emit_ok
  fi

  if ! command -v jq >/dev/null 2>&1 || ! command -v rex >/dev/null 2>&1; then
    emit_ok
  fi

  local agy_bin
  agy_bin="$(find_agy_bin)" || emit_ok

  local payload
  payload="$(cat)"
  [[ -n "$payload" ]] || emit_ok

  local event="" cid="" root_cid="" artifact_dir="" invocation_num="0"
  {
    IFS= read -r event || true
    IFS= read -r cid || true
    IFS= read -r root_cid || true
    IFS= read -r artifact_dir || true
    IFS= read -r invocation_num || true
  } < <(
    jq -r '
      (.hookEventName // ""),
      (.conversationId // ""),
      (.rootConversationId // ""),
      (.artifactDirectoryPath // ""),
      ((.invocationNum // 0) | tostring)
    ' <<<"$payload" 2>/dev/null || true
  )

  if [[ -z "$cid" ]]; then
    cid="${ANTIGRAVITY_CONVERSATION_ID:-}"
  fi
  [[ -n "$cid" ]] || emit_ok

  # Ignore subagents; only sync the root interactive conversation.
  if [[ -n "$root_cid" && "$cid" != "$root_cid" ]]; then
    emit_ok
  fi

  # PreInvocation runs before every model call in a turn; only check once per turn.
  if [[ "$event" == "PreInvocation" && "$invocation_num" != "0" ]]; then
    emit_ok
  fi

  local cache_file=""
  if [[ -n "$artifact_dir" ]]; then
    cache_file="${artifact_dir}/scratch/.rex-title-sync.json"
  fi

  local title
  title="$(lookup_title "$agy_bin" "$cid")"
  if [[ -n "$title" ]]; then
    sync_rex_title "$block_id" "$title" "$cache_file"
  elif [[ "$event" == "Stop" && "${REX_TITLE_SYNC_NO_BACKGROUND:-0}" != "1" ]]; then
    watch_for_initial_title "$agy_bin" "$cid" "$block_id" "$cache_file" "${PPID:-}" </dev/null >/dev/null 2>&1 &
  fi

  emit_ok
}

main "$@"
