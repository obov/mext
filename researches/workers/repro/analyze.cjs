const m=require(require("path").resolve(process.argv[2]));const out=m.outputs[process.argv[4]||"out/handler.js"]||Object.values(m.outputs).find(o=>o.entryPoint);
const ins=Object.entries(out.inputs).map(([k,v])=>[v.bytesInOutput,k]).sort((a,b)=>b[0]-a[0]);
const cls=k=>{if(k.includes("packages/mext/"))return "mext:"+k.replace(/.*packages\/mext\/(dist|src)\//,"");const i=k.lastIndexOf("node_modules/");if(i<0)return k;const r=k.slice(i+13).split("/");return "nm:"+(r[0].startsWith("@")?r[0]+"/"+r[1]:r[0])};
let pk={};for(const [b,k] of ins){let c=cls(k);if(c.startsWith("mext:"))c="mext(all)";pk[c]=(pk[c]||0)+b}
console.log("total bytes",out.bytes);
console.log(Object.entries(pk).sort((a,b)=>b[1]-a[1]).slice(0,20).map(x=>x[1]+"\t"+x[0]).join("\n"));
console.log("--- top mext files");
const mx=ins.filter(x=>x[1].includes("packages/mext/"));
for(const [b,k] of mx.slice(0,+(process.argv[3]||40)))console.log(b+"\t"+cls(k));
console.log("mext files",mx.length);
