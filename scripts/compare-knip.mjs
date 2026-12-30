import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { analyze } from "../src/graph.mjs";
import { analyzeImports } from "../src/js-analysis.mjs";
import { analyzeExports } from "../src/export-analysis.mjs";
import { analyzeDependencies } from "../src/dependency-analysis.mjs";
import { analyzeMembers } from "../src/member-analysis.mjs";
function bin() {
  let p=dirname(fileURLToPath(import.meta.resolve("knip")));
  while(true){
    const f=join(p,"package.json");
    if(existsSync(f)){const pkg=JSON.parse(readFileSync(f,"utf8"));if(pkg.name==="knip"&&pkg.bin?.knip)return resolve(p,pkg.bin.knip);}
    const parent=dirname(p);if(parent===p) throw Error("reference CLI not found"); p=parent;
  }
}
const root=resolve(process.argv[2]??".");
const args=[bin(),"--reporter","json",...process.argv.slice(3)];
if(args.some(x=>x==="--fix"||x.startsWith("--fix=")||x==="--fix-type"))throw Error("Reference comparison never modifies files.");
const reference=spawnSync(process.execPath,args,{cwd:root,encoding:"utf8"});
if(reference.status!==0&&reference.status!==1)throw Error("Knip reference failed: "+reference.stderr);
const current=analyze(root);
const modules=analyzeImports(root,current);
console.log(JSON.stringify({knip:JSON.parse(reference.stdout),ours:{assets:current,modules,members:analyzeMembers(root,current),exports:analyzeExports(root,current),dependencies:analyzeDependencies(root,current,modules)}},null,2));
