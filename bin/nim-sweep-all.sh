#!/usr/bin/env bash
# nim-sweep-all.sh — live NIM model roster sweep.
# Gets the live model list, tests each with a 1-token chat, classifies:
#   200 = working, 410 = EOL/gone, 401/403 = denied, 429 = rate-limited, 5xx = server-error
set -uo pipefail

ENV_FILE=/home/toxic/.9router/env.systemd
KEY="$(grep -E '^NVIDIA_API_KEY=' "$ENV_FILE" 2>/dev/null | head -1 | cut -d= -f2-)"
if [ -z "$KEY" ]; then
  KEY="$(grep -E '^NVIDIA_API_KEY=' /home/toxic/.secrets 2>/dev/null | head -1 | cut -d= -f2-)"
fi
NIM=https://integrate.api.nvidia.com/v1

echo "=== 1. All models from /models ==="
curl -s -H "Authorization: Bearer $KEY" "$NIM/models" --max-time 10 \
  | grep -o '"id":"[^"]*"' \
  | sed 's/"id":"//;s/"//' \
  > /tmp/nim-models.tsv
wc -l /tmp/nim-models.tsv
echo
cat /tmp/nim-models.tsv

echo
echo "=== 2. Testing each model with a 1-token chat ==="
echo
printf '%-55s %-6s %s\n' "MODEL" "CODE" "STATUS"
echo "───────────────────────────────────────────────────────────────────────"

: > /tmp/nim-status.tsv
while IFS= read -r model; do
  [ -z "$model" ] && continue
  resp="$(curl -s -w '\n%{http_code}' -X POST "$NIM/chat/completions" \
    -H "Authorization: Bearer $KEY" \
    -H 'Content-Type: application/json' \
    -d "{\"model\":\"$model\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"max_tokens\":1,\"stream\":false}" \
    --max-time 20 2>/dev/null)"
  code="$(printf '%s' "$resp" | tail -1)"
  body="$(printf '%s' "$resp" | head -n -1)"

  case "$code" in
    200)
      printf '%-55s %-6s %s\n' "$model" "$code" "OK"
      ;;
    410)
      detail="$(printf '%s' "$body" | grep -o '"detail":"[^"]*"' | head -1 | sed 's/"detail":"//;s/"//' | cut -c1-60)"
      printf '%-55s %-6s %s\n' "$model" "$code" "GONE — ${detail:-EOL}"
      ;;
    404)
      printf '%-55s %-6s %s\n' "$model" "$code" "404"
      ;;
    401|403)
      printf '%-55s %-6s %s\n' "$model" "$code" "denied"
      ;;
    429)
      printf '%-55s %-6s %s\n' "$model" "$code" "rate-limited"
      ;;
    5*)
      detail="$(printf '%s' "$body" | grep -o '"detail":"[^"]*"' | head -1 | sed 's/"detail":"//;s/"//' | cut -c1-50)"
      printf '%-55s %-6s %s\n' "$model" "$code" "${detail:-5xx}"
      ;;
    *)
      printf '%-55s %-6s %s\n' "$model" "$code" "$(printf '%s' "$body" | cut -c1-60)"
      ;;
  esac
  printf '%s\t%s\n' "$model" "$code" >> /tmp/nim-status.tsv
done < /tmp/nim-models.tsv

echo
echo "=== 3. Summary ==="
echo
echo "  by code:"
sort /tmp/nim-status.tsv -k2 | uniq -c -f1 | sort -rn | sed 's/^/    /'

echo
echo "  WORKING MODELS (200):"
awk -F'\t' '$2=="200"{print "    ✓ "$1}' /tmp/nim-status.tsv

echo
echo "  EOL/RETIRED (410):"
awk -F'\t' '$2=="410"{print "    ✗ "$1}' /tmp/nim-status.tsv | head -20

echo
echo "  → paste this whole output"
