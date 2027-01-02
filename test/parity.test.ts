import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync,mkdirSync,writeFileSync,rmSync } from "node:fs";
import { dirname,join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync,spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {nativeBinary} from "../scripts/native.ts";
import type {Result as Native} from "../prototype/reports.ts";
// Knip と Rust 版が返す JSON のうち、ここで比較する項目だけを扱う。
type Named={name:string};
type IssueKey="files"|"exports"|"types"|"nsExports"|"nsTypes"|"enumMembers"|"namespaceMembers"|
  "dependencies"|"devDependencies"|"binaries"|"catalog"|"catalogReferences"|"optionalPeerDependencies"|"unlisted"|"unresolved"|"subpaths";
type KnipIssue={file:string;duplicates:Named[][];cycles:Named[][]} & Record<IssueKey,(Named & {namespace?:string})[]>;
type Comparison={
  knip:{issues:KnipIssue[]};
  native:Native;
};
function nativeNames(native:Native,category:IssueKey){
  return (native.modules.issues[category]??[]).map(x=>x.name).sort();
}
function compare(files:Record<string,string>,args:string[]=[]) {
  const root=mkdtempSync(join(tmpdir(),"unused-check-parity-"));
  try {
    for(const [name,value] of Object.entries(files)){
      const path=join(root,name);
      mkdirSync(dirname(path),{recursive:true});
      writeFileSync(path,value);
    }
    execFileSync("git",["init","-q",root]);
    execFileSync("git",["-C",root,"add","."]);
    const comparator=fileURLToPath(new URL("../scripts/compare-knip.ts",import.meta.url));
    const result:Comparison=JSON.parse(execFileSync(process.execPath,[comparator,root,...args],{encoding:"utf8"}));
    const {native}=result;
    // 除外のない比較用プロジェクトでは、ファイル限定の判定も同じ集合になる。
    const scoped=spawnSync(nativeBinary,["--files"],{cwd:root,encoding:"utf8"});
    assert.equal(scoped.status,native.unused.length?1:0,scoped.stderr||scoped.stdout);
    const report:{findings:{file:string}[]}=JSON.parse(scoped.stdout);
    assert.deepEqual(report.findings.map(x=>x.file).sort(),[...native.unused].sort());
    return result;
  } finally {rmSync(root,{recursive:true,force:true});}
}

test("independent checker agrees with Knip for core unused file/export/dependency fixture",()=>{
  const {knip,native}=compare({
    "package.json":JSON.stringify({name:"parity-fixture",private:true,type:"module",dependencies:{"left-pad":"1.3.0","is-number":"7.0.0"},scripts:{start:"node src/main.js"}}),
    "knip.json":'{"entry":["src/main.js"],"project":["src/**/*.js"]}',
    "src/main.js":'import {live} from "./lib.js"; import "is-number"; console.log(live);',
    "src/lib.js":"export const live=1; export const dead=2;",
    "src/orphan.js":"export const orphan=0;"
  });
  const flatten=(category:IssueKey)=>knip.issues.flatMap(issue=>issue[category].map(x=>[issue.file,x.name].join(":"))).sort();
  assert.deepEqual(flatten("files"),["src/orphan.js:src/orphan.js"]);
  assert.deepEqual(flatten("exports"),["src/lib.js:dead"]);
  assert.deepEqual(flatten("dependencies"),["package.json:left-pad"]);
  assert.deepEqual(native.unused,["src/orphan.js"]);
  assert.deepEqual(native.staticImports.unusedDependencyCandidates.dependencies,["left-pad"]);
  assert.deepEqual(nativeNames(native,"exports"),["dead"]);
});

test("Vite alias and equivalent Knip paths agree on live and orphan modules",()=>{
  const {knip,native}=compare({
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
  assert.deepEqual(knip.issues.flatMap(i=>i.exports.map(e=>e.name)),["unused"]);
  assert.deepEqual(native.unused,["src/orphan.js","static/orphan.png"]);
  assert.deepEqual(native.staticImports.unlisted,[]);
  assert.deepEqual(nativeNames(native,"exports"),["unused"]);
});

test("Knip Vite and Playwright plugins retain HTML and configured test entries",()=>{
  const {knip,native}=compare({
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
  assert.deepEqual(native.unused,expected);
});

test("Knip comparison includes local-only exports, dev dependencies and child process binaries",()=>{
  const {knip,native}=compare({
    "package.json":JSON.stringify({name:"tools-fixture",private:true,type:"module",
      scripts:{build:"node build.js"},devDependencies:{"unused-tool":"1.0.0","live-lib":"1.0.0"}}),
    "knip.json":JSON.stringify({entry:["build.js"],project:["**/*.js"]}),
    "build.js":'import {execFileSync} from "node:child_process"; import {live} from "./lib.js"; import "live-lib"; execFileSync("missing-tool",[]); live();',
    "lib.js":'export function helper(){}\nexport function live(){helper()}'
  });
  const names=(category:IssueKey)=>knip.issues.flatMap(item=>item[category].map(x=>x.name)).sort();
  assert.deepEqual(names("exports"),["helper"]);
  assert.deepEqual(names("devDependencies"),["unused-tool"]);
  assert.deepEqual(names("binaries"),["missing-tool"]);
  assert.deepEqual(native.staticImports.unusedDependencyCandidates.devDependencies,names("devDependencies"));
  assert.deepEqual(nativeNames(native,"binaries"),names("binaries"));
  assert.deepEqual(nativeNames(native,"exports"),names("exports"));
});

test("Knip comparison covers enum members directly imported through a workspace",()=>{
  const {knip,native}=compare({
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
  assert.deepEqual(knip.issues.flatMap(i=>i.exports.map(x=>x.name)),["dead"]);
  assert.deepEqual(knip.issues.flatMap(i=>i.enumMembers.map(x=>x.name)),["Blue"]);
  assert.deepEqual(native.unused,[]);
  assert.deepEqual(nativeNames(native,"enumMembers"),["Blue"]);
  assert.deepEqual(nativeNames(native,"exports"),["dead"]);
});

test("SVG components distinguish unused exports from orphan files in both tools",()=>{
  const {knip,native}=compare({
    "package.json":JSON.stringify({private:true,scripts:{start:"tsx src/main.tsx"}}),
    "knip.json":'{"entry":["src/main.tsx"],"project":["src/**/*.tsx"]}',
    "src/main.tsx":'import {Live} from "./icons"; console.log(<Live/>);',
    "src/icons.tsx":'export const Live=()=> <svg/>; export const Dead=()=> <svg/>;',
    "src/Orphan.tsx":'export default function Orphan(){return <svg/>;}'
  });
  assert.deepEqual(knip.issues.filter(i=>i.files.length).map(i=>i.file),["src/Orphan.tsx"]);
  assert.deepEqual(knip.issues.flatMap(i=>i.exports.map(e=>e.name)),["Dead"]);
  assert.deepEqual(native.unused,["src/Orphan.tsx"]);
  assert.deepEqual(nativeNames(native,"exports"),["Dead"]);
});

test("pnpm catalogs, optional peer imports and missing references agree with Knip",()=>{
  const {knip,native}=compare({
    "package.json":JSON.stringify({name:"probe",private:true,type:"module",scripts:{start:"node index.js"},
      dependencies:{alpha:"catalog:",beta:"catalog:next",missing:"catalog:next"},
      peerDependencies:{opt:"*",req:"*",spare:"*"},peerDependenciesMeta:{opt:{optional:true},spare:{optional:true}}}),
    "pnpm-workspace.yaml":"catalog:\n  alpha: '1'\n  gamma: '2'\ncatalogs:\n  next:\n    beta: '1'\n    delta: '2'\n",
    "index.js":'import "opt";import "req";import "alpha";import "beta";import "missing";import "not-declared";import "./broken.js";'
  });
  function check(key:IssueKey,actual:string[],expected:string[]){
    const names=knip.issues.flatMap(i=>i[key].map(x=>x.namespace?x.namespace+"/"+x.name:x.name)).sort();
    assert.deepEqual(names,expected);
    assert.deepEqual(actual.sort(),expected);
  }
  assert.deepEqual(native.staticImports.unusedDependencyCandidates.dependencies,[]);
  check("optionalPeerDependencies",native.staticImports.optionalPeerDependencies,["opt"]);
  check("unlisted",native.staticImports.unlisted,["not-declared"]);
  check("unresolved",native.staticImports.unresolved.map(([,path])=>path),["./broken.js"]);
  check("catalog",native.catalogs.catalog,["default/gamma","next/delta"]);
  check("catalogReferences",native.catalogs.catalogReferences,["next/missing"]);
});

test("exact package imports distinguish an unused subpath from a used target",()=>{
  const {knip,native}=compare({
    "package.json":JSON.stringify({name:"probe",private:true,type:"module",scripts:{start:"node index.js"},
      imports:{"#live":"./live.js","#unused":"./used.js"}}),
    "index.js":'import "#live"; import "./used.js";',"live.js":"export {};","used.js":"export {};"
  });
  assert.deepEqual(knip.issues.flatMap(i=>i.subpaths.map(x=>x.name)),["#unused"]);
  assert.deepEqual(native.staticImports.subpaths,["#unused"]);
  assert.deepEqual(native.unused,[]);
  assert.deepEqual(native.staticImports.unresolved,[]);
});

test("named types and namespace members match Knip on direct imports",()=>{
  const {knip,native}=compare({
    "package.json":JSON.stringify({name:"types",private:true,scripts:{start:"tsx main.ts"}}),
    "knip.json":'{"entry":["main.ts"],"project":["*.ts"]}',
    "main.ts":'import {Helpers,type Used} from "./lib"; const n:Used=Helpers.live();console.log(n);',
    "lib.ts":'export type Used=number; export interface Spare { n:number } export namespace Helpers {export function live(){return 1} export function dead(){return 2}}'
  });
  assert.deepEqual(knip.issues.flatMap(i=>i.types.map(x=>x.name)),["Spare"]);
  assert.deepEqual(knip.issues.flatMap(i=>i.namespaceMembers.map(x=>x.name)),["dead"]);
  assert.deepEqual(nativeNames(native,"types"),["Spare"]);
  assert.deepEqual(nativeNames(native,"namespaceMembers"),["dead"]);
  assert.deepEqual(nativeNames(native,"exports"),[]);
});

test("namespace arguments separate values and types from ordinary findings",()=>{
  const {knip,native}=compare({
    "package.json":'{"private":true,"scripts":{"start":"tsx main.ts"}}',
    "knip.json":'{"entry":["main.ts"],"project":["*.ts"]}',
    "main.ts":'import * as lib from "./lib"; console.log(lib);',
    "lib.ts":"export const value=1; export type Shape=number;"
  },["--include","nsExports,nsTypes,exports,types"]);
  for(const [key,expected] of [["nsExports",["value"]],["nsTypes",["Shape"]]] as const){
    assert.deepEqual(knip.issues.flatMap(i=>i[key].map(x=>x.name)),expected);
  }
  assert.deepEqual(nativeNames(native,"nsExports"),["value"]);
  assert.deepEqual(nativeNames(native,"nsTypes"),["Shape"]);
  assert.deepEqual(nativeNames(native,"exports"),[]);
  assert.deepEqual(nativeNames(native,"types"),[]);
});

test("duplicate default symbols and runtime cycles exclude inline type-only edges",()=>{
  const {knip,native}=compare({
    "package.json":'{"private":true,"scripts":{"start":"tsx main.ts"}}',
    "knip.json":'{"entry":["main.ts"],"project":["*.ts"]}',
    "main.ts":'import "./a";import "./c";import "./dup";',
    "a.ts":'import "./b";',"b.ts":'import "./a";',
    "c.ts":'import {type U} from "./d"; export const c:U=1;',
    "d.ts":'import "./c";export type U=number;',
    "dup.ts":'export const f=1;export default f; const x=2; export {x,x as y};'
  },["--include","duplicates,cycles"]);
  assert.deepEqual(knip.issues.flatMap(i=>i.duplicates.map(group=>group.map(x=>x.name))),[["f","default"]]);
  assert.deepEqual(knip.issues.flatMap(i=>i.cycles.map(group=>group.map(x=>x.name).sort())),[["a.ts","b.ts"]]);
  assert.deepEqual(native.modules.cycles,[["a.ts","b.ts"]]);
  assert.deepEqual(native.modules.issues.duplicates,[{file:"dup.ts",names:["f","default"]}]);
});

test("条件付き imports は参照したキーと同じファイルを指す未使用キーを区別する",()=>{
  const {knip,native}=compare({
    "package.json":JSON.stringify({name:"probe",private:true,type:"module",scripts:{start:"node index.js"},
      imports:{"#live":{import:"./live.js",default:"./fallback.js"},"#unused":{import:"./live.js",default:"./fallback.js"}}}),
    "index.js":'import "#live";',"live.js":"export {};","fallback.js":"export {};"
  });
  assert.deepEqual(knip.issues.flatMap(i=>i.subpaths.map(x=>x.name)),["#unused"]);
  assert.deepEqual(native.staticImports.subpaths,["#unused"]);
  assert.deepEqual(native.unused,["fallback.js"]);
  assert.deepEqual(native.staticImports.unresolved,[]);
});

test("imports のワイルドカードで参照先と使われないキーを比較する",()=>{
  const {knip,native}=compare({
    "package.json":JSON.stringify({name:"probe",private:true,type:"module",scripts:{start:"node index.js"},
      imports:{"#lib/*":"./src/*.js","#dead/*":"./src/*.js"}}),
    "index.js":'import "#lib/util";',"src/util.js":"export {};","src/spare.js":"export {};"
  });
  assert.deepEqual(knip.issues.flatMap(i=>i.subpaths.map(x=>x.name)),["#dead/*"]);
  assert.deepEqual(native.staticImports.subpaths,["#dead/*"]);
  assert.deepEqual(native.unused,["src/spare.js"]);
  assert.deepEqual(native.staticImports.unresolved,[]);
});
