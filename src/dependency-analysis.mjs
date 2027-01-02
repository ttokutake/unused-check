import { readFileSync, realpathSync } from "node:fs";
import { resolve, relative, sep, posix } from "node:path";
import { parse as yaml } from "yaml";
import ts from "typescript";
import {shellCommands} from "./shell.mjs";
import picomatch from "picomatch";

const groups=["dependencies","devDependencies","peerDependencies","optionalDependencies"];
const binProviders={
  "unused-check":["@ttokutake/unused-check"],
  tsc:["typescript"],tsserver:["typescript"],biome:["@biomejs/biome"],
  playwright:["@playwright/test","playwright"],eslint:["eslint"],prettier:["prettier"],
  vite:["vite"],vitest:["vitest"],wrangler:["wrangler"],quint:["@informalsystems/quint"],
  knip:["knip"],tsx:["tsx"],"ts-node":["ts-node"],rollup:["rollup"],esbuild:["esbuild"],
};
const shellBuiltins=new Set(["node","npm","npx","pnpm","git","bash","sh","echo","cd","mkdir","rm","cp","mv","test","true","false","python","python3","pwsh","powershell","curl","java","javac","corepack","sleep","printf","cat","exit","env","set","export"]);

const platformTools=new Set(["gh","jq","sha256sum","cmp","tar","cut","sort","find","grep","sed","awk","head","tail","wc","tr","tee"]);

