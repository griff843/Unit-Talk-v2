#!/usr/bin/env bash
# Runs the real ingestor and worker images, switched off, with the production compose file.
set -uo pipefail
VARIANT=$1; MINUTES=$2; OUT=$PWD/out; mkdir -p "$OUT"; cd deploy/production
cp ../../.github/parked/recorder.cjs ../../.github/parked/override.yml .
export UNIT_TALK_IMAGE_TAG=parked-test
# The list deploy.yml writes in parked mode, with made-up values.
cat > .env.production <<X
NODE_ENV=production
UNIT_TALK_APP_ENV=production
UNIT_TALK_API_URL=http://api:4000
SUPABASE_URL=http://api:4000
SUPABASE_ANON_KEY=made-up
SUPABASE_SERVICE_ROLE_KEY=made-up
UNIT_TALK_API_RUNTIME_MODE=fail_closed
UNIT_TALK_INGESTOR_RUNTIME_MODE=fail_closed
UNIT_TALK_WORKER_RUNTIME_MODE=fail_closed
UNIT_TALK_DISCORD_BOT_RUNTIME_MODE=fail_closed
UNIT_TALK_API_RATE_LIMIT_STORE=supabase_rpc
UNIT_TALK_API_RATE_LIMIT_KEY_STRATEGY=authenticated_identity
UNIT_TALK_INGESTOR_AUTORUN=false
UNIT_TALK_INGESTOR_MAX_CYCLES=0
UNIT_TALK_INGESTOR_SCHEDULING_ENABLED=false
UNIT_TALK_INGESTOR_PEAK_POLL_MS=30000
UNIT_TALK_INGESTOR_OFFPEAK_POLL_MS=300000
UNIT_TALK_INGESTOR_PEAK_START_HOUR_ET=12
UNIT_TALK_INGESTOR_PEAK_END_HOUR_ET=24
UNIT_TALK_INGESTOR_PINNACLE_ONLY_PEAK=true
UNIT_TALK_WORKER_ID=worker-prod
UNIT_TALK_WORKER_AUTORUN=false
UNIT_TALK_WORKER_MAX_CYCLES=0
UNIT_TALK_WORKER_ADAPTER=discord
UNIT_TALK_WORKER_DRY_RUN=false
UNIT_TALK_DISTRIBUTION_TARGETS=discord:0
UNIT_TALK_DISCORD_TARGET_MAP={}
UNIT_TALK_ENABLED_TARGETS=none
UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED=false
UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST=
DISCORD_BOT_TOKEN=made-up
DISCORD_CLIENT_ID=0
DISCORD_GUILD_ID=0
DISCORD_CAPPER_ROLE_ID=0
DISCORD_VIP_ROLE_ID=0
DISCORD_VIP_PLUS_ROLE_ID=0
DISCORD_CAPPER_CHANNEL_ID=0
DISCORD_OPERATOR_ROLE_ID=0
UNIT_TALK_BOT_API_KEY=made-up
UNIT_TALK_INGESTOR_API_KEY=made-up
UNIT_TALK_CC_API_KEY=made-up
SGO_API_KEY=made-up
SGO_API_KEY_FALLBACK=
SYNDICATE_MACHINE_ENABLED=false
UNIT_TALK_GRADING_CRON_AUTORUN=true
UNIT_TALK_OPS_ALERT_WEBHOOK_URL=http://discord.com/made-up
UNIT_TALK_JWT_SECRET=made-up
UNIT_TALK_DEPLOYMENT_ID=parked-test
UNIT_TALK_WORKER_LOOP_WATCHDOG_MS=60000
UNIT_TALK_INGESTOR_HEARTBEAT_MAX_AGE_MS=60000
X
for f in .env.web .env.smart-form .env.command-center .env.command-center-auth .env.edge; do : > "$f"; done
DC="docker compose -f docker-compose.yml -f override.yml"
sudo tcpdump -l -nn -i any 'tcp[tcpflags] & (tcp-syn|tcp-ack) == tcp-syn' > "$OUT/syn.txt" 2>"$OUT/tcpdump.err" &
sleep 3
$DC up -d api worker ingestor || { $DC logs | tail -50; exit 2; }
W=$($DC ps -aq worker); I=$($DC ps -aq ingestor)
look() { docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}} restarts={{.RestartCount}} state={{.State.Status}} health={{.State.Health.Status}} oom={{.State.OOMKilled}} exit={{.State.ExitCode}} started={{.State.StartedAt}}' "$W" "$I"; }
docker inspect -f '{{.Name}} memory={{.HostConfig.Memory}} cpus={{.HostConfig.NanoCpus}} restart={{.HostConfig.RestartPolicy.Name}}' "$W" "$I"
docker exec "$W" printenv UNIT_TALK_WORKER_HEALTHCHECK_KILL_STALE UNIT_TALK_WORKER_LOOP_WATCHDOG_MS LOKI_URL || true
sleep 30
if docker logs "$W" 2>&1 | grep -E "Error" || docker logs "$I" 2>&1 | grep -E "Error"; then echo "INVALID RUN: a service failed at startup"; exit 2; fi
START=$(look | sed 's/.*started=//' | sort | tr '\n' ' ')
END=$((SECONDS + MINUTES*60)); MAXR=0
while [ $SECONDS -lt $END ]; do sleep 15; L=$(look); echo "$(date -u +%T) $(echo "$L" | sed 's/started=.*//' | tr '\n' '|') $(docker stats --no-stream --format '{{.MemUsage}}' "$W" "$I" | tr '\n' ' ')" | tee -a "$OUT/samples.txt"; done
L=$(look); echo "final:"; echo "$L"
echo "--- worker log"; docker logs "$W" 2>&1 | grep -E 'parked|Error|error' | cut -c1-300 | head -5
echo "--- ingestor log"; docker logs "$I" 2>&1 | grep -E 'parked|Error|error' | cut -c1-300 | head -5
if [ "$VARIANT" = main ]; then
  [ "$(echo "$L" | grep -cE 'restarts=0 ')" = 0 ] && echo "PASS control: both main images restart" || { echo "FAIL control: an image from main did not restart"; exit 1; }
  if grep -qE 'exit=[1-9]' "$OUT/samples.txt"; then echo "FAIL control: an image from main ended with an error, not a clean exit"; exit 1; fi
  echo "PASS control: every exit was clean (code 0)"
  echo "$L" | grep -q 'oom=true' && { echo "FAIL: out of memory, not a clean exit"; exit 1; }
  exit 0
