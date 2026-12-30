import { readFileSync, realpathSync } from "node:fs";
import { resolve, relative, sep, posix } from "node:path";
import { parse as yaml } from "yaml";
import ts from "typescript";
import picomatch from "picomatch";

const groups=["dependencies","devDependencies","peerDependencies","optionalDependencies"];
const binProviders={
  tsc:["typescript"],tsserver:["typescript"],biome:["@biomejs/biome"],
  playwright:["@playwright/test","playwright"],eslint:["eslint"],prettier:["prettier"],
  vite:["vite"],vitest:["vitest"],wrangler:["wrangler"],quint:["@informalsystems/quint"],
  knip:["knip"],tsx:["tsx"],"ts-node":["ts-node"],rollup:["rollup"],esbuild:["esbuild"],
};
const shellBuiltins=new Set(["node","npm","npx","pnpm","git","bash","sh","echo","cd","mkdir","rm","cp","mv","test","true","false","python","python3","pwsh","powershell","curl","java","javac","corepack","sleep","printf","cat","exit","env","set","export"]);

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
  for(const [file,pkg] of manifests)if(typeof pkg.name==="string"){
    const dir=posix.dirname(file);
    if(file==="package.json"||workspacePatterns.some(p=>typeof p==="string"&&!p.startsWith("!")&&picomatch.isMatch(dir,p))&&!workspacePatterns.some(p=>typeof p==="string"&&p.startsWith("!")&&picomatch.isMatch(dir,p.slice(1))))memberNames.set(pkg.name,file);
  }
  const used=new Map(),unlistedBins=[],catalogIssues=[];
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
    mark(manifest,name,{file:ref.file,line:ref.line,reason:"module import"});
    const typePackage="@types/"+name.replace(/^@/,"").replace("/","__");
    if(declared(manifest,typePackage))mark(manifest,typePackage,{file:ref.file,line:ref.line,reason:"types of imported package"});
  }
  for(const [file,specifiers] of Object.entries(graph.localModules??{}))for(const [spec,targets] of Object.entries(specifiers)){
    const name=spec.startsWith("@")?spec.split("/").slice(0,2).join("/"):spec.split("/")[0];
    const packagePath=memberNames.get(name);
    if(packagePath&&targets.some(target=>owner(target)===packagePath)&&owner(file)!==packagePath)mark(owner(file),name,{file,reason:"workspace package import",specifier:spec});
  }
  function command(manifest,file,script){
    if(typeof script!=="string")return;
    // Parse only obvious command segments; unknown tool wrappers stay a
    // coverage limitation, rather than evaluating shell or package code.
    for(const segment of script.split(/&&|\|\||[;\n|]/)){
      const words=segment.match(/"[^"]*"|'[^']*'|[^\s]+/g)??[];
      while(words[0]&&/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]))words.shift();
      if(words[0]==="pnpm"||words[0]==="npm"||words[0]==="npx"){
        const runner=words.shift();
        if(runner!=="npx"&&words[0]==="install")continue;
        if(words[0]==="exec"||words[0]==="dlx")words.shift();
        else if(words[0]==="run"||words[0] in (manifests.get(manifest)?.scripts??{}))continue;
        if(runner==="npx"&&words[0]==="--yes")words.shift();
      }
      const raw=words[0]?.replace(/^["']|["']$/g,"");
      const localBin=raw?.match(/(?:^|\/)node_modules\/\.bin\/([\w.-]+)$/)?.[1];
      const bin=localBin??raw;
      if(!bin||bin.startsWith("-")||bin.includes("/")||bin.includes("$")||shellBuiltins.has(bin))continue;
      const providers=binProviders[bin]??[bin],matching=providers.filter(n=>declared(manifest,n));
      if(matching.length)for(const name of matching)mark(manifest,name,{file,reason:"script binary",binary:bin});
      else unlistedBins.push({manifest,file,binary:bin,possibleProviders:providers});
      if(bin==="vitest"&&words.some(w=>w.startsWith("--coverage"))&&declared(manifest,"@vitest/coverage-v8"))
        mark(manifest,"@vitest/coverage-v8",{file,reason:"Vitest coverage option"});
    }
  }
  for(const [file,pkg] of manifests){
    for(const script of Object.values(pkg.scripts??{}))command(file,file,script);
    for(const [group,entries] of groups.map(g=>[g,pkg[g]??{}]))for(const [name,version] of Object.entries(entries)){
      if(typeof version!=="string")continue;
      if(version.startsWith("catalog:")){
        const catalogName=version.slice("catalog:".length),values=catalogName?workspace.catalogs?.[catalogName]:workspace.catalog;
        if(!Object.hasOwn(values??{},name))catalogIssues.push({file,group,name,reference:version,reason:"catalog dependency is missing"});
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
  const usedDependencies=[],unusedDependencyCandidates=[],unlistedDependencies=[];
  for(const [k,refs] of used){
    const [file,name]=JSON.parse(k);
    if(!declared(file,name)&&name!==manifests.get(file)?.name)unlistedDependencies.push({file,name,refs});
  }
  for(const [file,pkg] of manifests)for(const group of groups)for(const name of Object.keys(pkg[group]??{})){
    const refs=used.get(JSON.stringify([file,name]));
    if(refs)usedDependencies.push({file,group,name,refs});
    else unusedDependencyCandidates.push({file,group,name});
  }
  return {usedDependencies,unusedDependencyCandidates,unlistedDependencies,unlistedBinaryCandidates:unlistedBins,catalogIssues,diagnostics,workspaceMembers:[...memberNames].map(([name,path])=>({name,path})),coverage:"static imports, recognized script commands, Vitest coverage, tsconfig types/extends, pnpm catalog and workspace declarations; plugin and workspace entry reachability still incomplete"};
}