export function analyzeDependencies(root,graph,imports) {
  root=realpathSync(root);
  const paths=new Set([...Object.keys(graph.used),...graph.unusedSuspects,...Object.keys(graph.ignored??{})]);
  const read=p=>{
    const real=realpathSync(resolve(root,p)),r=relative(root,real);
    if(r===".."||r.startsWith(".."+sep))throw new Error("outside project");
    return readFileSync(real,"utf8");
  };
  const diagnostics=[],manifestPaths=[...paths].filter(p=>p==="package.json"||p.endsWith("/package.json")).sort();
  const manifests=new Map();
  for(const file of manifestPaths){
    try{manifests.set(file,JSON.parse(read(file)));}catch{diagnostics.push({file,reason:"invalid package manifest"});}
  }
  let workspace={};
  if(paths.has("pnpm-workspace.yaml"))try{workspace=yaml(read("pnpm-workspace.yaml"))??{};}catch{diagnostics.push({file:"pnpm-workspace.yaml",reason:"invalid workspace configuration"});}
  const workspacePatterns=Array.isArray(workspace.packages)?workspace.packages:[];
  const memberNames=new Map();
  const catalogs=new Map(Object.entries(workspace.catalogs??{}));
  if(workspace.catalog)catalogs.set("default",workspace.catalog);
  const catalogUses=new Set(), unusedCatalogEntries=[], referencedOptionalPeers=[];
  const inWorkspace=dir=>dir==="." || (workspacePatterns.some(p=>typeof p==="string"&&!p.startsWith("!")&&picomatch.isMatch(dir,p)) &&
    !workspacePatterns.some(p=>typeof p==="string"&&p.startsWith("!")&&picomatch.isMatch(dir,p.slice(1))));
  for(const [file,pkg] of manifests)if(typeof pkg.name==="string"){
    const dir=posix.dirname(file);
    if(inWorkspace(dir))memberNames.set(pkg.name,file);
  }
  const used=new Map(),externalBinaries=[],unlistedBins=[],catalogIssues=[];
  const owner=file=>{
    let dir=posix.dirname(file);
    while(dir!=="."){const p=posix.join(dir,"package.json");if(manifests.has(p))return p;dir=posix.dirname(dir);}
    return "package.json";
  };
  const declared=(manifest,name)=>groups.some(g=>Object.hasOwn(manifests.get(manifest)?.[g]??{},name));
  function mark(manifest,name,evidence){
    if(!manifests.has(manifest))return;
    const k=JSON.stringify([manifest,name]),list=used.get(k)??[];
    list.push(evidence);used.set(k,list);
  }
  for(const [name,refs] of Object.entries(imports.observedDependencies))for(const ref of refs){
    const manifest=owner(ref.file);
    mark(manifest,name,{file:ref.file,line:ref.line,reason:ref.resolver??"module import",specifier:ref.specifier});
    const typePackage="@types/"+name.replace(/^@/,"").replace("/","__");
    if(declared(manifest,typePackage))mark(manifest,typePackage,{file:ref.file,line:ref.line,reason:"types of imported package"});
  }
  for(const [file,specifiers] of Object.entries(graph.localModules??{}))for(const [spec,targets] of Object.entries(specifiers)){
    const name=spec.startsWith("@")?spec.split("/").slice(0,2).join("/"):spec.split("/")[0];
    const packagePath=memberNames.get(name);
    if(!graph.used[file] || !packagePath || owner(file)===packagePath)continue;
    if(!targets.length || targets.some(target=>owner(target)===packagePath))
      mark(owner(file),name,{file,reason:targets.length?"workspace package import":"unresolved workspace import",specifier:spec});
  }
  // npm の lock にある、マニフェストと同じ固定版の直接依存だけを使う。
  const npmBins=new Map();
  const lock=paths.has("npm-shrinkwrap.json")?"npm-shrinkwrap.json":"package-lock.json";
  if(manifests.has("package.json")&&paths.has(lock)){
    const text=read(lock);
    let data;
    try{data=JSON.parse(text);}catch{ /* 解析できなければ bin の根拠にしない。 */ }
    if([2,3].includes(data?.lockfileVersion)){
      for(const group of ["dependencies","devDependencies","optionalDependencies"]){
        for(const [name,spec] of Object.entries(manifests.get("package.json")[group]??{})){
          const entry=data.packages?.["node_modules/"+name];
          if(typeof spec!=="string"||!spec||data.packages?.[""]?.[group]?.[name]!==spec||
            entry?.version!==spec||entry.link===true)continue;
          npmBins.set(name,entry.bin && typeof entry.bin==="object"&&!Array.isArray(entry.bin)?entry.bin:{});
        }
      }
    }
  }
  function binary(manifest,file,bin,{line,runner=false,reason="script binary"}={}){
    if(!bin || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(bin) || shellBuiltins.has(bin))return;
    const rootBin=manifest==="package.json";
    const locked=rootBin?[...npmBins].filter(([,bins])=>typeof bins?.[bin]==="string"&&bins[bin]).map(([name])=>name):[];
    if(locked.length>1)return;
    const providers=Object.hasOwn(binProviders,bin)?binProviders[bin]:[bin];
    const matching=locked.length?locked:providers.filter(name=>{
      if(!declared(manifest,name)||rootBin&&npmBins.has(name))return false;
      if(bin!=="unused-check")return true;
      const pkg=manifests.get(manifest);
      return !declared(manifest,bin)&&groups.some(g=>typeof pkg[g]?.[name]==="string"&&!/[:/@]/.test(pkg[g][name]));
    });
    if(matching.length)for(const name of matching)mark(manifest,name,{file,line,reason,binary:bin});
    else if(!runner && platformTools.has(bin))externalBinaries.push({file,line,binary:bin,reason:"platform tool"});
    else unlistedBins.push({manifest,file,line,binary:bin,possibleProviders:providers});
  }
  for(const {file,line,binary:bin} of imports.observedBinaries??[]){
    binary(owner(file),file,bin,{line,reason:"child process"});
  }
  function command(manifest,file,script){
    if(typeof script!=="string")return;
    for(const words of shellCommands(script)){
      const runner=["pnpm","npm","npx"].includes(words[0])?words.shift():null;
      if(runner){
        if(runner==="pnpm" && (words[0]==="dlx" || words[0]?.startsWith("--package=")))continue;
        if(runner!=="npx" && ["install","ci","run","run-script"].includes(words[0]))continue;
        if(words[0]==="exec")words.shift();
        else if(runner!=="npx" && Object.hasOwn(manifests.get(manifest)?.scripts??{},words[0]))continue;
        if(runner==="npx" && words[0]==="--yes")words.shift();
        if(words[0]==="--")words.shift();
      }
      const raw=words[0];
      const localBin=raw?.match(/(?:^|\/)node_modules\/\.bin\/([\w.-]+)$/)?.[1];
      if(localBin && raw.startsWith("$RUNNER_TEMP/")){
        externalBinaries.push({file,binary:localBin,reason:"runner temporary directory"});
        continue;
      }
      const bin=localBin??raw;
      binary(manifest,file,bin,{runner:!!runner||!!localBin});
      if(bin==="vitest"&&words.some(w=>w.startsWith("--coverage"))&&declared(manifest,"@vitest/coverage-v8"))
        mark(manifest,"@vitest/coverage-v8",{file,reason:"Vitest coverage option"});
    }
  }
  for(const [file,pkg] of manifests){
    for(const script of Object.values(pkg.scripts??{}))command(file,file,script);
    for(const [group,entries] of groups.map(g=>[g,pkg[g]??{}]))for(const [name,version] of Object.entries(entries)){
      if(typeof version!=="string")continue;
      if(version.startsWith("catalog:") && inWorkspace(posix.dirname(file))){
        const namespace=version.slice("catalog:".length)||"default", values=catalogs.get(namespace);
        catalogUses.add(JSON.stringify([namespace,name]));
        if(!Object.hasOwn(values??{},name))catalogIssues.push({file,group,name,reference:version,namespace,reason:"catalog dependency is missing"});
      }
      if(version.startsWith("workspace:")&&!memberNames.has(name)&&!version.startsWith("workspace:../")&&!version.startsWith("workspace:./"))
        catalogIssues.push({file,group,name,reference:version,reason:"workspace package name not found"});
    }
  }
  for(const file of paths){
    if(/^\.github\/workflows\/.+\.ya?ml$/.test(file)&&graph.used[file]){
      try{
        const doc=yaml(read(file));const visit=n=>{
          if(!n||typeof n!=="object")return;
          if(typeof n.run==="string")command("package.json",file,n.run);
          for(const v of Object.values(n))visit(v);
        };visit(doc);
      }catch{diagnostics.push({file,reason:"invalid workflow"});}
    }
    if(/(?:^|\/)tsconfig(?:\.[\w-]+)?\.json$/.test(file)){
      try{
        const parsed=ts.parseConfigFileTextToJson(file,read(file));
        if(parsed.error)throw new Error();
        for(const name of parsed.config?.compilerOptions?.types??[]){
          if(typeof name!=="string")continue;
          const manifest=owner(file),typePackage="@types/"+name.replace(/^@/,"").replace("/","__");
          for(const p of [name,typePackage])if(declared(manifest,p))mark(manifest,p,{file,reason:"TypeScript compilerOptions.types"});
        }
        const ext=parsed.config?.extends;
        for(const v of Array.isArray(ext)?ext:[ext])if(typeof v==="string"&&!v.startsWith(".")&&!v.startsWith("/")){
          const n=v.startsWith("@")?v.split("/").slice(0,2).join("/"):v.split("/")[0];
          if(declared(owner(file),n))mark(owner(file),n,{file,reason:"TypeScript extends"});
        }
      }catch{diagnostics.push({file,reason:"invalid TypeScript configuration"});}
    }
  }
  for(const [namespace,entries] of catalogs){
    if(!entries || typeof entries!=="object" || Array.isArray(entries))continue;
    for(const name of Object.keys(entries))if(!catalogUses.has(JSON.stringify([namespace,name])))
      unusedCatalogEntries.push({file:"pnpm-workspace.yaml",namespace,name});
  }
  const usedDependencies=[],unusedDependencyCandidates=[],unlistedDependencies=[];
  for(const [k,refs] of used){
    const [file,name]=JSON.parse(k);
    if(!declared(file,name)&&name!==manifests.get(file)?.name)unlistedDependencies.push({file,name,refs});
  }
  for(const [file,pkg] of manifests)for(const group of groups)for(const name of Object.keys(pkg[group]??{})){
    const refs=used.get(JSON.stringify([file,name]));
    if(group==="peerDependencies" && pkg.peerDependenciesMeta?.[name]?.optional===true){
      if(refs){
        usedDependencies.push({file,group,name,refs});
        const imports=refs.filter(ref=>ref.specifier);
        if(imports.length)referencedOptionalPeers.push({file,name,refs:imports});
      }
      continue;
    }
    if(refs)usedDependencies.push({file,group,name,refs});
    else unusedDependencyCandidates.push({file,group,name});
  }
  return {unusedCatalogEntries,referencedOptionalPeers,usedDependencies,unusedDependencyCandidates,unlistedDependencies,unlistedBinaryCandidates:unlistedBins,externalBinaries,catalogIssues,diagnostics,workspaceMembers:[...memberNames].map(([name,path])=>({name,path})),coverage:"static imports, recognized script commands, Vitest coverage, tsconfig types/extends, pnpm catalog and workspace declarations; plugin and workspace entry reachability still incomplete"};
}
