# Historical review

Run this operator command from the project root. The production bot still handles
ordinary dreaming independently. This pass searches for threads with bot participation,
including archived public threads. The parent channel must be readable by all configured
moderator roles. It skips bots, webhooks and speakers without a current moderator role.
Discord indexing, unavailable messages, redaction and message length limits affect coverage.

The scanner keeps a temporary, access-restricted file of redacted moderator text on
the service host. DeepSeek Flash reads ordered conversations via the deployed
OpenRouter client. It extracts paraphrases, rationales and disagreements. The local
Claude CLI sends those paraphrases, month and per-run discussion numbers to cloud
Opus for consolidation by server. It receives no raw transcript or Discord IDs. Check
the paraphrases for sensitive information before review. Redaction is best effort.
Flash checks the proposed notes against the referenced exchanges. The operator
reviews the resulting plan and the host checks access and source hashes again at save.

Use Bash and Bun. Set HISTORY_HOST to the SSH destination and HISTORY_KEY to the SSH
key path. Verify the local Claude subscription login. Temporary local files include
source pointers and sensitive derived information. Keep them private.

```bash
set -eu
umask 077
work=$(mktemp -d /dev/shm/history.XXXXXXXX)
export HISTORY_RUN=${work##*.}
remote() { bash scripts/history/remote.sh "$@"; }
trap 'remote clean; rm -rf -- "$work"' EXIT
remote scan
remote extract > "$work/evidence"
```

Inspect the evidence locally. Remove personal references, individual cases or
sensitive rows before continuing. Keep the same shell open.

```bash
bun scripts/history/review.ts < "$work/evidence" > "$work/draft"
remote verify < "$work/draft" > "$work/plan"
remote preview < "$work/plan"
```

Inspect the plan before applying. Sources are checked again on apply. The script
creates dated Markdown entries prefixed with “History · ” without editing existing
notes or reopening old threads. These are searchable with memory read. They are
excluded from automatic recall. Tentative interpretations require confirmation
against the original discussion and live guidance. Each entry uses a notebook slot.

```bash
mkdir -p data
receipt=$(mktemp data/history-undo.XXXXXXXX)
remote apply < "$work/plan" > "$receipt"
printf 'Rollback receipt %s\n' "$receipt"
```

Keep the hash receipt. Moderators can ask to forget an individual title, or an
operator can run `remote undo < "$receipt"` to remove unchanged entries from a run.
Clean up even if review is interrupted. A restart clears the temporary host file.
