#!/usr/bin/env bash
set -uo pipefail; rc=0; R=$PWD/.github/pick-cards; W=$PWD/w; mkdir -p "$W/in" "$W/out" "$W/log"; chmod -R 777 "$W"
IMG=check/worker:new; TSX=node_modules/.bin/tsx; M="-v $R:/repo/apps/worker/zz:ro -v $W/in:/in -v $W/log:/log -v $W/out:/out -v $R/reference:/ref:ro"
ok(){ if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; rc=1; fi; }
PC=/repo/packages/presentation-cards
docker network create chk >/dev/null; for v in main new; do echo "$v has sharp: $(docker run --rm check/worker:$v sh -c "ls node_modules/.pnpm | grep -i sharp | tr '\n' ' '; du -sm /repo | cut -f1") MB in /repo"; done
docker run --rm $M -v $R/make-photos.mjs:$PC/zz1.mjs:ro -w $PC $IMG node zz1.mjs || exit 1
docker run --rm $M $IMG $TSX apps/worker/zz/make-queue.ts || exit 1
docker run -d --name standin --network chk $M $IMG node apps/worker/zz/standin.mjs >/dev/null
E="-e UNIT_TALK_APP_ENV=local -e UNIT_TALK_ENABLED_TARGETS=official-picks -e DISCORD_BOT_TOKEN=made-up -e UNIT_TALK_DISCORD_TARGET_MAP={\"discord:official-picks\":\"111\"}"
HC=$(node -e 'const t=require("fs").readFileSync("deploy/production/docker-compose.yml","utf8");const l=t.slice(t.indexOf("\n  worker:")).split("\n").find(x=>x.includes("test: [\"CMD\""));process.stdout.write(JSON.parse(l.slice(l.indexOf("[")))[3])')
drive(){ # name, overlap healthchecks?, extra docker args
  rm -f "$W"/out/*; docker rm -f drv >/dev/null 2>&1
  docker run -d --name drv --network chk --memory 256m --memory-swap 256m --cpus 0.25 $M $E ${3:-} $IMG ${4:-} $TSX apps/worker/zz/driver.ts >/dev/null
  if [ "$2" = yes ]; then while docker ps -q --filter name=drv | grep -q .; do docker exec drv node -e "$HC" >/dev/null 2>&1; sleep 1; done; else docker wait drv >/dev/null; fi
  docker logs drv > "$W/log/cards.log" 2>&1; cp "$W/log/cards.log" "$W/log/$1.log"; echo "== $1"; grep -E '^(IDLE|DONE)|rror' "$W/log/$1.log" | cut -c1-400; grep '^CARD' "$W/log/$1.log" | (head -32; tail -3) ; docker inspect -f 'exit={{.State.ExitCode}} oom={{.State.OOMKilled}}' drv; }
drive plain no
ok "every card was added" 'grep -q "^DONE.*\"failed\":0" "$W/log/plain.log"'
grep "first-big-photo" "$W/log/plain.log" | grep -q "\"bytes\":231833" && echo "NOTE the biggest photo ran past its 1.5 s on the first card: name card drawn" || echo "NOTE the biggest photo was drawn"
node -e '
const L=require("fs").readFileSync(process.argv[1],"utf8").split("\n").filter(l=>l.startsWith("CARD ")).map(l=>JSON.parse(l.slice(5)));
const f=L[0],rest=L.slice(1),row=L.filter(x=>x.id.startsWith("row-")).map(x=>x.anon);const m=a=>a.reduce((x,y)=>x+y,0)/a.length;
console.log("first card",f.drawnMs,"ms; load",f.loadMs,"ms; others max",Math.max(...rest.map(x=>x.drawnMs||0)),"median",rest.map(x=>x.drawnMs).sort((a,b)=>a-b)[rest.length>>1]);
console.log("own memory over 50 cards: cards 11-20",m(row.slice(10,20)).toFixed(1),"cards 41-50",m(row.slice(40)).toFixed(1));
console.log("peak",Math.max(...L.map(x=>x.peak)),"MB of 268; own memory max between cards",Math.max(...L.map(x=>x.anon)));
console.log(m(row.slice(40))-m(row.slice(10,20))<8?"PASS":"FAIL","memory does not keep growing")' "$W/log/plain.log" | tee "$W/log/summary.txt"; grep -q FAIL "$W/log/summary.txt" && rc=1
docker run --rm $M -v $R/compare.mjs:$PC/zz2.mjs:ro -w $PC $IMG node zz2.mjs same || rc=1
cp -r "$W/out" "$W/plain-cards"
for i in 1 2 3 4 5; do for p in prop-photo prop-framed-photo; do drive "cold-$p-$i" no "-e ONLY=$p" | grep -E "^CARD" | grep -oE '"(id|status|loadMs|drawnMs|bytes|peak)":[^,}]+' | tr '\n' ' '; echo; done; done
drive healthcheck yes
ok "every card was added while healthchecks ran back to back" 'grep -q "^DONE.*\"failed\":0" "$W/log/healthcheck.log"'
P=$(grep -h '^DONE' "$W/log/healthcheck.log" | grep -oE '"peak":[0-9]+' | cut -d: -f2); ok "at least 20% of memory free at the recorded peak (${P:-none} of 268 MB)" '[ -n "$P" ] && [ "$P" -le 214 ]'
drive nofont no "-e FONTCONFIG_FILE="
docker run --rm $M -v $R/compare.mjs:$PC/zz2.mjs:ro -w $PC $IMG node zz2.mjs different || rc=1
echo "== switch off, against main (real entry file, stand-in database)"
start(){ # image, extra
  docker exec standin wget -qO- http://localhost:8080/reset >/dev/null; docker rm -f wk >/dev/null 2>&1
  docker run -d --name wk --network chk --memory 256m --memory-swap 256m --cpus 0.25 -e SUPABASE_URL=http://standin:8080 -e SUPABASE_ANON_KEY=x -e SUPABASE_SERVICE_ROLE_KEY=x -e UNIT_TALK_APP_ENV=production -e UNIT_TALK_WORKER_RUNTIME_MODE=fail_closed -e UNIT_TALK_WORKER_ID=w -e UNIT_TALK_WORKER_AUTORUN=true -e UNIT_TALK_WORKER_MAX_CYCLES=0 -e UNIT_TALK_WORKER_ADAPTER=discord -e UNIT_TALK_WORKER_DRY_RUN=false -e UNIT_TALK_DISTRIBUTION_TARGETS=discord:official-picks -e UNIT_TALK_ENABLED_TARGETS=official-picks $E -e UNIT_TALK_APP_ENV=production $2 $1 >/dev/null
  S0=$(date -d "$(docker inspect -f '{{.State.StartedAt}}' wk)" +%s%3N); F=null; for i in $(seq 120); do sleep 1; F=$(docker exec standin wget -qO- http://localhost:8080/first); [ "$F" != null ] && break; done; sleep 20
  ID=$(docker inspect -f '{{.Id}}' wk); CG=$(find /sys/fs/cgroup -type d -name "*$ID*" | head -1); [ "$F" = null ] && { echo "never claimed"; docker logs wk 2>&1 | tail -15 | cut -c1-600; return 1; }
  A=$(awk '/^anon /{print int($2/1048576*10)/10}' "$CG/memory.stat"); echo "$((F-S0)) $A $(($(cat "$CG/memory.current")/1048576))"; }
for i in $(seq 20); do for v in main new again; do L=$(start check/worker:${v/again/main} ""); echo "$v start_ms/own_MB/total_MB: $L"; echo "$L" >> "$W/log/start-$v.txt"; done; done
node -e '
const rd=v=>require("fs").readFileSync(process.argv[1]+"/start-"+v+".txt","utf8").trim().split("\n").map(l=>l.split(" ").map(Number));const M=rd("main");
const s=(R,c)=>{const a=R.map(r=>r[c]).sort((x,y)=>x-y),n=a.length,m=a.reduce((x,y)=>x+y,0)/n;return{n,min:a[0],med:a[n>>1],max:a[n-1],mean:m,se2:a.reduce((x,y)=>x+(y-m)**2,0)/(n-1)/n}};let bad=0;for(const w of ["new","again"]){const N=rd(w);console.log(w==="again"?"CONTROL main against itself":"THIS CHANGE against main");
[["start ms",0,500],["own MB",1,5],["total MB",2,5]].forEach(([k,c,lim])=>{const a=s(M,c),b=s(N,c),d=b.mean-a.mean,e=2*Math.sqrt(a.se2+b.se2);const f=x=>"n="+x.n+" min "+x.min+" median "+x.med+" mean "+x.mean.toFixed(1)+" max "+x.max;
console.log(k,"| main",f(a),"| "+w,f(b),"| mean difference",d.toFixed(1),"+/-",e.toFixed(1),"| middle difference",(b.med-a.med).toFixed(1));const ok=d<=lim;if(!ok&&w==="new")bad=1;console.log(ok?"PASS":"FAIL",k,"mean difference at most",lim)})}process.exit(bad)' "$W/log" || rc=1
printf "import { writeFileSync } from 'node:fs';\nwriteFileSync('/tmp/card-package-loaded', '1');\nexport const limitImageMemory = () => {};\n" > "$W/marker.ts"; chmod 644 "$W/marker.ts"
start check/worker:new "-v $W/marker.ts:$PC/src/index.ts:ro"; ok "switch off: the card package is not loaded" '! docker exec wk test -e /tmp/card-package-loaded'
LIB=$(for p in $(docker top wk -eo pid | tail -n +2); do sudo cat /proc/$p/maps; done 2>/dev/null | grep -c "vips\|sharp"); docker top wk -eo pid,args | head -5 | cut -c1-200
ok "switch off: no image library in any worker process ($LIB lines)" '[ "$LIB" = 0 ]'
docker run --rm $M -v $W/marker.ts:$PC/src/index.ts:ro -w /repo/apps/worker $IMG sh -c "../../node_modules/.bin/tsx -e \"import('./src/pick-card.ts').then(m=>m.loadCardPackage()).then(()=>console.log(require('fs').existsSync('/tmp/card-package-loaded')))\"" | tee /dev/stderr | grep -q true && echo "PASS control: the marker appears when the package loads" || { echo "FAIL control"; rc=1; }
start check/worker:new "-e UNIT_TALK_PICK_CARDS_ENABLED=true"; docker logs wk 2>&1 | grep -E "pick-cards-on|Error" | head; ok "switch on: the real worker starts" 'docker logs wk 2>&1 | grep -q pick-cards-on'
echo "== the preview command, in its own container beside the running worker"
mkdir -p "$W/preview"; chmod 777 "$W/preview"
docker run --name pick-card-preview --memory 256m --memory-swap 256m --cpus 0.25 -v "$W/preview":/p $IMG $TSX apps/worker/src/pick-card-preview.ts draw /p; PX=$?
docker run --name pick-card-preview $IMG true 2>/dev/null && { echo "FAIL a second preview container with the same name started"; rc=1; } || echo "PASS a second container with the same name is refused"
docker inspect -f 'preview exit={{.State.ExitCode}} oom={{.State.OOMKilled}}' pick-card-preview
ok "the preview draws five images at its limit" '[ $PX = 0 ] && [ "$(ls "$W/preview" | wc -l)" = 5 ]'
ok "the worker beside it stays up" '[ "$(docker inspect -f "{{.State.Running}} {{.RestartCount}}" wk)" = "true 0" ]'
docker rm pick-card-preview >/dev/null; mkdir -p "$W/preview2"; chmod 777 "$W/preview2"; docker run --rm -v "$W/preview2":/p $IMG $TSX apps/worker/src/pick-card-preview.ts draw /p >/dev/null
ok "a second drawing gives the same files" 'diff -r "$W/preview" "$W/preview2"'
exit $rc
