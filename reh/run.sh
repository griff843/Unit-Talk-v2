#!/usr/bin/env bash
# usage: run.sh <case> <image-tag> <league> <polls> <extra-docker-args> ; SLATE in env
R=$(cd "$(dirname "$0")" && pwd); K=$1 IMG=$2 LG=$3 POLLS=$4 EXTRA=${5:-}; O=$R/out/$K; mkdir -p $O; . $R/keys.env
DELAY=${DB_DELAY_MS:-25}; MAXMIN=${MAXMIN:-40}
psqlq(){ docker exec -i supabase_db_pf1518 psql -U postgres -d postgres -Atq "$@"; }
if [ -n "$KEEP" ]; then docker rm -f pf1517-ing >/dev/null 2>&1; docker exec pf1517-sgo sh -c "echo $DELAY ${RESULT_DELAY_MS:-$DELAY} > /tmp/delay"; sleep 2; docker logs pf1517-sgo 2>&1 | grep "delays now" | tail -1; else
docker rm -f pf1517-ing pf1517-sgo >/dev/null 2>&1; docker network inspect pf1517-net >/dev/null 2>&1 || docker network create --internal pf1517-net >/dev/null
psqlq -c "truncate public.provider_offer_history, public.provider_offer_current, public.provider_cycle_status, public.system_runs, public.raw_payloads, public.game_results cascade" 2>&1 | grep -v NOTICE
docker create --pull never --name pf1517-sgo --network pf1517-net --network-alias api.sportsgameodds.com --network-alias sgo-local -e SLATE="$SLATE" -e DB_DELAY_MS=$DELAY -e RESULT_DELAY_MS=${RESULT_DELAY_MS:-$DELAY} -e DB_HOST=supabase_rest_pf1518 -v "$R/server.cjs:/server.cjs:ro" -v "$R/certs:/certs:ro" node:22-alpine node /server.cjs >/dev/null
docker network connect supabase_network_pf1518 pf1517-sgo; docker start pf1517-sgo >/dev/null
for i in $(seq 1 30); do docker logs pf1517-sgo 2>&1 | grep -q ready && break; sleep 1; done; docker logs pf1517-sgo | head -2
fi
docker create --pull never --name pf1517-ing --network pf1517-net --memory 256m --cpus ${CPUS:-0.25} $EXTRA \
 --health-cmd "node_modules/.bin/tsx apps/ingestor/src/healthcheck.ts || exit 1" --health-interval 60s --health-timeout 15s --health-start-period 90s --health-retries 3 \
 -v "$O:/m" -v "$R/certs/ca.crt:/ca.crt:ro" -e NODE_EXTRA_CA_CERTS=/ca.crt -e LOKI_URL=http://sgo-local:4000 \
 -e UNIT_TALK_APP_ENV=${APPENV:-production} -e UNIT_TALK_INGESTOR_RUNTIME_MODE=fail_closed -e UNIT_TALK_APP_VERSION=rehearsal -e GIT_SHA=rehearsal \
 -e SUPABASE_URL=http://sgo-local:8000 -e SUPABASE_ANON_KEY=$ANON_KEY -e SUPABASE_SERVICE_ROLE_KEY=$SERVICE_ROLE_KEY \
 -e UNIT_TALK_API_URL=http://sgo-local:4000 -e UNIT_TALK_INGESTOR_API_KEY=local-test -e SGO_API_KEY=synthetic-not-a-key \
 -e UNIT_TALK_INGESTOR_LEAGUES=$LG -e UNIT_TALK_INGESTOR_AUTORUN=true -e UNIT_TALK_INGESTOR_MAX_CYCLES=0 -e UNIT_TALK_INGESTOR_POLL_MS=${POLL_MS:-20000} -e UNIT_TALK_INGESTOR_SCHEDULING_ENABLED=false \
 -e UNIT_TALK_OPS_ALERT_WEBHOOK_URL=http://sgo-local:4000/alert -e UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE=100000 -e UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR=1000000 -e UNIT_TALK_SGO_MAX_REQUESTS_PER_DAY=1000000 -e UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR=10000000 -e UNIT_TALK_SGO_MAX_OBJECTS_PER_DAY=10000000 -e UNIT_TALK_SGO_MAX_OBJECTS_PER_MONTH=10000000 \
 ${FILL:+-v "$R/fsprobe.cjs:/fsprobe.cjs:ro" -e PROBE_OUT=/m/limit-checks.txt -e NODE_OPTIONS=--require=/fsprobe.cjs} ${PROF:+-e NODE_OPTIONS=--cpu-prof -e NODE_OPTIONS="--cpu-prof --cpu-prof-dir=/tmp/prof --cpu-prof-interval=5000"} pf1517-ingestor:$IMG >/dev/null || exit 9