fi
rc=0; ok(){ if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; rc=1; fi; }
ok "restart count 0 on both" '[ "$(echo "$L" | grep -c "restarts=0 state=running")" = 2 ]'
ok "same start times" '[ "$(echo "$L" | sed "s/.*started=//" | sort | tr "\n" " ")" = "$START" ]'
ok "both healthy at the end" '[ "$(echo "$L" | grep -c "health=healthy")" = 2 ]'
ok "never unhealthy" '! grep -q unhealthy "$OUT/samples.txt"'
ok "one parked line each" '[ "$(docker logs "$W" 2>&1 | grep -c worker.parked)" = 1 ] && [ "$(docker logs "$I" 2>&1 | grep -c ingestor.parked)" = 1 ]'
R=$($DC logs api 2>&1); echo "$R" | tail -5
ok "log shipping was on" 'echo "$R" | grep -q "loki push seen"'
ok "recorder saw no request" '! echo "$R" | grep -q REQUEST'
SUB=$(docker network inspect production_unit-talk -f '{{(index .IPAM.Config 0).Subnet}}' | cut -d. -f1-2)
out(){ grep -E "IP $SUB\.[0-9]+\.[0-9]+\.[0-9]+ > " "$OUT/syn.txt" | grep -vE "> [0-9.]+\.3100:" ; }
ok "no connection from either container except to Loki" '[ -z "$(out)" ]'; out | head -5
echo "== the recording can see a call (positive control)"
docker exec "$W" wget -qO- -T5 http://api:4000/rest/v1/picks >/dev/null 2>&1; docker exec "$I" wget -qO- -T5 http://api.sportsgameodds.com/v2/events >/dev/null 2>&1; sleep 3
ok "recorder sees both control calls" '[ "$($DC logs api 2>&1 | grep -c REQUEST)" -ge 2 ]'
ok "the network recording sees them" '[ -n "$(out)" ]'
echo "== AC5: hang both services"
hostpid(){ docker top "$1" -eo pid,args | grep -E "index\.ts" | sort -n | tail -1 | awk '{print $1}'; }
WP=$(hostpid "$W"); IP=$(hostpid "$I"); docker top "$W" -eo pid,args; docker top "$I" -eo pid,args
if [ $rc != 0 ] || [ -z "$WP" ] || [ -z "$IP" ]; then echo "FAIL: not hanging the services, because the checks above failed or a process was not found"; exit 1; fi
sudo kill -STOP "$WP" "$IP"; T0=$SECONDS; WR=""; IU=""
while [ $((SECONDS-T0)) -lt 480 ] && { [ -z "$WR" ] || [ -z "$IU" ]; }; do sleep 5; L=$(look)
  [ -z "$WR" ] && echo "$L" | grep -q '^worker restarts=1' && { WR=$((SECONDS-T0)); echo "worker killed and restarted after ${WR}s"; }
  [ -z "$IU" ] && echo "$L" | grep -q '^ingestor.*health=unhealthy' && { IU=$((SECONDS-T0)); echo "ingestor unhealthy after ${IU}s"; }; done
ok "a hung parked worker is killed and restarted" '[ -n "$WR" ]'
ok "a hung parked ingestor turns unhealthy" '[ -n "$IU" ]'
sleep 60; look; ok "the worker is healthy again" 'look | grep -q "^worker restarts=1 state=running health=healthy"'
exit $rc
