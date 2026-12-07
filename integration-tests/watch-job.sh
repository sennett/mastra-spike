# Usage: TENANT=<tenant> watch-job.sh <jobId>  -- prints the job's state, run and latest event until it is
# no longer Running (max 10 min). TENANT is the job's tenant: it-<script> for a test's jobs (default demo-tenant).
. "$(dirname "$0")/auth.sh"
TOKEN=$(token_for "${TENANT:-demo-tenant}")
J="$1"; last=""
for i in $(seq 1 300); do
  line=$(curl -s -H "Authorization: Bearer $TOKEN" localhost:4111/jobs-executor/state | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s).jobs.find(x=>x.id===process.argv[1]);if(!j){console.log("missing");return}const e=j.events[j.events.length-1];console.log(j.state+"|run "+(j.currentRunId||"").slice(0,8)+"|"+(j.interrupt?JSON.stringify(j.interrupt):"")+"|"+(j.error||"")+"|"+e.type+": "+e.message)})' "$J")
  [ "$line" != "$last" ] && echo "$(date +%H:%M:%S) $line" && last="$line"
  case "$line" in Running*) sleep 2;; *) exit 0;; esac
done