[ -n "$FILL" ] && { docker cp - pf1517-ing:/repo < $R/${FILLTAR:-fill.tar} || exit 9; }
rm -f $O/own.txt $O/limit-checks.txt $O/db-io.txt $O/db-wal.txt; docker start pf1517-ing >/dev/null || exit 9
docker exec -d pf1517-ing sh -c 'm=0; while read k v < /sys/fs/cgroup/memory.stat; do read w < /sys/fs/cgroup/memory.swap.current; t=$((v+w)); [ $t -gt $m ] && { m=$t; echo "own_memory_peak_MB=$((t/1048576)) in_ram_MB=$((v/1048576)) in_swap_MB=$((w/1048576))" > /m/own.txt; }; sleep 0.5; done'
(while docker inspect pf1517-ing >/dev/null 2>&1; do echo "$(date +%s) $(docker stats --no-stream --format "{{.MemUsage}} {{.CPUPerc}}" pf1517-ing)"; done > $O/stats.txt 2>/dev/null) & SP=$!
T0=$(date +%s); : > $O/proc.txt
# The database's own disk, memory and CPU use, every 2 seconds (running totals), and its log volume every 10
(docker exec supabase_db_pf1518 sh -c 'i=0; while [ $i -lt 3600 ]; do echo "$(date +%s) mem=$(cat /sys/fs/cgroup/memory.current) anon=$(grep "^anon " /sys/fs/cgroup/memory.stat | cut -d" " -f2) $(grep usage_usec /sys/fs/cgroup/cpu.stat | tr " " "=") $(tr "\n" ";" < /sys/fs/cgroup/io.stat)"; i=$((i+1)); sleep 2; done' > $O/db-io.txt 2>&1) & DP=$!
while :; do sleep 10; S=$(docker inspect pf1517-ing --format '{{.State.Running}}'); [ "$S" = true ] || break
 docker exec pf1517-ing sh -c 'echo "peak=$(cat /sys/fs/cgroup/memory.peak) swap=$(cat /sys/fs/cgroup/memory.swap.current) swpeak=$(cat /sys/fs/cgroup/memory.swap.peak 2>/dev/null) $(tr "\n" " " </sys/fs/cgroup/memory.events)"; grep -H VmHWM /proc/[0-9]*/status 2>/dev/null | tr "\n" " "' 2>/dev/null | tr '\n' ' ' | sed "s/^/$(date +%s) /" >> $O/proc.txt; echo >> $O/proc.txt
 psqlq -c "select extract(epoch from now())::bigint||' wal_bytes='||wal_bytes||' wal_fpi='||wal_fpi from pg_stat_wal" -c "select 'io writes='||sum(writes)||' extends='||sum(extends)||' fsyncs='||sum(fsyncs)||' reads='||sum(reads) from pg_stat_io" 2>&1 | tr '\n' ' ' >> $O/db-wal.txt; echo >> $O/db-wal.txt
 RE="phase timings\(ms\)|failed, skipping"; [ -n "$LIVE" ] && RE="cycle=[0-9]+ next-sleep"; D=$(docker logs pf1517-ing 2>&1 | grep -cE "$RE"); [ "${D:-0}" -ge $POLLS ] && { echo "reached $D polls"; break; }
 [ $(( $(date +%s)-T0 )) -gt $((MAXMIN*60)) ] && { echo "time limit ${MAXMIN}m, polls=$D"; break; }
