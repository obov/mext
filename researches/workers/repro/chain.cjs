// BFS from entry, print shortest import chain to modules matching pattern
const m=require(require("path").resolve(process.argv[2]));const pat=new RegExp(process.argv[3]);
const ins=m.inputs;const entry=Object.keys(ins).find(k=>k.endsWith(".mext/handler.js"))||Object.keys(ins).find(k=>k.includes(process.argv[4]||"handler"));
const short=k=>k.replace(/.*packages\/mext\/(dist|src)\//,"mext/").replace(/.*node_modules\//,"nm/");
const prev={[entry]:null};const q=[entry];
while(q.length){const c=q.shift();for(const i of (ins[c]?.imports||[])){if(i.external||i.path in prev)continue;prev[i.path]=[c,i.kind];q.push(i.path)}}
for(const k of Object.keys(prev).filter(k=>pat.test(k))){const ch=[];let c=k;while(c){ch.unshift(short(c)+(prev[c]&&prev[c][1]!=="import-statement"?`(${prev[c][1]})`:""));c=prev[c]&&prev[c][0]}console.log(ch.join(" -> "))}
