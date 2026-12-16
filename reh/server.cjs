// Fake SGO (HTTPS 443) plus a fixed-delay proxy to the local database API (HTTP 8000). Synthetic data only.
const fs=require('fs'),http=require('http'),https=require('https');
const SLATES=[].concat(JSON.parse(process.env.SLATE));let C=SLATES[0];let DELAY=+(process.env.DB_DELAY_MS||0),RDELAY=+(process.env.RESULT_DELAY_MS||DELAY);
// /tmp/delay ("90 600") changes both delays while running, for the slow part after a fast fill
setInterval(()=>{try{const[a,b]=require('fs').readFileSync('/tmp/delay','utf8').trim().split(' ').map(Number);if(a!==DELAY||b!==RDELAY){DELAY=a;RDELAY=b;console.log(new Date().toISOString()+' delays now '+a+' '+b)}}catch{}},500).unref();
const UP=process.env.DB_HOST;
const PATS={NFL:['passing_yards','rushing_yards','receiving_yards','receiving_receptions'],NHL:['points','assists','shots_onGoal','blocks'],NBA:['points','rebounds','assists','threePointersMade'],MLB:['batting_hits','batting_totalBases','batting_homeRuns','batting_RBI']};let PAT=PATS[C.league];
const OTHER=['steals','blocks','turnovers','fouls','minutes','fieldGoalsMade','fieldGoalsAttempted','freeThrowsMade','twoPointersMade','offRebounds','defRebounds','dunks'];
const BOOKS=['draftkings','fanduel','bet365','bovada','fanatics','betmgm','pinnacle'];
let NP=C.players||28;let pad=C.pad||0;const link=b=>`https://sportsbook.${b}.example/deep/link/`+'x'.repeat(pad);
let seq=0;
function odd(id,stat,ent,per,bt,side,line,books,o){
  const e={oddID:id,opposingOddID:id.replace(/(over|under|home|away)$/,s=>({over:'under',under:'over',home:'away',away:'home'})[s]),marketName:`Synthetic ${stat} ${per} ${bt}`,statID:stat,statEntityID:ent,periodID:per,betTypeID:bt,sideID:side,started:o.fin,ended:o.fin,cancelled:false,bookOddsAvailable:true,fairOddsAvailable:true,fairOdds:'-104',bookOdds:'-110',fairOverUnder:String(line),bookOverUnder:String(line),openFairOdds:'-101',openBookOdds:'-108',openFairOverUnder:String(line),openBookOverUnder:String(line),scoringSupported:true,byBookmaker:{}};
  if(/_\d+_/.test(ent))e.playerID=ent;
  if(o.fin)e.score=ent==='home'?110:ent==='away'?104:ent==='all'?214:line+1;
  books.forEach((b,i)=>{const x={odds:String(-105-i-(seq++%9)),overUnder:String(line),lastUpdatedAt:'2026-12-15T18:00:00.000Z',available:true,deeplink:link(b)};
    if(bt==='sp'){x.spread=side==='home'?'-2.5':'2.5';delete x.overUnder;}
    if(o.oc){x.openOdds='-115';x.openOverUnder=String(line);if(o.close(i)){x.closeOdds='-112';x.closeOverUnder=String(line);}}
    e.byBookmaker[b]=x;});
  return e;
}
function event(n,start,fin,week){
  const id=`SYN${C.league}${week?'W':fin?'F':'U'}${String(n).padStart(3,'0')}`,players={},pid=[];
  for(let i=0;i<NP;i++){const p=`SYN_P${week?n%15:n}X${i}_1_${C.league}`;pid.push(p);players[p]={playerID:p,name:`Syn P${n}x${i}`,firstName:'Syn',lastName:`P${n}x${i}`,teamID:`SYN_T${(2*n+(i%2))%30}_${C.league}`,photo:'https://img.example/x.png'};}
  const team=k=>({teamID:`SYN_T${k%30}_${C.league}`,names:{long:`Synthetic Team ${k%30}`,medium:`Team ${k%30}`,short:`S${k%30}`,location:`City ${k%30}`},colors:{primary:'#000000'}});
  const mk=(oc,only)=>{const odds={};let m=0,c=0;const add=(stat,ent,per,bt,sides,line,nb,o)=>{const bs=Array.from({length:nb},(_,i)=>BOOKS[(m+i)%7]);m++;for(const s of sides){const en=ent==='home'?s:ent,k=`${stat}-${en}-${per}-${bt}-${s}`;odds[k]=odd(k,stat,en,per,bt,s,line,bs,o);}};
    const ou=['over','under'];
    for(let i=0;i<C.props;i++){const doClose=(i/C.props)<C.closeShare;add(PAT[i%4],pid[Math.floor(i/4)%NP],'game','ou',ou,10.5+(i%7),C.propBooks,{fin,oc,close:()=>doClose});}
    if(!only){add('points','all','game','ou',ou,212.5,5,{fin});add('points','home','game','ml',['home','away'],0,5,{fin});add('points','home','game','sp',['home','away'],0,5,{fin});
      for(let i=0;i<(fin&&C.finOthers||C.others)-3;i++)add(OTHER[i%12],pid[(i+Math.floor(i/12))%NP],'game','ou',ou,5.5+(i%5),i%100<C.otherMix?3:2,{fin});}
    return odds;};
  const base={eventID:id,sportID:{MLB:'BASEBALL',NFL:'FOOTBALL',NHL:'HOCKEY'}[C.league]||'BASKETBALL',leagueID:C.league,type:'match',teams:{home:team(2*n),away:team(2*n+1)},status:{started:fin,completed:fin,cancelled:false,ended:fin,live:false,delayed:false,finalized:fin,oddsAvailable:!fin,startsAt:start},info:{venue:{name:'Synthetic Arena'}},players};
  if(fin){const g={};for(const p of pid)g[p]=Object.fromEntries([...PAT,...OTHER].map((s,i)=>[s,i+3]));g.home={points:110};g.away={points:104};base.results={game:g};}
  // The rest of the week: team markets only, about the 170 to 230 rows a game June's NBA showed
  const weekOdds=()=>{const odds={};let m=0;const add=(ent,per,bt,sides,line)=>{const bs=Array.from({length:5},(_,i)=>BOOKS[(m+i)%7]);m++;for(const s of sides){const en=ent==='home'&&bt!=='ou'?s:ent,k=`points-${en}-${per}-${bt}-${s}`;odds[k]=odd(k,'points',en,per,bt,s,line,bs,{fin:false});}};
    for(const per of C.league==='NHL'?['game','reg','1p','2p','3p']:['game','1h','2h','1q','2q','3q','4q']){for(const e of['all','home','away'])add(e,per,'ou',['over','under'],e==='all'?50.5:25.5);add('home',per,'ml',['home','away'],0);add('home',per,'sp',['home','away'],0);}return odds;};
  const ser=o=>JSON.stringify({...base,odds:o});
  return week?{lg:C.league,id,start:Date.parse(start),fin,full:ser(weekOdds()),prop:ser({})}:{lg:C.league,id,start:Date.parse(start),fin,full:ser(mk(false,false)),prop:fin||!C.openClose?(fin?null:ser(mk(false,true))):ser(mk(true,true))};
}
const KA=s=>{s.keepAliveTimeout=600000;s.headersTimeout=610000;return s;};
const now=Date.now(),H=36e5,ev=[];
for(const one of SLATES){C=one;PAT=PATS[C.league];NP=C.players||28;pad=C.pad||0;
for(let i=0;i<C.games;i++)ev.push(event(i,new Date(now+(i<(C.far||0)?30:6+(i%5)*.5+(C.near||C.sameDay?0:i>=15?24:0))*H).toISOString(),false));
for(let i=0;i<(C.week||0);i++)ev.push(event(i,new Date(now+(60+i*100/C.week)*H).toISOString(),false,true));
pad=C.finPad??pad;
for(let i=0;i<C.finished;i++)ev.push(event(100+i,new Date(now-(8+i*36/C.finished)*H).toISOString(),true));
}
const st={req:0,byKind:{},bytes:0};const log=s=>console.log(new Date().toISOString(),s);
log(`slate upcomingMB=${(ev.filter(e=>!e.fin).reduce((a,e)=>a+e.full.length+(e.prop||'').length,0)/1e6).toFixed(1)} finishedMB=${(ev.filter(e=>e.fin).reduce((a,e)=>a+e.full.length,0)/1e6).toFixed(1)}`);
KA(https.createServer({key:fs.readFileSync('/certs/srv.key'),cert:fs.readFileSync('/certs/srv.crt')},(q,r)=>{
  const u=new URL(q.url,'https://api.sportsgameodds.com'),p=u.searchParams;st.req++;r.setHeader('content-type','application/json');
  if(u.pathname.includes('account/usage')){log('usage');return r.end(JSON.stringify({success:true,data:{rateLimits:Object.fromEntries(['per-minute','per-hour','per-day','per-month'].map(w=>[w,{'current-requests':1,'max-requests':1e6,'current-entities':1,'max-entities':1e7}]))}}));}
  if(!u.pathname.endsWith('/events')){log('404 '+u.pathname);r.statusCode=404;return r.end('{}');}
  const lg=p.get('leagueID');if(!SLATES.some(s=>s.league===lg)){r.statusCode=404;return r.end('{"data":[]}');}
  const fin=p.get('finalized')==='true',ids=p.get('eventID')?.split(','),a=Date.parse(p.get('startsAfter')||0),b=Date.parse(p.get('startsBefore')||'2099-01-01');
  let l=ev.filter(e=>e.lg===lg&&e.fin===fin&&(!ids||ids.includes(e.id))&&e.start>=a&&e.start<=b);
  const lim=+(p.get('limit')||10),off=+(p.get('cursor')||0),pg=l.slice(off,off+lim),prop=!!p.get('oddID'),more=off+lim<l.length;
  const body=`{"success":true,"data":[${pg.map(e=>prop?e.prop:e.full).join(',')}]${more?`,"nextCursor":"${off+lim}"`:''}}`;st.bytes+=body.length;
  log(`events ${SLATES.length>1?lg+' ':''}${ids&&fin?'repoll-':''}${fin?'results':prop?'props':'lines'} n=${pg.length} off=${off} lim=${lim} MB=${(body.length/1e6).toFixed(2)}`);r.end(body);
})).listen(443);
let inflight=0,total=0;KA(http.createServer({maxHeaderSize:262144},(q,r)=>{total++;setTimeout(()=>{const x=http.request({host:UP,port:3000,path:q.url.replace(/^\/rest\/v1/,''),method:q.method,headers:q.headers},y=>{if(q.method==='GET'&&/provider_offer_history\?/.test(q.url)&&/idempotency_key/.test(q.url)&&/snapshot_at.asc/.test(decodeURIComponent(q.url)))log('readback '+(y.headers['content-range']||'?'));r.writeHead(y.statusCode,y.headers);y.pipe(r);});x.on('error',e=>{r.statusCode=502;r.end(String(e));});q.pipe(x);},q.method==='POST'&&/game_results/.test(q.url)?RDELAY:DELAY);})).listen(8000);
http.createServer((q,r)=>{log('api-stub '+q.method+' '+q.url);q.resume();r.setHeader('content-type','application/json');r.end('{"ok":true,"attempted":0,"graded":0}');}).listen(4000);
setInterval(()=>log(`db-requests=${total}`),60000);log('ready');