done
docker inspect pf1517-ing --format 'running={{.State.Running}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} started={{.State.StartedAt}} finished={{.State.FinishedAt}} memlimit={{.HostConfig.Memory}} swaplimit={{.HostConfig.MemorySwap}}' | tee $O/result.txt
cat $O/own.txt 2>/dev/null | tee -a $O/result.txt || echo "own memory not measured"
echo "elapsed=$(( $(date +%s)-T0 ))s" | tee -a $O/result.txt
docker exec pf1517-ing sh -c 'echo "saved_replies=$(find out -name "*.json*" 2>/dev/null | wc -l) kb=$(du -sk out 2>/dev/null | cut -f1)"' 2>/dev/null | tee -a $O/result.txt
docker exec pf1517-ing sh -c 'tr "\n" " " < /sys/fs/cgroup/cpu.stat' 2>/dev/null | sed 's/^/cpu: /' | tee -a $O/result.txt; echo; docker logs -t pf1517-ing > $O/ingestor-ts.log 2>&1; docker logs pf1517-ing > $O/ingestor.log 2>&1; docker logs pf1517-sgo > $O/sgo.log 2>&1; docker stop -t ${PROF:-2} pf1517-ing >/dev/null 2>&1; [ -n "$PROF" ] && docker cp pf1517-ing:/tmp/prof $O/ >/dev/null 2>&1; kill $SP $DP 2>/dev/null; docker exec supabase_db_pf1518 pkill -f 'lt 3600' 2>/dev/null
tail -1 $O/proc.txt | tee -a $O/result.txt; awk '{v=$2; if(v~/GiB/)m=v*1024; else m=v+0; if(m>x)x=m} END{print "stats_max_MiB=" x}' $O/stats.txt | tee -a $O/result.txt
psqlq -c "select 'run '||status||' '||round(extract(epoch from coalesce(finished_at,now())-started_at))||'s '||coalesce(left(details->>'error',160),'') from public.system_runs where run_type='ingestor.cycle' order by started_at" -c "select 'counts '||status||' games='||coalesce(details->>'eventsCount','-')||' prices='||coalesce(details->>'normalizedCount','-')||' new='||coalesce(details->>'insertedCount','-')||' updated='||coalesce(details->>'updatedCount','-') from public.system_runs where run_type='ingestor.cycle' order by started_at" -c "select 'poll '||to_char(snapshot_at,'HH24:MI:SS')||' rows='||count(*)||' open='||count(*) filter (where idempotency_key like '%:open')||' close='||count(*) filter (where idempotency_key like '%:close') from public.provider_offer_history group by snapshot_at order by snapshot_at" -c "select 'bytes_per_row='||round(sum(pg_total_relation_size(i.inhrelid))::numeric/nullif((select count(*) from public.provider_offer_history),0),1)||' heap_only='||round(sum(pg_relation_size(i.inhrelid))::numeric/nullif((select count(*) from public.provider_offer_history),0),1) from pg_inherits i where inhparent='public.provider_offer_history'::regclass" | tee -a $O/result.txt

[ -n "$FILL" ] && { awk -F'[ =]' '{n++; t+=$3; if($3>m)m=$3; f=$5} END{if(n)printf "limit checks: %d, average %d ms, longest %d ms, total %.1f s, about %d files each\n",n,t/n,m,t/1000,f; else print "limit checks: none recorded"}' $O/limit-checks.txt 2>/dev/null || echo "limit checks: none recorded"; psqlq -c "select 'cycle '||row_number() over (order by started_at)||' '||to_char(started_at at time zone 'utc','HH24:MI:SS')||' to '||coalesce(to_char(finished_at at time zone 'utc','HH24:MI:SS'),'-') from public.system_runs where run_type='ingestor.cycle' order by started_at"; cat $O/limit-checks.txt; } | tee -a $O/result.txt
