// unused-check:keep Independent TypeScript control for the Rust experiment
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { posix, resolve } from "node:path";
import ts from "typescript";

const extensions = [".ts",".tsx",".js",".jsx",".mts",".cts",".mjs",".cjs"];
function run(entries:string[]) {
  const files = new Set(execFileSync("git", ["ls-files","-z","--","src/"],
    {encoding:"utf8",maxBuffer:64*1024*1024}).split("\0").filter(f=>extensions.some(e=>f.endsWith(e))));
  if (!entries.length || entries.some(f=>!files.has(f))) throw Error("expected tracked src/ entry paths");
  const visited=new Set<string>(), edges=new Map<string,Set<string>>(), root=realpathSync(".");
  while(entries.length){
    const file=entries.pop()!;
    if(visited.has(file))continue;
    visited.add(file);
    const path=resolve(root,file);
    if(realpathSync(path)!==path)throw Error("unsafe source path");
    const sf=ts.createSourceFile(file,readFileSync(path,"utf8"),ts.ScriptTarget.Latest,false);
    if((sf as ts.SourceFile & {parseDiagnostics:readonly ts.Diagnostic[]}).parseDiagnostics.length)throw Error("parse failed: "+file);
    const targets=new Set<string>();
    for(const stmt of sf.statements){
      if(!ts.isImportDeclaration(stmt)&&!ts.isExportDeclaration(stmt))continue;
      if(!stmt.moduleSpecifier||!ts.isStringLiteralLike(stmt.moduleSpecifier))continue;
      const spec=stmt.moduleSpecifier.text;
      if(!spec || !/^\.\.?\//.test(spec))continue;
      const base=posix.join(posix.dirname(file),spec);
      const target=[base,...extensions.map(e=>base+e),...extensions.map(e=>base+"/index"+e)].find(p=>files.has(p));
      if(target)targets.add(target);
    }
    edges.set(file,targets);
    entries.push(...targets);
  }
  const unused=[...files].filter(f=>!visited.has(f)).sort();
  const pairs=[...edges.keys()].sort().flatMap(f=>[...edges.get(f)!].sort().map(t=>[f,t]));
  console.log(JSON.stringify({edges:pairs,unused}));
  return Number(unused.length>0);
}
try{process.exitCode=run(process.argv.slice(2));}
catch(error){console.error(error instanceof Error?error.message:String(error));process.exitCode=2;}
