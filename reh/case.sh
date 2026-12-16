# usage: case.sh <slate> <slow|fast> <mem-label> <image> <polls> "<docker mem args>"
cd "$(dirname "$0")"
case $1 in
 mlb) LG=MLB; J='{"league":"MLB","games":20,"finished":30,"players":50,"finOthers":300,"props":110,"propBooks":4,"others":145,"otherMix":40,"openClose":true,"closeShare":0.039,"pad":200,"finPad":200}';;
 nba31) LG=NBA; J='{"league":"NBA","games":15,"finished":20,"players":50,"finOthers":360,"props":112,"propBooks":5,"others":232,"otherMix":43,"openClose":true,"closeShare":0.146,"pad":200}';;
 nba22) LG=NBA; J='{"league":"NBA","games":15,"finished":20,"players":50,"finOthers":360,"props":112,"propBooks":5,"others":232,"otherMix":43,"openClose":false,"closeShare":0,"pad":200}';;
 two) LG=NBA,NHL; J='[{"league":"NBA","games":22,"finished":20,"players":50,"finOthers":360,"props":112,"propBooks":5,"others":232,"otherMix":43,"openClose":true,"closeShare":0.146,"pad":200},{"league":"NHL","games":16,"finished":20,"players":50,"finOthers":360,"props":112,"propBooks":5,"others":232,"otherMix":43,"openClose":true,"closeShare":0.146,"pad":200}]';;
 three) LG=NBA,NHL,NFL; J='[{"league":"NBA","games":22,"week":30,"finished":20,"players":50,"finOthers":360,"props":112,"propBooks":5,"others":232,"otherMix":43,"openClose":true,"closeShare":0.146,"pad":200},{"league":"NHL","games":16,"week":30,"finished":20,"players":50,"finOthers":200,"props":112,"propBooks":5,"others":232,"otherMix":43,"openClose":true,"closeShare":0.146,"pad":200},{"league":"NFL","games":14,"week":2,"finished":9,"sameDay":true,"players":90,"finOthers":360,"props":112,"propBooks":5,"others":232,"otherMix":43,"openClose":true,"closeShare":0.146,"pad":200}]';;
 four) LG=NBA,MLB,NFL,NHL; N3='"games":22,"finished":20,"players":50,"finOthers":360,"props":112,"propBooks":5,"others":232,"otherMix":43,"openClose":true,"closeShare":0.146,"pad":200'; N1='"games":16,"finished":20,"players":50,"finOthers":360,"props":112,"propBooks":5,"others":232,"otherMix":43,"openClose":true,"closeShare":0.146,"pad":200'
  J='[{"league":"NBA",'$N3'},{"league":"MLB","games":20,"finished":30,"players":50,"finOthers":300,"props":110,"propBooks":4,"others":145,"otherMix":40,"openClose":true,"closeShare":0.039,"pad":200,"finPad":200},{"league":"NFL",'$N1'},{"league":"NHL",'$N1'}]';;
 s3) LG=NBA; J='{"league":"NBA","games":22,"finished":20,"players":50,"finOthers":360,"props":112,"propBooks":5,"others":232,"otherMix":43,"openClose":true,"closeShare":0.146,"pad":200}';;
 nba3) LG=NBA; J='{"league":"NBA","games":22,"week":30,"finished":20,"players":50,"finOthers":360,"props":112,"propBooks":5,"others":232,"otherMix":43,"openClose":true,"closeShare":0.146,"pad":200}';;
esac
[ $2 = slow ] && export DB_DELAY_MS=90 RESULT_DELAY_MS=600 || export DB_DELAY_MS=25 RESULT_DELAY_MS=25
bash reset.sh; K=$4-$1-$2-$3
# LIVE=n: games that started two hours ago and are not final, so the finished-games repoll runs for each league
[ -n "$LIVE" ] && { docker exec -i supabase_db_pf1518 psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 -c "insert into public.events(sport_id,event_name,event_date,status,external_id,metadata) select l,'Synthetic live '||k,current_date,'in_progress','SYN'||l||'L9'||k,jsonb_build_object('starts_at',to_char(now() at time zone 'utc'-interval '2 hours','YYYY-MM-DD\"T\"HH24:MI:SS\".000Z\"')) from unnest(string_to_array('$LG',',')) l, generate_series(1,$LIVE) k" && echo "live games per league: $LIVE" || echo "SEED FAILED"; }
 echo "##### $K"
SLATE=$J MAXMIN=${MAXMIN:-20} POLL_MS=${POLL_MS:-15000} bash run.sh $K $4 $LG $5 "$6" | cut -c1-230
grep -E "phase timings" out/$K/ingestor.log | grep -v results-tel | cut -c1-620
grep -cE "TIMEOUT after" out/$K/ingestor.log | sed 's/^/timeouts=/'
