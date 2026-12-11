const m=require(require("path").resolve(process.argv[2]));const by={};
const out=m.outputs["out/handler.js"];const used=new Set(Object.keys(out.inputs));
for(const [k,v] of Object.entries(m.inputs)){if(!used.has(k))continue;for(const i of v.imports){if(i.external&&/^node:|^(fs|path|os|crypto|url)$/.test(i.path)){(by[i.path]??=new Set()).add(k.replace(/.*packages\/mext\/(dist|src)\//,"mext/").replace(/.*node_modules\//,"nm/")+(i.kind!=="import-statement"?"("+i.kind+")":""))}}}
for(const [p,s] of Object.entries(by).sort())console.log(p+": "+[...s].join(", "))
