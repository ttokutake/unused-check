import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync,mkdirSync,writeFileSync,rmSync } from "node:fs";
import { dirname,join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync,spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
function nativeNames(native,category){
  return (native.modules.issues[category]??[]).map(x=>x.name).sort();
}
function compare(files,args=[]) {
  const root=mkdtempSync(join(tmpdir(),"unused-check-parity-"));
  try {
    for(const [name,value] of Object.entries(files)){
      const path=join(root,name);
      mkdirSync(dirname(path),{recursive:true});
      writeFileSync(path,value);
    }
    execFileSync("git",["init","-q",root]);
    execFileSync("git",["-C",root,"add","."]);
    const comparator=fileURLToPath(new URL("../scripts/compare-knip.mjs",import.meta.url));
    const result=JSON.parse(execFileSync(process.execPath,[comparator,root,...args],{encoding:"utf8"}));
    if(process.env.UNUSED_CHECK_NATIVE_PARITY==="1"){
      const target=process.env.CARGO_TARGET_DIR??fileURLToPath(new URL("../prototype/target",import.meta.url));
      const binary=join(target,process.env.UNUSED_CHECK_RELEASE==="1"?"release":"debug","unused-check-probe"+(process.platform==="win32"?".exe":""));
      const probe=spawnSync(binary,["--project"],{cwd:root,encoding:"utf8"});
      assert.ok([0,1].includes(probe.status),probe.stderr||probe.error?.message);
      result.native=JSON.parse(probe.stdout);
      // 除外のない比較用プロジェクトでは、ファイル限定の判定も同じ集合になる。
      const scoped=spawnSync(binary,["--files"],{cwd:root,encoding:"utf8"});
      assert.equal(scoped.status,result.native.unused.length?1:0,scoped.stderr||scoped.stdout);
      const report=JSON.parse(scoped.stdout);
      assert.deepEqual(report.findings.map(x=>x.file).sort(),[...result.native.unused].sort());
    }
    return result;
  } finally {rmSync(root,{recursive:true,force:true});}
}

test("independent checker agrees with Knip for core unused file/export/dependency fixture",()=>{
  const {knip,ours,native}=compare({
    "package.json":JSON.stringify({name:"parity-fixture",private:true,type:"module",dependencies:{"left-pad":"1.3.0","is-number":"7.0.0"},scripts:{start:"node src/main.js"}}),
    "knip.json":'{"entry":["src/main.js"],"project":["src/**/*.js"]}',
    "src/main.js":'import {live} from "./lib.js"; import "is-number"; console.log(live);',
    "src/lib.js":"export const live=1; export const dead=2;",
    "src/orphan.js":"export const orphan=0;"
  });
  const flatten=category=>knip.issues.flatMap(issue=>issue[category].map(x=>[issue.file,x.name].join(":"))).sort();
  assert.deepEqual(ours.assets.unusedSuspects.map(x=>x+":"+x).sort(),flatten("files"));
  assert.deepEqual(ours.exports.unusedExports.map(x=>[x.file,x.name].join(":")).sort(),flatten("exports"));
  assert.deepEqual(ours.dependencies.unusedDependencyCandidates.filter(x=>x.group==="dependencies").map(x=>[x.file,x.name].join(":")).sort(),flatten("dependencies"));
  if(native){
    assert.deepEqual(native.unused,ours.assets.unusedSuspects);
    assert.deepEqual(native.staticImports.unusedDependencyCandidates.dependencies,["left-pad"]);
    assert.deepEqual(nativeNames(native,"exports"),["dead"]);
  }
});

test("Vite alias and equivalent Knip paths agree on live and orphan modules",()=>{
  const {knip,ours,native}=compare({
    "package.json":JSON.stringify({name:"alias-fixture",private:true,type:"module",scripts:{start:"node src/main.js"}}),
    "knip.json":JSON.stringify({entry:["src/main.js"],project:["src/**/*.js"],paths:{"@/*":["./src/*"]}}),
    "vite.config.js":'import path from "node:path"; export default {resolve:{alias:{"@":path.resolve("src")}},publicDir:"static"};',
    "src/main.js":'import {live} from "@/lib.js"; console.log(live);',
    "src/lib.js":"export const live=1; export const unused=2;",
    "src/orphan.js":"export const orphan=0;",
    "index.html":'<img src="/live.png">',
    "static/live.png":"", "static/orphan.png":""
  });
  assert.deepEqual(knip.issues.filter(i=>i.files.length).map(i=>i.file),["src/orphan.js"]);
  assert.deepEqual(ours.assets.unusedSuspects,["src/orphan.js","static/orphan.png"]);
  assert.deepEqual(knip.issues.flatMap(i=>i.exports.map(e=>e.name)),["unused"]);
  assert.deepEqual(ours.exports.unusedExports.map(e=>e.name),["unused"]);
  if(native){
    assert.deepEqual(native.unused,ours.assets.unusedSuspects);
    assert.deepEqual(native.staticImports.unlisted,[]);
    assert.deepEqual(nativeNames(native,"exports"),["unused"]);
  }
});

test("Knip Vite and Playwright plugins retain HTML and configured test entries",()=>{
  const {knip,ours,native}=compare({
    "package.json":JSON.stringify({private:true,type:"module",
      scripts:{build:"vite build",test:"playwright test"},
      devDependencies:{vite:"*", "@playwright/test":"*"}}),
    "vite.config.js":"export default {};",
    "playwright.config.js":'export default {testDir:"./e2e"};',
    "index.html":'<script type="module" src="/src/entry.js"></script>',
    "src/entry.js":'import "./live.js";',
    "src/live.js":"export const live=1;",
    "e2e/page.spec.js":'import "./helper.js";',
    "e2e/helper.js":"export const helper=1;",
    "src/orphan.js":"export const missing=0;",
    "outside/orphan.spec.js":"export const test=0;"
  });
  const expected=["outside/orphan.spec.js","src/orphan.js"];
  assert.deepEqual(knip.issues.filter(i=>i.files.length).map(i=>i.file).sort(),expected);
  assert.deepEqual(ours.assets.unusedSuspects,expected);
  if(native){
    assert.deepEqual(native.unused,expected);
  }
});

test("Knip comparison includes local-only exports, dev dependencies and child process binaries",()=>{
  const {knip,ours,native}=compare({
    "package.json":JSON.stringify({name:"tools-fixture",private:true,type:"module",
      scripts:{build:"node build.js"},devDependencies:{"unused-tool":"1.0.0","live-lib":"1.0.0"}}),
    "knip.json":JSON.stringify({entry:["build.js"],project:["**/*.js"]}),
    "build.js":'import {execFileSync} from "node:child_process"; import {live} from "./lib.js"; import "live-lib"; execFileSync("missing-tool",[]); live();',
    "lib.js":'export function helper(){}\nexport function live(){helper()}'
  });
  const names=category=>knip.issues.flatMap(item=>item[category].map(x=>x.name)).sort();
  assert.deepEqual(names("exports"),["helper"]);
  assert.deepEqual(ours.exports.unusedExports.map(x=>x.name),names("exports"));
  assert.deepEqual(ours.exports.unusedExports[0].localCallLines,[2]);
  assert.deepEqual(names("devDependencies"),["unused-tool"]);
  assert.deepEqual(ours.dependencies.unusedDependencyCandidates.map(x=>x.name),names("devDependencies"));
  assert.deepEqual(names("binaries"),["missing-tool"]);
  assert.deepEqual(ours.dependencies.unlistedBinaryCandidates.map(x=>x.binary),names("binaries"));
  if(native){
    assert.deepEqual(native.staticImports.unusedDependencyCandidates.devDependencies,names("devDependencies"));
    assert.deepEqual(nativeNames(native,"binaries"),names("binaries"));
    assert.deepEqual(nativeNames(native,"exports"),names("exports"));
  }
});

test("Knip comparison covers enum members directly imported through a workspace",()=>{
  const {knip,ours,native}=compare({
    "package.json":JSON.stringify({name:"workspace-root",private:true,workspaces:["packages/*"],
      scripts:{start:"node main.ts"},dependencies:{colors:"workspace:*"}}),
    "pnpm-workspace.yaml":"packages:\n  - packages/*\n",
    "knip.json":JSON.stringify({workspaces:{".":{entry:["main.ts"],project:["main.ts"]},
      "packages/*":{entry:["index.ts"],project:["**/*.ts"]}}}),
    "main.ts":'import {paint} from "colors"; paint();',
    "packages/colors/package.json":JSON.stringify({name:"colors",private:true,exports:"./index.ts"}),
    "packages/colors/index.ts":'import {Color} from "./color"; export function paint(){return Color.Red}',
    "packages/colors/color.ts":'export enum Color{Red,Blue} export const dead=42;'
  });
  assert.deepEqual(ours.members.enumMembers.map(x=>x.name),["Blue"]);
  assert.deepEqual(ours.exports.unusedExports.map(x=>x.name),["dead"]);
  assert.deepEqual(knip.issues.flatMap(i=>i.exports.map(x=>x.name)),["dead"]);
  assert.deepEqual(knip.issues.flatMap(i=>i.enumMembers.map(x=>x.name)),["Blue"]);
  if(native){
    assert.deepEqual(native.unused,[]);
    assert.deepEqual(nativeNames(native,"enumMembers"),["Blue"]);
    assert.deepEqual(nativeNames(native,"exports"),["dead"]);
  }
});

test("SVG components distinguish unused exports from orphan files in both tools",()=>{
  const {knip,ours,native}=compare({
    "package.json":JSON.stringify({private:true,scripts:{start:"tsx src/main.tsx"}}),
    "knip.json":'{"entry":["src/main.tsx"],"project":["src/**/*.tsx"]}',
    "src/main.tsx":'import {Live} from "./icons"; console.log(<Live/>);',
    "src/icons.tsx":'export const Live=()=> <svg/>; export const Dead=()=> <svg/>;',
    "src/Orphan.tsx":'export default function Orphan(){return <svg/>;}'
  });
  assert.deepEqual(knip.issues.filter(i=>i.files.length).map(i=>i.file),["src/Orphan.tsx"]);
  assert.deepEqual(ours.assets.unusedSuspects,["src/Orphan.tsx"]);
  assert.deepEqual(knip.issues.flatMap(i=>i.exports.map(e=>e.name)),["Dead"]);
  assert.deepEqual(ours.exports.unusedExports.map(e=>e.name),["Dead"]);
  if(native){
    assert.deepEqual(native.unused,ours.assets.unusedSuspects);
    assert.deepEqual(nativeNames(native,"exports"),["Dead"]);
  }
});

test("pnpm catalogs, optional peer imports and missing references agree with Knip",()=>{
  const {knip,ours,native}=compare({
    "package.json":JSON.stringify({name:"probe",private:true,type:"module",scripts:{start:"node index.js"},
      dependencies:{alpha:"catalog:",beta:"catalog:next",missing:"catalog:next"},
      peerDependencies:{opt:"*",req:"*",spare:"*"},peerDependenciesMeta:{opt:{optional:true},spare:{optional:true}}}),
    "pnpm-workspace.yaml":"catalog:\n  alpha: '1'\n  gamma: '2'\ncatalogs:\n  next:\n    beta: '1'\n    delta: '2'\n",
    "index.js":'import "opt";import "req";import "alpha";import "beta";import "missing";import "not-declared";import "./broken.js";'
  });
  function check(key,actual,expected){
    const names=knip.issues.flatMap(i=>i[key].map(x=>x.namespace?x.namespace+"/"+x.name:x.name)).sort();
    assert.deepEqual(names,expected);
    assert.deepEqual(actual.sort(),expected);
  }
  const d=ours.dependencies;
  check("catalog",d.unusedCatalogEntries.map(x=>x.namespace+"/"+x.name),["default/gamma","next/delta"]);
  check("catalogReferences",d.catalogIssues.map(x=>x.namespace+"/"+x.name),["next/missing"]);
  check("optionalPeerDependencies",d.referencedOptionalPeers.map(x=>x.name),["opt"]);
  check("unlisted",d.unlistedDependencies.map(x=>x.name),["not-declared"]);
  check("unresolved",ours.modules.unresolvedImportCandidates.map(x=>x.specifier),["./broken.js"]);
  assert.deepEqual(d.unusedDependencyCandidates,[]);
  if(native){
    check("optionalPeerDependencies",native.staticImports.optionalPeerDependencies,["opt"]);
    check("unlisted",native.staticImports.unlisted,["not-declared"]);
    check("unresolved",native.staticImports.unresolved.map(([,path])=>path),["./broken.js"]);
    check("catalog",native.catalogs.catalog,["default/gamma","next/delta"]);
    check("catalogReferences",native.catalogs.catalogReferences,["next/missing"]);
  }
});

test("exact package imports distinguish an unused subpath from a used target",()=>{
  const {knip,ours,native}=compare({
    "package.json":JSON.stringify({name:"probe",private:true,type:"module",scripts:{start:"node index.js"},
      imports:{"#live":"./live.js","#unused":"./used.js"}}),
    "index.js":'import "#live"; import "./used.js";',"live.js":"export {};","used.js":"export {};"
  });
  assert.deepEqual(knip.issues.flatMap(i=>i.subpaths.map(x=>x.name)),["#unused"]);
  assert.deepEqual(ours.assets.unusedSubpaths.map(x=>x.name),["#unused"]);
  assert.deepEqual(ours.assets.unusedSuspects,[]);
  assert.deepEqual(ours.modules.unresolvedImportCandidates,[]);
  if(native){
    assert.deepEqual(native.staticImports.subpaths,["#unused"]);
    assert.deepEqual(native.unused,[]);
    assert.deepEqual(native.staticImports.unresolved,[]);
  }
});

test("named types and namespace members match Knip on direct imports",()=>{
  const {knip,ours,native}=compare({
    "package.json":JSON.stringify({name:"types",private:true,scripts:{start:"tsx main.ts"}}),
    "knip.json":'{"entry":["main.ts"],"project":["*.ts"]}',
    "main.ts":'import {Helpers,type Used} from "./lib"; const n:Used=Helpers.live();console.log(n);',
    "lib.ts":'export type Used=number; export interface Spare { n:number } export namespace Helpers {export function live(){return 1} export function dead(){return 2}}'
  });
  assert.deepEqual(knip.issues.flatMap(i=>i.types.map(x=>x.name)),["Spare"]);
  assert.deepEqual(ours.exports.unusedTypes.map(x=>x.name),["Spare"]);
  assert.deepEqual(knip.issues.flatMap(i=>i.namespaceMembers.map(x=>x.name)),["dead"]);
  assert.deepEqual(ours.members.namespaceMembers.map(x=>x.name),["dead"]);
  if(native){
    assert.deepEqual(nativeNames(native,"types"),["Spare"]);
    assert.deepEqual(nativeNames(native,"namespaceMembers"),["dead"]);
    assert.deepEqual(nativeNames(native,"exports"),[]);
  }
});

test("namespace arguments separate values and types from ordinary findings",()=>{
  const {knip,ours,native}=compare({
    "package.json":'{"private":true,"scripts":{"start":"tsx main.ts"}}',
    "knip.json":'{"entry":["main.ts"],"project":["*.ts"]}',
    "main.ts":'import * as lib from "./lib"; console.log(lib);',
    "lib.ts":"export const value=1; export type Shape=number;"
  },["--include","nsExports,nsTypes,exports,types"]);
  for(const [key,expected] of [["nsExports",["value"]],["nsTypes",["Shape"]]]){
    assert.deepEqual(knip.issues.flatMap(i=>i[key].map(x=>x.name)),expected);
    assert.deepEqual(ours.exports[key].map(x=>x.name),expected);
    assert.deepEqual(ours.exports[key][0].refs,[{file:"main.ts",line:1,namespace:"lib"}]);
  }
  assert.deepEqual(ours.exports.unusedExports,[]);
  assert.deepEqual(ours.exports.unusedTypes,[]);
  if(native){
    assert.deepEqual(nativeNames(native,"nsExports"),["value"]);
    assert.deepEqual(nativeNames(native,"nsTypes"),["Shape"]);
    assert.deepEqual(nativeNames(native,"exports"),[]);
    assert.deepEqual(nativeNames(native,"types"),[]);
  }
});

test("duplicate default symbols and runtime cycles exclude inline type-only edges",()=>{
  const {knip,ours,native}=compare({
    "package.json":'{"private":true,"scripts":{"start":"tsx main.ts"}}',
    "knip.json":'{"entry":["main.ts"],"project":["*.ts"]}',
    "main.ts":'import "./a";import "./c";import "./dup";',
    "a.ts":'import "./b";',"b.ts":'import "./a";',
    "c.ts":'import {type U} from "./d"; export const c:U=1;',
    "d.ts":'import "./c";export type U=number;',
    "dup.ts":'export const f=1;export default f; const x=2; export {x,x as y};'
  },["--include","duplicates,cycles"]);
  assert.deepEqual(knip.issues.flatMap(i=>i.duplicates.map(group=>group.map(x=>x.name))),[["f","default"]]);
  assert.deepEqual(ours.exports.duplicateAliases.map(x=>x.names),[["f","default"]]);
  assert.deepEqual(knip.issues.flatMap(i=>i.cycles.map(group=>group.map(x=>x.name).sort())),[["a.ts","b.ts"]]);
  assert.deepEqual(ours.modules.runtimeCycles,[["a.ts","b.ts"]]);
  if(native){
    assert.deepEqual(native.modules.cycles,ours.modules.runtimeCycles);
    assert.deepEqual(native.modules.issues.duplicates,[{file:"dup.ts",names:["f","default"]}]);
  }
});

test("条件付き imports は参照したキーと同じファイルを指す未使用キーを区別する",()=>{
  const {knip,ours,native}=compare({
    "package.json":JSON.stringify({name:"probe",private:true,type:"module",scripts:{start:"node index.js"},
      imports:{"#live":{import:"./live.js",default:"./fallback.js"},"#unused":{import:"./live.js",default:"./fallback.js"}}}),
    "index.js":'import "#live";',"live.js":"export {};","fallback.js":"export {};"
  });
  assert.deepEqual(knip.issues.flatMap(i=>i.subpaths.map(x=>x.name)),["#unused"]);
  assert.deepEqual(ours.assets.unusedSubpaths.map(x=>x.name),["#unused"]);
  assert.deepEqual(ours.assets.unusedSuspects,["fallback.js"]);
  assert.deepEqual(ours.modules.unresolvedImportCandidates,[]);
  if(native){
    assert.deepEqual(native.staticImports.subpaths,["#unused"]);
    assert.deepEqual(native.unused,["fallback.js"]);
    assert.deepEqual(native.staticImports.unresolved,[]);
  }
});

test("imports のワイルドカードで参照先と使われないキーを比較する",()=>{
  const {knip,ours,native}=compare({
    "package.json":JSON.stringify({name:"probe",private:true,type:"module",scripts:{start:"node index.js"},
      imports:{"#lib/*":"./src/*.js","#dead/*":"./src/*.js"}}),
    "index.js":'import "#lib/util";',"src/util.js":"export {};","src/spare.js":"export {};"
  });
  assert.deepEqual(knip.issues.flatMap(i=>i.subpaths.map(x=>x.name)),["#dead/*"]);
  assert.deepEqual(ours.assets.unusedSubpaths.map(x=>x.name),["#dead/*"]);
  assert.deepEqual(ours.assets.unusedSuspects,["src/spare.js"]);
  assert.deepEqual(ours.modules.unresolvedImportCandidates,[]);
  if(native){
    assert.deepEqual(native.staticImports.subpaths,["#dead/*"]);
    assert.deepEqual(native.unused,["src/spare.js"]);
    assert.deepEqual(native.staticImports.unresolved,[]);
  }
});
