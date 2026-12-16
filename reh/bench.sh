#!/usr/bin/env bash
# bench.sh <compare|capacity>: NBA slate, first round, empty database each time, synthetic data only.
cd "$(dirname "$0")"
steal(){ awk '/^cpu /{print $9"/"($2+$3+$4+$5+$6+$7+$8+$9)}' /proc/stat; }
cal(){ echo "CAL $1 $(docker run --rm --network none --cpus 0.25 --entrypoint node pf1517-ingestor:b1527 -e 'const t=Date.now();let x=0;for(let i=0;i<1.5e9;i++)x=(x+i)|0;console.log(Date.now()-t)') ms steal=$(steal)"; }
one(){ IMG=$1 LBL=$2; export CPUS=${3:-0.25}; K=$IMG-nba3-slow-$LBL; cal "$LBL"
 FILL=1 FILLTAR=fill.tar LIVE=5 MAXMIN=14 bash case.sh nba3 slow $LBL $IMG 1 "--memory 512m --memory-swap 512m" | grep -vE "files=[0-9]+$" | cut -c1-900
 T=$(docker exec supabase_db_pf1518 psql -U postgres -Atc "select round(extract(epoch from finished_at-started_at),1)||' '||status||' saved='||coalesce(details->>'insertedCount','-') from public.system_runs where run_type='ingestor.cycle' and finished_at is not null order by started_at limit 1")
 U=$(grep -oE "usage_usec [0-9]+" out/$K/result.txt | head -1 | awk '{printf "%.1f",$2/1e6}')
 S=$(node -e 'const f=require("fs");const d=process.argv[1];const a=f.readFileSync(d+"/ingestor-ts.log","utf8").split("\n").find(l=>/price-lines sgo\/NBA/.test(l)),b=f.readFileSync(d+"/sgo.log","utf8").split("\n").find(l=>/ events results /.test(l));const t=l=>Date.parse(l.split(" ")[0].slice(0,23)+(l.split(" ")[0].length>24?"Z":""));console.log(a&&b?((t(b)-t(a))/1000).toFixed(1):"-")' out/$K)
 N=$(grep -c "TIMEOUT after" out/$K/ingestor.log)
 echo "RESULT $IMG $LBL cpus=$CPUS round=${T:-none} cpu_s=$U save_s=$S timeouts=$N" | tee -a out/results.txt; }
mkdir -p out; : > out/results.txt; lscpu | grep -E "Model name|^CPU\(s\)|MHz" | tee out/machine.txt
if [ "$1" = compare ]; then i=0; for b in b1528 b1527 b1527 b1528 b1528 b1527 b1527 b1528; do i=$((i+1)); one $b r$i; done
else i=0; for c in 0.5 0.35 0.25 0.18 0.125 0.125 0.18 0.25 0.35 0.5; do i=$((i+1)); one b1528 c$i-$c $c; done; fi
cal end; cat out/results.txt; [ "$(grep -c RESULT out/results.txt)" = "$i" ]
