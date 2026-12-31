import { existsSync, readFileSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve, relative, isAbsolute, sep, posix } from "node:path";
import { isBuiltin } from "node:module";
import ts from "typescript";
import {staticPaths} from "./static-paths.mjs";

// 相対 import の解決中に追跡外の package.json や生成物を読まない。
export function trackedHost(root,graph) {
  const allowed=new Set(Object.keys(graph.used).map(file=>resolve(root,file)));
  return {
    fileExists:file=>allowed.has(resolve(file)),
    readFile:file=>allowed.has(resolve(file))?readFileSync(file,"utf8"):undefined
  };
}

function gitIgnored(root,imports){
  const paths=new Map();
  for(const item of imports){
    const {file,specifier}=item;
    if(!/^\.\.?\//.test(specifier)||/[\\:\0]/.test(specifier))continue;
    const path=posix.join(posix.dirname(file),specifier.split(/[?#]/)[0]);
    if(path===".."||path.startsWith("../")||path===".")continue;
    paths.set(item,path);
  }
  if(!paths.size)return new Set();
  const input=[...new Set(paths.values())].join("\0")+"\0";
  const result=spawnSync("git",["check-ignore","-z","--stdin"],{cwd:root,input,encoding:"utf8"});
  if(result.status!==0)return new Set();
  const matches=new Set(result.stdout.split("\0"));
  return new Set([...paths].filter(([,path])=>matches.has(path)).map(([item])=>item));
}

// First independent TypeScript/JavaScript analysis slice. Results are evidence,
// not yet parity with Knip. Workspace, tool plugins, CommonJS and exported
// symbol fidelity are deliberately qualified until individually tested.
export function analyzeImports(root, graph) {
  root=realpathSync(root);
  const pkgPath=resolve(root,"package.json");
  const pkg=existsSync(pkgPath)?JSON.parse(readFileSync(pkgPath,"utf8")):{};
  const packageFiles=Object.keys(graph.used).filter(p=>p==="package.json"||p.endsWith("/package.json")).sort((a,b)=>b.length-a.length);
  const localPackages=new Map(packageFiles.map(file=>[file,JSON.parse(readFileSync(resolve(root,file),"utf8"))]));
  function manifestFor(file){
    const entry=packageFiles.find(p=>p==="package.json"||file.startsWith(p.slice(0,-"package.json".length)));
    return localPackages.get(entry)??pkg;
  }
  const declared=manifest=>new Set(["dependencies","devDependencies","peerDependencies","optionalDependencies"].flatMap(k=>Object.keys(manifest[k]??{})));
  const configFile=ts.findConfigFile(root,ts.sys.fileExists,"tsconfig.json");
  let options={allowJs:true,moduleResolution:ts.ModuleResolutionKind.Bundler,module:ts.ModuleKind.ESNext};
  if(configFile&&relative(root,configFile)!==".."&&!relative(root,configFile).startsWith(".."+sep)) {
    const r=ts.readConfigFile(configFile,ts.sys.readFile);
    if(!r.error) options={...options,...ts.parseJsonConfigFileContent(r.config,ts.sys,root).options};
  }
  const external=new Map(), observedBinaries=[], unlisted=[], unresolved=[], unknown=[], graphEdges=new Map();
  const known=new Set(Object.keys(graph.used));
  const tracked=trackedHost(root,graph);
  const src=[...known].filter(p=>/\.(?:[cm]?[jt]sx?)$/i.test(p));
  const asset=/\.(?:css|png|jpe?g|svg|ico|webp|avif|gif|woff2?|json|pdf|webmanifest|mp4|webm|wasm)(?:[?#]|$)/i;
  const pkgName=s=>s.startsWith("@")?s.split("/").slice(0,2).join("/"):s.split("/")[0];
  const rel=s=>relative(root,s).split(sep).join("/");
  const str=n=>n&&ts.isStringLiteralLike(n)?n.text:null;
  for(const file of src){
    const f=resolve(root,file),manifest=manifestFor(file),allowed=declared(manifest);
    const sf=ts.createSourceFile(f,readFileSync(f,"utf8"),ts.ScriptTarget.Latest,true);
    const edges=new Set();graphEdges.set(file,edges);
    const paths=staticPaths(sf);
    const hasChildProcess=sf.text.includes("child_process");
    function add(spec,node,typeOnly=false,resolver){
      if(isBuiltin(spec)||/^(?:data:|https?:|virtual:|cloudflare:)/.test(spec))return;
      const line=sf.getLineAndCharacterOfPosition(node.getStart(sf)).line+1;
      const mapped=graph.localModules?.[file]?.[spec];
      if(mapped?.length===0){
        unresolved.push({file,line,specifier:spec});
        return;
      }
      if(mapped?.length){
        if(!typeOnly)for(const path of mapped)if(known.has(path)&&/\.(?:[cm]?[jt]sx?)$/.test(path))edges.add(path);
        return;
      }
      const resolved=ts.resolveModuleName(spec,f,options,spec.startsWith(".")?tracked:ts.sys).resolvedModule;
      if(resolved){
        const path=rel(resolved.resolvedFileName);
        if(!isAbsolute(path)&&path!==".."&&!path.startsWith("../")&&!path.includes("node_modules/")){
          if(!typeOnly&&known.has(path)&&/\.(?:[cm]?[jt]sx?)$/.test(path))edges.add(path);
          return;
        }
      }
      if(spec.startsWith(".")||spec.startsWith("/")||spec.startsWith("#")){
        // Vite leaves explicitly annotated public URLs for the browser. Keep
        // untracked targets in the asset graph, not as a second TS failure.
        const runtimeUrl=spec.startsWith("/") && ts.isCallExpression(node) &&
          node.expression.kind===ts.SyntaxKind.ImportKeyword &&
          graph.unresolved?.some(u=>u.file===file && u.line===line && u.target===spec) &&
          /\/\*\s*@vite-ignore\s*\*\//.test(sf.text.slice(node.arguments[0].getFullStart(),node.arguments[0].getStart(sf)));
        if(!resolved&&!asset.test(spec)&&!runtimeUrl)unresolved.push({file,line,specifier:spec});
        return;
      }
      const p=pkgName(spec);
      if(p===manifest.name)return;
      if(!external.has(p))external.set(p,[]);
      external.get(p).push({file,line,specifier:spec,resolver});
      if(!allowed.has(p))unlisted.push({file,line,dependency:p});
    }
    function visit(n){
      if(hasChildProcess && ts.isCallExpression(n) && ts.isIdentifier(n.expression) && str(n.arguments[0])){
        const d=paths.declaration(n.expression);
        if(d && ts.isImportSpecifier(d) && ["execFile","execFileSync","spawn","spawnSync"].includes((d.propertyName??d.name).text) &&
           ["child_process","node:child_process"].includes(ts.findAncestor(d,ts.isImportDeclaration)?.moduleSpecifier.text)){
          observedBinaries.push({file,line:sf.getLineAndCharacterOfPosition(n.getStart(sf)).line+1,binary:str(n.arguments[0])});
        }
      }
      if(ts.isImportDeclaration(n)||ts.isExportDeclaration(n)){
        const spec=str(n.moduleSpecifier);
        const clause=n.importClause;
        const list=clause?.namedBindings??n.exportClause;
        const inlineTypes=!clause?.name && list?.elements?.length && list.elements.every(e=>e.isTypeOnly);
        if(spec!==null)add(spec,n,Boolean(n.isTypeOnly||clause?.isTypeOnly||inlineTypes));
      }else if(ts.isCallExpression(n)&&(n.expression.kind===ts.SyntaxKind.ImportKeyword||["require","import.meta.resolve"].includes(n.expression.getText(sf))||
        (ts.isPropertyAccessExpression(n.expression)&&n.expression.name.text==="resolve"&&
          (n.expression.expression.getText(sf)==="require"||
          (ts.isCallExpression(n.expression.expression)&&n.expression.expression.expression.getText(sf)==="createRequire"))))){
        const spec=str(paths.unwrap(n.arguments[0]));
        const resolutionOnly=ts.isPropertyAccessExpression(n.expression);
        if(spec!==null)add(spec,n,resolutionOnly,resolutionOnly?"module resolution":undefined);
        else unknown.push({file,reason:"dynamic module specifier"});
      }
      ts.forEachChild(n,visit);
    }
    visit(sf);
  }
  // Tarjan SCC: runtime import cycles are represented as sets of files, not
  // mistaken for reference roots. Type-only edges were excluded above.
  let count=0;const index=new Map(),low=new Map(),stack=[],active=new Set(),cycles=[];
  function connect(v){
    index.set(v,count);low.set(v,count++);stack.push(v);active.add(v);
    for(const w of graphEdges.get(v)??[]){
      if(!index.has(w)){connect(w);low.set(v,Math.min(low.get(v),low.get(w)));}
      else if(active.has(w))low.set(v,Math.min(low.get(v),index.get(w)));
    }
    if(low.get(v)===index.get(v)){
      const group=[];let w;do{w=stack.pop();active.delete(w);group.push(w);}while(w!==v);
      if(group.length>1||graphEdges.get(v)?.has(v))cycles.push(group.sort());
    }
  }
  for(const v of graphEdges.keys())if(!index.has(v))connect(v);
  const ignored=gitIgnored(root,unresolved);
  return {gitIgnoredImports:[...ignored],observedBinaries,observedDependencies:Object.fromEntries(external),unlistedImportCandidates:unlisted,unresolvedImportCandidates:unresolved.filter(item=>!ignored.has(item)),runtimeCycles:cycles,unknown,coverage:"static reachable source imports only; package scripts, plugin consumers, workspace/catalog dependencies and exported-symbol rules not yet parity"};
}
