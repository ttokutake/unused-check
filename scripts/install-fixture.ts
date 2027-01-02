// unused-check:keep オフライン導入試験専用。対象外の6パッケージはメタデータだけを模擬する。
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdirSync,readFileSync,renameSync,writeFileSync} from "node:fs";
import {join,resolve} from "node:path";

const [stage,root]=process.argv.slice(2).map(p=>resolve(p));
function npm(cwd:string,...args:string[]){
  return execFileSync("npm",args,{cwd,encoding:"utf8",shell:process.platform==="win32",
    env:{...process.env,npm_config_update_notifier:"false",npm_config_cache:join(root,"cache"),npm_config_offline:"true",npm_config_ignore_scripts:"true",npm_config_audit:"false",npm_config_fund:"false"}});
}
function pack(dir:string,id:string){
  const [{filename}]=JSON.parse(npm(dir,"pack","--json"));
  renameSync(join(dir,filename),join(root,id+".tgz"));
  return "file:./"+id+".tgz";
}
const manifest=(dir:string)=>JSON.parse(readFileSync(join(stage,dir,"package.json"),"utf8"));
const cli=manifest("cli"),host=manifest("native");
const overrides:Record<string,string>={};
assert.equal(Object.keys(cli.optionalDependencies).length,7);
for(const [name,version] of Object.entries(cli.optionalDependencies)){
  const id=name.slice("@ttokutake/unused-check-".length);
  assert.match(id,/^(?:linux-(?:x64|arm64)-(?:gnu|musl)|win32-(?:x64|arm64)|darwin-arm64)$/);
  const [os,cpu,abi]=id.split("-");
  const dir=join(stage,name===host.name?"native":id);
  if(name!==host.name){
    mkdirSync(dir);
    const libc=abi?[abi==="gnu"?"glibc":abi]:undefined;
    writeFileSync(join(dir,"package.json"),JSON.stringify({private:true,name,version,os:[os],cpu:[cpu],libc}));
  }
  overrides[name]=pack(dir,id);
}
// CLI の公開候補マニフェストは変更せず、利用側だけで取得元をローカルに固定する。
writeFileSync(join(root,"package.json"),JSON.stringify({private:true,overrides,dependencies:{[cli.name]:pack(join(stage,"cli"),"cli")}}),{flag:"wx"});
npm(root,"install");
const lock=JSON.parse(readFileSync(join(root,"package-lock.json"),"utf8"));
for(const name of Object.keys(overrides)){
  assert.equal(lock.packages["node_modules/"+name]?.optional,true,name);
  const installed=join(root,"node_modules",name,"package.json");
  if(name===host.name)assert.deepEqual(JSON.parse(readFileSync(installed,"utf8")),host);
  else assert.throws(()=>readFileSync(installed),{code:"ENOENT"});
}
