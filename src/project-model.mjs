import {posix} from "node:path";
import ts from "typescript";
import {parse as yaml} from "yaml";
import picomatch from "picomatch";

const extensions=[".ts",".tsx",".js",".jsx",".mts",".cts",".mjs",".cjs",".json",".css"];
const safe=p=>p&&!p.startsWith("/")&&p!==".."&&!p.startsWith("../");
const prefixMatch=(pattern,value)=>{
  const at=pattern.indexOf("*");
  if(at<0)return pattern===value?"":null;
  const head=pattern.slice(0,at),tail=pattern.slice(at+1);
  return value.startsWith(head)&&value.endsWith(tail)&&value.length>=head.length+tail.length?value.slice(head.length,value.length-tail.length):null;
};
// 完全一致（null による遮断を含む）を優先し、次に接頭辞、接尾辞の長い順で選ぶ。
export function importKey(imports,spec){
  if(!imports||!spec.startsWith("#"))return;
  if(Object.hasOwn(imports,spec))return spec;
  return Object.keys(imports).filter(key=>key.indexOf("*")>=0&&key.indexOf("*")===key.lastIndexOf("*")&&prefixMatch(key,spec))
    .sort((a,b)=>b.indexOf("*")-a.indexOf("*")||b.length-a.length)[0];
}
// 全分岐がローカルの条件マップだけを診断する。
export function localImportTarget(value,pattern=false,depth=0){
  if(typeof value==="string")return value.startsWith("./")&&(pattern||!value.includes("*"))&&!value.split("/").includes("..");
  if(depth>=16||!value||typeof value!=="object"||Array.isArray(value))return false;
  const entries=Object.entries(value);
  return entries.length>0&&entries.every(([key,target])=>key&&!key.startsWith(".")&&!/^\d+$/.test(key)&&localImportTarget(target,pattern,depth+1));
}
function selectImport(value,mode){
  if(typeof value==="string")return value;
  // 宣言順に探索し、内側の条件が一致しない場合だけ次の条件へ進む。
  for(const [key,target] of Object.entries(value)){
    if(key==="default"||key===mode||(mode==="types"&&key==="import")){
      const selected=selectImport(target,mode);
      if(selected!==undefined)return selected;
    }
  }
}
export function createProjectModel(files,read){
  const packages=new Map(),configs=new Map(),aliases=new Map();
  let rules=[];
  if(files.has("pnpm-workspace.yaml")){
    try{const p=yaml(read("pnpm-workspace.yaml"));rules=Array.isArray(p?.packages)?p.packages.filter(x=>typeof x==="string"):[];}catch{}
  }
  if(files.has("package.json")){
    try{
      const {workspaces}=JSON.parse(read("package.json"));
      if(Array.isArray(workspaces))rules.push(...workspaces.filter(x=>typeof x==="string"));
    }catch{}
  }
  const member=dir=>dir==="."||(rules.some(p=>!p.startsWith("!")&&picomatch.isMatch(dir,p))&&!rules.some(p=>p.startsWith("!")&&picomatch.isMatch(dir,p.slice(1))));
  for(const file of files){
    if(file==="package.json"||file.endsWith("/package.json")){
      const dir=posix.dirname(file);
      if(member(dir))try{packages.set(dir,{file,dir,data:JSON.parse(read(file))});}catch{}
    }
    if(/(?:^|\/)tsconfig(?:\.[\w-]+)?\.json$/.test(file)){
      const r=ts.parseConfigFileTextToJson(file,read(file));
      if(!r.error)configs.set(file,r.config);
    }
  }
  const byName=new Map([...packages.values()].filter(p=>p.data.name).map(p=>[p.data.name,p]));
  const containingPackage=file=>[...packages.values()].sort((a,b)=>b.dir.length-a.dir.length).find(p=>p.dir==="."||file.startsWith(p.dir+"/"));
  function matchPath(base){
    base=posix.normalize(base);
    if(!safe(base))return null;
    for(const file of [base,base.replace(/\.js$/,".ts"),...extensions.flatMap(e=>[base+e,posix.join(base,"index"+e)])])if(files.has(file))return file;
    return null;
  }
  // Resolve simple config paths without importing or executing configuration.
  function readPaths(file,seen=new Set()){
    if(seen.has(file))return [];seen.add(file);
    const cfg=configs.get(file);if(!cfg)return [];
    const inherited=[];
    for(const v of Array.isArray(cfg.extends)?cfg.extends:[cfg.extends])if(typeof v==="string"&&v.startsWith(".")){
      const from=posix.normalize(posix.join(posix.dirname(file),v));
      for(const f of [from,from+".json",posix.join(from,"tsconfig.json")])if(configs.has(f))inherited.push(...readPaths(f,seen));
    }
    const base=posix.join(posix.dirname(file),cfg.compilerOptions?.baseUrl??".");
    return [...Object.entries(cfg.compilerOptions?.paths??{}).map(([pattern,targets])=>({pattern,targets:Array.isArray(targets)?targets:[],base})),...inherited];
  }
  for(const pkg of packages.values()){
    const config=posix.join(pkg.dir,"tsconfig.json");
    aliases.set(pkg.dir,readPaths(config));
  }
  function exportTargets(v,match=""){
    if(typeof v==="string")return [v.replaceAll("*",match)];
    if(Array.isArray(v))return v.flatMap(x=>exportTargets(x,match));
    if(v&&typeof v==="object")return Object.values(v).flatMap(x=>exportTargets(x,match));
    return [];
  }
  function packageTarget(pkg,subpath){
    const data=pkg.data;
    if(data.exports){
      const exported=data.exports;
      if(typeof exported==="object"&&!Array.isArray(exported)&&Object.keys(exported).some(k=>k.startsWith("."))){
        // Exact keys, including null exclusions, win over patterns regardless of order.
        const keys=Object.keys(exported).filter(k=>k.includes("*")).sort((a,b)=>
          b.indexOf("*")-a.indexOf("*") || b.length-a.length);
        if(Object.hasOwn(exported,subpath))keys.unshift(subpath);
        for(const pattern of keys){
          const value=exported[pattern];
          const match=prefixMatch(pattern,subpath);
          if(match!==null)return exportTargets(value,match).map(x=>matchPath(posix.join(pkg.dir,x))).filter(Boolean);
        }
        return [];
      }
      if(subpath===".")return exportTargets(exported).map(x=>matchPath(posix.join(pkg.dir,x))).filter(Boolean);
      return [];
    }
    if(subpath!==".")return [matchPath(posix.join(pkg.dir,subpath.slice(2)))].filter(Boolean);
    return [data.module,data.main,data.types,"index.js","index.ts"].filter(x=>typeof x==="string").map(x=>matchPath(posix.join(pkg.dir,x))).filter(Boolean);
  }
  function workspacePackage(spec){
    if(spec.startsWith(".")||spec.startsWith("/"))return;
    const name=spec.startsWith("@")?spec.split("/").slice(0,2).join("/"):spec.split("/")[0];
    return byName.get(name);
  }
  function resolveModule(file,spec,mode="import"){
    const pkg=containingPackage(file);
    if(spec.startsWith("."))return [matchPath(posix.join(posix.dirname(file),spec))].filter(Boolean);
    if(spec.startsWith("/"))return [matchPath(posix.join(pkg?.dir??".",spec.slice(1)))].filter(Boolean);
    for(const {pattern,targets,base} of aliases.get(pkg?.dir??".")??[]){
      const match=prefixMatch(pattern,spec);
      if(match!==null){
        const results=targets.filter(t=>typeof t==="string").map(t=>matchPath(posix.join(base,t.replaceAll("*",match)))).filter(Boolean);
        if(results.length)return results;
      }
    }
    const key=importKey(pkg?.data.imports,spec);
    if(key){
      const target=pkg.data.imports[key];
      if(!localImportTarget(target,key.includes("*")))return [];
      const selected=selectImport(target,mode);
      const match=prefixMatch(key,spec);
      if(!selected||match.split("/").some(x=>x==="."||x===".."||x==="node_modules")||/[\\%*]/.test(match))return [];
      const path=selected.replaceAll("*",()=>match);
      if(path.split("/").some(x=>x===".."||x==="node_modules"))return [];
      return [matchPath(posix.join(pkg.dir,path))].filter(Boolean);
    }
    const dep=workspacePackage(spec);
    if(dep){
      const name=dep.data.name;
      const sub=spec.length===name.length?".":"."+spec.slice(name.length);
      return packageTarget(dep,sub);
    }
    return [];
  }
  return {packages,containingPackage,resolveModule,packageTarget,workspacePackage};
}
