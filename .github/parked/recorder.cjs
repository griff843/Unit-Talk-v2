// Stand-in for the API, the database, the providers (4000, 80, 443) and Loki (3100).
const net=require('net'),http=require('http');
http.createServer((q,r)=>{if(q.url!=='/health')console.log('REQUEST http4000 '+q.method+' '+q.url);r.end('{}')}).listen(4000);
let loki=0;http.createServer((q,r)=>{if(loki++===0)console.log('loki push seen');q.resume();r.statusCode=204;r.end()}).listen(3100);
for(const p of [80,443])net.createServer(s=>{console.log('REQUEST tcp'+p);s.destroy()}).listen(p);
console.log('recorder up');
