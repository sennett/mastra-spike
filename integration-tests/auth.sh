# Bearer tokens for the integration scripts. Source it: . "$(dirname "$0")/auth.sh"
#
# Every route needs a token, signed with AUTH_JWT_SECRET from .env (the dev server reads the same
# file, so the two agree). A token's subject is its tenant. Each script acts as a tenant of its own,
# it-<script name>, so scripts can't see each other's jobs, inbox or chat threads, and run.sh can
# still find and cancel a script's leftover jobs. A fresh tenant per run would leave crashed runs'
# jobs under tenants nobody looks at again, while the Job Executor kept recovering them.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# tenant_for SCRIPT: the tenant a script acts as.
tenant_for() { echo "it-$(basename "$1" .sh)"; }
# token_for TENANT: a token for that tenant, valid for 8 hours (longer than a full run).
token_for() { (cd "$ROOT" && node --env-file-if-exists=.env scripts/mint-token.ts "$1" --token-only); }
