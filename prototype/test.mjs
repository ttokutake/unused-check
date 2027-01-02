// unused-check:keep Native probe test entry in CI
import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import {linkSync,chmodSync,copyFileSync,mkdirSync,mkdtempSync,writeFileSync,renameSync,rmSync,symlinkSync,utimesSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {delimiter,dirname,join,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import test from "node:test";

const here=dirname(fileURLToPath(import.meta.url));
const localEnv={...process.env,CI:undefined,GITHUB_ACTIONS:undefined};
const native=resolve(process.env.CARGO_TARGET_DIR??join(here,"target"),process.env.UNUSED_CHECK_RELEASE==="1"?"release":"debug",
  "unused-check-probe"+(process.platform==="win32"?".exe":""));

test("native CLI, staged launcher and TypeScript control return identical graphs and statuses",t=>{
  const root=mkdtempSync(join(tmpdir(),"probe test "));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const cwd=join(root,"project"), stage=join(root,"stage");
  mkdirSync(join(cwd,"src","lib"),{recursive:true});
  mkdirSync(stage);
  const put=(name,text)=>writeFileSync(join(cwd,"src",name),text);
  put("app.tsx",'import "./lib"; import type {T} from "./types"; const a:T=<div/>;');
  put("lib/index.ts",'export {v} from "../dep";');
  put("dep.ts",'export const v=1;import "./app";');
  put("types.ts","export type T=unknown;");
  put("unused.ts",'import "./app";');
  put("untracked.ts","export {};");
  execFileSync("git",["init","-q"],{cwd});
  execFileSync("git",["add","src/app.tsx","src/lib","src/dep.ts","src/types.ts","src/unused.ts"],{cwd});
  execFileSync(process.execPath,[join(here,"stage.mjs"),native,stage,join(here,"Cargo.toml")]);
  const manifest=JSON.parse(readFileSync(join(stage,"native","package.json"),"utf8"));
  const dest=join(stage,"cli","node_modules",manifest.name);
  mkdirSync(dirname(dest),{recursive:true});
  const launcher=join(stage,"cli","launcher.cjs");
  assert.equal(spawnSync(process.execPath,[launcher,"src/app.tsx"],{cwd}).status,2);
  renameSync(join(stage,"native"),dest);
  function check(entry,status,expected){
    for(const [command,...args] of [[native],[process.execPath,launcher],[process.execPath,join(here,"reference.mjs")]]){
      const result=spawnSync(command,[...args,entry],{cwd,encoding:"utf8"});
      assert.equal(result.status,status,result.stderr||result.error?.message);
      if(expected)assert.deepEqual(JSON.parse(result.stdout),expected);
    }
  }
  const edges=[["src/app.tsx","src/lib/index.ts"],["src/app.tsx","src/types.ts"],
    ["src/dep.ts","src/app.tsx"],["src/lib/index.ts","src/dep.ts"]];
  check("src/app.tsx",1,{edges,unused:["src/unused.ts"]});
  put("types.ts",'import "./unused";export type T=unknown;');
  check("src/app.tsx",0,{edges:[...edges,["src/types.ts","src/unused.ts"],["src/unused.ts","src/app.tsx"]],unused:[]});
  check("src/untracked.ts",2);
  put("types.ts","export const = ;");
  check("src/app.tsx",2);
});

function project(t){
  const cwd=mkdtempSync(join(tmpdir(),"probe project "));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  execFileSync("git",["init","-q"],{cwd});
  function put(file,text=""){
    mkdirSync(dirname(join(cwd,file)),{recursive:true});
    writeFileSync(join(cwd,file),text);
  }
  function check(expected,...args){
    execFileSync("git",["add","."],{cwd});
    return inspect(expected,...args);
  }
  function inspect(expected,...args){
    const result=spawnSync(native,["--project",...args],{cwd,encoding:"utf8",env:localEnv});
    assert.equal(result.status,expected,result.stderr||result.stdout);
    return JSON.parse(result.stdout);
  }
  return {put,check,cwd,inspect};
}

test("project roots require a command or config and trace generated Worker imports",t=>{
  const {put,check}=project(t);
  put("package.json",JSON.stringify({bin:{probe:"src/cli.ts"},scripts:{
    test:"vitest run src/unit",build:"node scripts/build.mjs",e2e:"playwright test"
  }}));
  put("vite.config.ts",'import "./src/config";');
  put("playwright.config.ts",'export default {testDir:"./tests"}');
  put("tests/app.spec.ts");
  put("src/cli.ts");
  put("src/config.ts");
  put("src/unit/x.test.ts",'import "../tested";');
  put("src/tested.ts");
  put("src/outside.test.ts");
  put("src/audit.ts");
  put(".github/workflows/test.yml","jobs:\n  audit:\n    steps:\n      - run: node src/audit.ts");
  put("wrangler.jsonc",'{"main":".worker/index.mjs"}');
  put("scripts/build.mjs",'import {writeFileSync} from "node:fs";writeFileSync(".worker/index.mjs",`import {serve} from "../src/worker.ts";`);');
  put("src/worker.ts",'export function serve(){}');
  const report=check(1);
  assert.deepEqual(report.unused,["src/outside.test.ts"]);
  assert.ok(report.edges.some(([from,to,why])=>from==="scripts/build.mjs"&&to==="src/worker.ts"&&why.includes(".worker/index.mjs")));
  assert.deepEqual(check(1,"--no-actions","--no-cloudflare").unused,[".github/workflows/test.yml","src/audit.ts","src/outside.test.ts","src/worker.ts","wrangler.jsonc"]);
  put("wrangler.jsonc",'{\n"main":"src/worker.ts"}');
  put("scripts/build.mjs","");
  assert.equal(check(1).roots["src/worker.ts"],"wrangler.jsonc");
});

test("project follows HTML, CSS, icons and service workers with custom and disabled publicDir",t=>{
  const {put,check}=project(t);
  put("index.html",'<link rel="manifest" href="/app.webmanifest"><script src="/src/app.ts"></script><!-- <img src="/old.png"> -->');
  put("src/app.ts",'import "./app.css"; navigator.serviceWorker.register("/sw.js");');
  put("src/app.css",'@import "./other.css"; /* url("./old.svg") */');
  put("src/other.css",'div { background:url(./live.svg) }');
  put("src/live.svg");
  put("src/old.svg");
  put("vite.config.ts",'export default {publicDir:"static"}');
  put("static/app.webmanifest",JSON.stringify({icons:[{src:"/icon.png"}]}));
  put("static/icon.png");
  put("static/old.png");
  put("static/sw.js");
  put("public/icon.png");
  assert.deepEqual(check(1).unused,["public/icon.png","src/old.svg","static/old.png"]);
  put("vite.config.ts","export default {publicDir:false}");
  assert.ok(check(1).unused.includes("static/app.webmanifest"));
});

test("semantic bindings, unresolved evidence and intentional suppression",t=>{
  const {put,check}=project(t);
  put("index.html",'<script src="src/main.ts"></script>');
  const main=[
    'import {readFileSync as load} from "node:fs";',
    'const path="src/live.png";load(path);',
    'function local(require,load){require("./dead");load("src/dead.png")}',
    'const next="./lazy";import(next);',
    'require("./dep");import(dynamic);',
    'load(input);consume(local);'
  ].join("\n");
  put("src/main.ts",main);
  for(const f of ["dep.ts","lazy.ts","live.png","dead.ts","dead.png"])put("src/"+f);
  const before=check(1);
  assert.deepEqual(before.unused,["src/dead.png","src/dead.ts"]);
  assert.deepEqual(before.unresolved,[["src/main.ts",5,"dynamic import"],["src/main.ts",6,"dynamic readFileSync"]]);
  put(".unused-check-ignore","src/dead.*\n");
  assert.deepEqual(check(0).unused,[]);
  check(1,"--strict-dynamic");
  put("src/main.ts","// unused-check:ignore-file review dynamic paths\n"+main);
  const after=check(0,"--strict-dynamic");
  assert.equal(after.suppressed.length,2);
  assert.deepEqual(after.unresolved,[]);
  put(".unused-check-ignore","src/dead.*\ngone.png\n");
  assert.deepEqual(check(1).diagnostics,["stale ignore: gone.png"]);
});

test("evidence is deterministic with overlapping workflow roots and duplicate warnings",t=>{
  const {put,check}=project(t);
  for(const name of ["a","b"])put(".github/workflows/"+name+".yaml","steps:\n  - run: node scripts/a.mjs");
  put("scripts/a.mjs","import(one); import(two);");
  const report=check(0);
  assert.equal(report.unresolved.length,2);
  assert.deepEqual(check(0),report);
});

test("public staging follows only linked files and resolves imports from the generated path",t=>{
  const {put,check}=project(t);
  put("index.html",'<link rel="icon" href="/icon.png">');
  put("vite.config.ts",`import {cpSync} from "node:fs";
    const publicDir = "node_modules/.public";
    cpSync("src/pwa", publicDir, { recursive: true });
    export default {publicDir,};`);
  put("src/pwa/icon.png");
  put("src/pwa/old.png");
  put("package.json",'{"scripts":{"build":"node make.mjs"}}');
  put("wrangler.jsonc",'{/* Worker */"main":"build/worker/index.js",}');
  put("make.mjs",'import {writeFileSync} from "node:fs";writeFileSync("build/worker/index.js",`import {run} from "../../src/run";`);');
  put("src/run.ts","export const run=1");
  assert.deepEqual(check(1).unused,["src/pwa/old.png"]);
});

test("all tracked files participate, including indirect docs, models, config and data",t=>{
  const {put,check}=project(t);
  put("package.json",JSON.stringify({scripts:{check:"tsc -p server && quint run tests/model.qnt",start:"node src/main.js"}}));
  put("README.md","[guide](docs/guide.md#run)\n<!-- [old](old.md) -->");
  put("docs/guide.md","![sample](../examples/live.png)\npython3 scripts/prepare.py");
  put("old.md","[dead](examples/dead.png)");
  put("scripts/prepare.py");
  put("examples/live.png");
  put("examples/dead.png");
  put("tests/model.qnt");
  put("server/tsconfig.json",'{"include":["*.ts"]}');
  put("server/live.d.ts");
  put("orphan/tsconfig.json",'{"include":["*.ts"]}');
  put("orphan/dead.d.ts");
  put("src/main.js",'import.meta.glob("../data/chunk-*.json");');
  put("data/chunk-a.json","{}");
  put("data/other.json","{}");
  put("archive.bin");
  const report=check(1);
  assert.deepEqual(report.unused,["archive.bin","data/other.json","examples/dead.png","old.md","orphan/dead.d.ts","orphan/tsconfig.json"]);
  assert.ok(report.edges.some(([from,to])=>from==="docs/guide.md"&&to==="examples/live.png"));
  put("src/main.js","import.meta.glob(pattern);");
  assert.ok(check(1).unused.includes("data/chunk-a.json"));
  assert.deepEqual(check(1).unresolved,[["src/main.js",1,"dynamic Vite glob"]]);
});

test("literal rows keep correlated suffixes, helper calls and tuple evidence",t=>{
  const {put,check}=project(t);
  put("package.json",'{"main":"index.ts"}');
  put("index.ts",[
    'import {readFileSync,copyFileSync} from "node:fs";',
    'function save(file){copyFileSync(`images/${file}`,file)}',
    '[{id:"a"},{id:"b"}].map(item=>{',
    ' const video=item.id==="b";const file=item.id+(video?".mp4":".jpg");',
    ' readFileSync(`images/${file}`);save(`${item.id}-thumb.png`);',
    '});',
    'for(const [name,size] of [["icon",32],["touch",64]] as const){readFileSync(`images/${name}.png`)}'
  ].join("\n"));
  for(const file of ["a.jpg","a.mp4","b.mp4","b.jpg","a-thumb.png","b-thumb.png","icon.png","touch.png"])put("images/"+file);
  const result=check(1);
  assert.deepEqual(result.unused,["images/a.mp4","images/b.jpg"]);
  assert.deepEqual(result.unresolved,[["index.ts",2,"dynamic copyFileSync"]]);
  for(const source of ['["a",dynamic]','["a","absent"]','external']){
    put("index.ts",'import {readFileSync} from "node:fs";for(const name of '+source+'){readFileSync(`images/${name}.jpg`)}');
    const r=check(1);
    assert.equal(r.unresolved.length,1);
    assert.ok(r.unused.includes("images/b.jpg"));
  }
});

test("macOS x64 は任意依存の不足と区別して起動を拒否する",()=>{
  const result=spawnSync(process.execPath,["-e",`
    Object.defineProperty(process,"platform",{value:"darwin"});
    Object.defineProperty(process,"arch",{value:"x64"});
    require("./launcher.cjs");
  `],{cwd:here,encoding:"utf8"});
  assert.equal(result.status,2);
  assert.match(result.stderr,/Intel Mac .*非対応/);
});

test("packed platform and launcher install offline without scripts "+process.platform+"-"+process.arch,t=>{
  const root=mkdtempSync(join(tmpdir(),"probe pack "));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const stage=join(root,"stage");
  mkdirSync(stage);
  const out=process.env.ARCHIVE_OUT;
  const notices=process.env.NATIVE_NOTICES??join(here,"Cargo.toml");
  if(out)assert.ok(process.env.NATIVE_NOTICES);
  execFileSync(process.execPath,[join(here,"stage.mjs"),native,stage,notices]);
  execFileSync(process.execPath,[join(here,"install-fixture.mjs"),stage,root]);
  const pkg=JSON.parse(readFileSync(join(stage,"native","package.json"),"utf8"));
  const host=JSON.parse(readFileSync(join(root,"node_modules",pkg.name,"package.json"),"utf8"));
  assert.deepEqual(host.os,[process.platform]);
  const platformDir=join(root,"node_modules",host.name);
  assert.deepEqual(readFileSync(join(platformDir,process.platform==="win32"?"probe.exe":"probe")),readFileSync(native));
  assert.deepEqual(readFileSync(join(platformDir,"THIRD_PARTY_NOTICES")),readFileSync(notices));
  for(const dir of [platformDir,join(root,"node_modules","@ttokutake","unused-check")]){
    assert.deepEqual(readFileSync(join(dir,"LICENSE")),readFileSync(join(here,"..","LICENSE")));
  }
  assert.deepEqual(host.cpu,[process.arch]);
  if(out){
    mkdirSync(out,{recursive:true});
    const id=host.name.slice("@ttokutake/unused-check-".length);
    if(id.endsWith("-gnu"))copyFileSync(join(root,"cli.tgz"),join(out,"host-cli.tar.gz"));
    for(const file of id==="linux-x64-gnu"?[id,"cli"]:[id]){
      copyFileSync(join(root,file+".tgz"),join(out,file+".tgz"));
    }
  }
  if(process.env.GITHUB_ACTIONS==="true"){
    assert.equal(process.arch,process.env.RUNNER_ARCH.toLowerCase());
    const rustHost=execFileSync("rustc",["-vV"],{encoding:"utf8"}).match(/^host: (\w+)-/m)[1];
    assert.equal(rustHost,process.arch==="arm64"?"aarch64":"x86_64");
  }
  if(process.platform==="linux"){
    process.report.excludeEnv=true;
    assert.deepEqual(host.libc,[process.report.getReport().header.glibcVersionRuntime?"glibc":"musl"]);
  }
  const cli=JSON.parse(readFileSync(join(root,"node_modules","@ttokutake","unused-check","package.json"),"utf8"));
  assert.equal(cli.optionalDependencies["@ttokutake/unused-check-darwin-x64"],undefined);
  assert.equal(cli.optionalDependencies["@ttokutake/unused-check-darwin-arm64"],host.version);
  for(const arch of ["x64","arm64"]){
    for(const target of ["win32-"+arch,"linux-"+arch+"-gnu","linux-"+arch+"-musl"]){
      assert.equal(cli.optionalDependencies["@ttokutake/unused-check-"+target],host.version);
    }
  }
  const cwd=join(root,"app");
  mkdirSync(cwd);
  writeFileSync(join(cwd,"index.html"),"<p>entry</p>");
  execFileSync("git",["init","-q"],{cwd});
  execFileSync("git",["add","index.html"],{cwd});
  // Windows のラッパーを含め、npm が導入したコマンドを実行する。
  const env={...process.env,PATH:join(root,"node_modules",".bin")+delimiter+process.env.PATH};
  const stdout=execFileSync("unused-check",["--project"],{cwd,env,shell:process.platform==="win32"});
  assert.deepEqual(JSON.parse(stdout).unused,[]);
  const report=execFileSync("unused-check",["--project","--ci"],{cwd,env,shell:process.platform==="win32"});
  assert.deepEqual(JSON.parse(report),{schemaVersion:2,errors:0,findings:[],ignores:[],possibleOutputs:[]});
  const files=execFileSync("unused-check",["--files"],{cwd,env,shell:process.platform==="win32"});
  assert.deepEqual(JSON.parse(files),{...JSON.parse(report),scope:"files"});
  writeFileSync(join(cwd,"spare.js"),"throw Error()");
  execFileSync("git",["add","spare.js"],{cwd});
  const failed=spawnSync("unused-check",["--files"],{cwd,env,shell:process.platform==="win32"});
  assert.equal(failed.status,1);
  assert.deepEqual(JSON.parse(failed.stdout).findings.map(x=>x.file),["spare.js"]);
});

test("native module evidence follows named re-exports and ignores shadowed member uses",t=>{
  const {put,check}=project(t);
  put("package.json",'{"main":"index.ts"}');
  put("index.ts",[
    'import {Color as C, type Point} from "./colors";',
    'import {alias} from "./barrel";',
    'const n:Point={x:C.Red}; alias();',
    'function unrelated(C:{Blue:number}) {return C.Blue} consume(n,unrelated);'
  ].join("\n"));
  put("colors.ts","export enum Color {Red,Blue} export interface Point{x:number} export type Spare=string");
  put("barrel.ts",'export {fn as alias} from "./lib"');
  put("lib.ts","export function fn(){} export const dead=0");
  const issues=check(0).modules.issues;
  assert.deepEqual(issues.enumMembers,[{file:"colors.ts",owner:"Color",name:"Blue"}]);
  assert.deepEqual(issues.exports.map(x=>[x.file,x.name]),[["lib.ts","dead"]]);
  assert.deepEqual(issues.types.map(x=>x.name),["Spare"]);
  put("index.ts",'import {Color} from "./colors"; import "./barrel";console.log(Color[key]);');
  assert.equal(check(0).modules.issues.enumMembers,undefined);
});

test("only reachable runtime edges form components, including mixed imports",t=>{
  const {put,check}=project(t);
  put("package.json",'{"main":"index.ts"}');
  put("index.ts",'import "./a"; import "./types";');
  put("a.ts",'import {type T,live} from "./b";export const a:T=live;');
  put("b.ts",'import "./c"; export type T=number; export const live=1;');
  put("c.ts",'import "./a";');
  put("types.ts",'export {type U} from "./other";');
  put("other.ts",'import "./types";export interface U{}');
  put("dead.ts",'import "./lost";');
  put("lost.ts",'import "./dead";');
  const r=check(1);
  assert.deepEqual(r.unused,["dead.ts","lost.ts"]);
  assert.deepEqual(r.modules.cycles,[["a.ts","b.ts","c.ts"]]);
  put("a.ts",'import type {T} from "./b";export const a:T=1;');
  assert.deepEqual(check(1).modules.cycles,[]);
});

test("dependency evidence distinguishes type providers, executable aliases and unused tooling",t=>{
  const {put,check}=project(t);
  put("package.json",JSON.stringify({scripts:{check:"tsc -p server && biome ci .",start:"node app.js"},
    devDependencies:{"typescript":"*","@types/node":"*","@biomejs/biome":"*","unused":"*","@vitest/coverage-v8":"*"},
    dependencies:{lib:"*",spare:"*"}}));
  put("server/tsconfig.json",'{"compilerOptions":{"types":["node"]}}');
  put("app.js",[
    'import {execFileSync as run} from "node:child_process";import "fs";',
    'import {createRequire as creator} from "node:module";',
    'const req=creator(import.meta.url);req.resolve("lib/package.json");',
    'function shadow(req,run){req.resolve("spare/package.json");run("spare-tool")}',
    'consume(shadow);run("missing-tool");run("sha256sum");'
  ].join("\n"));
  const r=check(0);
  assert.deepEqual(r.staticImports.unlisted,[]);
  assert.deepEqual(r.staticImports.unusedDependencyCandidates.dependencies,["spare"]);
  assert.deepEqual(r.staticImports.unusedDependencyCandidates.devDependencies,["@vitest/coverage-v8","unused"]);
  assert.deepEqual(r.modules.issues.binaries,[{file:"app.js",name:"missing-tool"}]);
});

test("node_modules から読み込む配布資材は import と区別して依存の根拠にする",t=>{
  const {put,check}=project(t);
  put("package.json",JSON.stringify({private:true,scripts:{build:"node scripts/build.ts"},
    dependencies:{"pdfjs-dist":"1","@demo/fonts":"1"}}));
  put("scripts/build.ts",[
    'import {readFileSync as read,copyFileSync} from "node:fs";',
    'for(const name of ["LICENSE","worker.js"]) read(`node_modules/pdfjs-dist/${name==="LICENSE"?"":"build/"}${name}`);',
    'copyFileSync("./node_modules/@demo/fonts/font.woff2","out.woff2");'
  ].join("\n"));
  const r=check(0,"--usage");
  assert.deepEqual(r.staticImports.withoutStaticImport.dependencies,["@demo/fonts","pdfjs-dist"]);
  assert.deepEqual(r.staticImports.unusedDependencyCandidates.dependencies,[]);
  assert.deepEqual(r.staticImports.evidence,["@demo/fonts","pdfjs-dist"].map(name=>["scripts/build.ts",name,"node_modules asset"]));
  assert.deepEqual(r.usage.dependencies.map(x=>x.name).sort(),["@demo/fonts","pdfjs-dist"]);
  assert.deepEqual(r.unresolved,[["scripts/build.ts",2,"dynamic readFileSync"]]);
  assert.deepEqual(check(0,"--ci").findings,[]);
  put("scripts/build.ts",'import {readFileSync} from "fs";readFileSync("node_modules/pdfjs-dist/worker.js")');
  assert.deepEqual(check(1,"--ci").findings.map(x=>x.detail),["@demo/fonts"]);
});

test("未到達・同名関数・可変パッケージ名・別の階層は依存の根拠にしない",t=>{
  const {put,check}=project(t);
  put("package.json",JSON.stringify({private:true,main:"app.ts",dependencies:{unused:"1","@demo/part":"1"}}));
  put("app.ts",[
    'import {readFileSync} from "node:fs";',
    'function shadow(readFileSync){readFileSync("node_modules/unused/x")}',
    'readFileSync(`node_modules/unused${suffix}/x`);readFileSync(`node_modules/@demo/part${suffix}/x`);',
    'readFileSync("node_modules/unused/../other/x");readFileSync("other/node_modules/unused/x");',
    'readFileSync("node_modules/unused-extra/x");readFileSync("node_modules/@demo/part-extra/x");',
    'readFileSync(`node_modules/unused/${dir}/../x`);',
    'console.log("node_modules/unused/x",shadow)'
  ].join("\n"));
  put("orphan.ts",'import {readFileSync} from "node:fs";readFileSync("node_modules/unused/x")');
  const r=check(1);
  assert.deepEqual(r.staticImports.unusedDependencyCandidates.dependencies,["@demo/part","unused"]);
  assert.deepEqual(r.staticImports.unlisted,[]);
  assert.deepEqual(check(1,"--files").findings.map(x=>x.file),["orphan.ts"]);
});

test("ワークスペースの資材読み込みはそのメンバーの依存だけを使用済みにする",t=>{
  const {put,check}=project(t);
  put("package.json",'{"workspaces":["packages/*"],"dependencies":{"assets":"1"}}');
  put("packages/demo/package.json",'{"name":"demo","scripts":{"build":"node read.js"},"devDependencies":{"assets":"1"}}');
  put("packages/demo/read.js",'import {readFile} from "node:fs/promises";await readFile("node_modules/assets/path")');
  const r=check(0);
  assert.deepEqual(r.staticImports.unusedDependencyCandidates.dependencies,["assets"]);
  assert.deepEqual(r.workspaceImports["packages/demo/package.json"].unusedDependencyCandidates.devDependencies,[]);
});

test("a local Worker class is tied to its own Vite SSR output",t=>{
  const {put,check}=project(t);
  put("package.json",'{"main":"entry.ts"}');
  put("entry.ts",[
    'import {build} from "vite";import {fileURLToPath} from "node:url";',
    'const bundle=await build({build:{ssr:fileURLToPath(new URL("./worker.ts",import.meta.url))}});',
    'new Miniflare({workers:[{modules:[{contents:bundle.output[0].code}],durableObjects:{A:{className:"Bound"},B:{className:"Remote",scriptName:"elsewhere"}}}]});',
    'const unrelated={className:"Spare"};consume(unrelated);'
  ].join("\n"));
  put("worker.ts","export class Bound{} export class Remote{} export class Spare{}");
  assert.deepEqual(check(0).modules.issues.exports.map(x=>x.name),["Remote","Spare"]);
  assert.deepEqual(check(0,"--no-cloudflare").modules.issues.exports.map(x=>x.name),["Bound","Remote","Spare"]);
});

test("workspace aliases propagate member usage and missing catalog references stay distinct",t=>{
  const {put,check}=project(t);
  put("package.json",JSON.stringify({main:"app.ts",dependencies:{colors:"workspace:*"}}));
  put("pnpm-workspace.yaml","packages:\n  - 'packages/*'\ncatalog:\n  live: '1'\n  spare: '1'\n");
  put("packages/colors/package.json",JSON.stringify({name:"colors",exports:{".":"./index.ts"},dependencies:{live:"catalog:",other:"catalog:next"}}));
  put("packages/colors/index.ts",'export {Color as Shade} from "./defs";');
  put("packages/colors/defs.ts","export enum Color {Green,Red}");
  put("app.ts",'import {Shade as S} from "colors"; console.log(S.Green);');
  const r=check(0);
  assert.deepEqual(r.catalogs,{catalog:["default/spare"],catalogReferences:["next/other"]});
  assert.deepEqual(r.modules.issues.enumMembers,[{file:"packages/colors/defs.ts",owner:"Color",name:"Red"}]);
  assert.deepEqual(r.staticImports.unresolved,[]);
  put("pnpm-workspace.yaml","packages:\n  - 'packages/*'\ncatalog: {live: '1'}\n");
  assert.equal(check(0).catalogs,null);
});

test("workspace dependencies, private imports and script tools belong to their nearest manifest",t=>{
  const {put,check}=project(t);
  put("package.json",JSON.stringify({name:"root",main:"index.js",imports:{"#config":"./config.js"},
    dependencies:{common:"*",parent:"*"},devDependencies:{typescript:"*"}}));
  put("index.js",'import "#config";import "parent";');
  put("config.js","");
  put("pnpm-workspace.yaml","packages: ['packages/*', '!packages/excluded', 'packages/a/sub']\n");
  put("packages/a/package.json",JSON.stringify({name:"a",scripts:{check:"tsc -p . && node main.js"},
    imports:{"#config":"./config.js"},dependencies:{common:"*",unused:"*"},devDependencies:{typescript:"*"}}));
  put("packages/a/main.js",'import "#config";import "common";import "parent";');
  put("packages/a/config.js","");
  put("packages/a/tsconfig.json","{}");
  put("packages/a/sub/package.json",'{"name":"nested","main":"start.js","dependencies":{"parent":"*"}}');
  put("packages/a/sub/start.js",'import "common";');
  put("packages/b/package.json",'{"name":"b","imports":{"#config":"./lost.js"},"dependencies":{"common":"*"}}');
  put("packages/b/lost.js",'import "common";');
  put("packages/excluded/package.json",'{"name":"a"}');
  const r=check(1);
  assert.deepEqual(r.unused,["packages/b/lost.js","packages/excluded/package.json"]);
  assert.deepEqual(r.staticImports.unusedDependencyCandidates,{dependencies:["common"],devDependencies:["typescript"]});
  const a=r.workspaceImports["packages/a/package.json"], b=r.workspaceImports["packages/b/package.json"];
  assert.deepEqual(a.unlisted,["parent"]);
  assert.deepEqual(a.unusedDependencyCandidates,{dependencies:["unused"],devDependencies:[]});
  assert.deepEqual(a.subpaths,[]);
  assert.deepEqual(b.subpaths,["#config"]);
  assert.deepEqual(b.unusedDependencyCandidates.dependencies,["common"]);
  assert.deepEqual(r.workspaceImports["packages/a/sub/package.json"].unlisted,["common"]);
});

test("conditional package targets match Node self-resolution and respect exact null blocks",t=>{
  const {put,check,cwd}=project(t);
  put("package.json",JSON.stringify({name:"host",main:"index.mjs",workspaces:["packages/*"],dependencies:{"@local/ui":"workspace:*"}}));
  put("index.mjs",'import "@local/ui";import "@local/ui/button";import "@local/ui/blocked";import "@local/ui/other";import "@local/ui/ordered";import "./legacy.cjs";import "./types.ts";');
  put("legacy.cjs",'require("@local/ui/button");');
  put("types.ts",'import type {T} from "@local/ui/button";');
  put("packages/ui/package.json",JSON.stringify({name:"@local/ui",exports:{
    ".":"./main.js","./*":"./src/*.js","./blocked":null,
    "./ordered":{default:"./first.js",import:"./never.js"},
    "./button":{types:"./types.d.ts",import:"./esm.mjs",require:"./legacy.cjs",default:"./fallback.js"}
  }}));
  for(const f of ["main.js","esm.mjs","legacy.cjs","first.js","never.js","types.d.ts","fallback.js","src/button.js","src/blocked.js","src/other.js"])put("packages/ui/"+f);
  const r=check(1);
  assert.deepEqual(r.unused,["fallback.js","never.js","src/blocked.js","src/button.js"].map(f=>"packages/ui/"+f));
  assert.deepEqual(r.staticImports.unresolved,[["index.mjs","@local/ui/blocked"]]);
  const dir=join(cwd,"packages","ui");
  for(const [from,mode,spec] of [["index.mjs","module","button"],["index.mjs","module","ordered"],["legacy.cjs","commonjs","button"]]){
    const command=mode==="module"?'new URL(import.meta.resolve("@local/ui/'+spec+'")).pathname':'require.resolve("@local/ui/'+spec+'")';
    const output=execFileSync(process.execPath,["--input-type="+mode,"-e","console.log("+command+")"],{cwd:dir,encoding:"utf8"});
    const name=output.trim().split(/[\\/]/).at(-1);
    assert.ok(r.edges.some(([f,to])=>f===from&&to==="packages/ui/"+name));
  }
  assert.ok(r.edges.some(([from,to])=>from==="types.ts"&&to==="packages/ui/types.d.ts"));
});

test("package scripts follow literal command boundaries and preserve quoted paths",t=>{
  const {put,check}=project(t);
  put("package.json",JSON.stringify({scripts:{
    start:'echo "skip && node trap.js" && MODE=ci pnpm exec node "folder/run this.js"; npm exec -- tsx second.ts',
    other:"node -e 'trap.js' || echo ok # node trap.js"
  },devDependencies:{tsx:"*",vite:"*"}}));
  for(const path of ["trap.js","folder/run this.js","second.ts"])put(path);
  const r=check(1);
  assert.deepEqual(r.unused,["trap.js"]);
  assert.deepEqual(r.staticImports.unusedDependencyCandidates.devDependencies,["vite"]);
});

test("paths try fallbacks in their workspace and a fake Vite path binding gives no evidence",t=>{
  const {put,check}=project(t);
  put("package.json",JSON.stringify({main:"run.ts",workspaces:["libs/*"]}));
  put("run.ts",'import "alias/a"; import "fake/trap";');
  put("vite.config.ts",'const path={resolve:x=>x}; export default {resolve:{alias:{fake:path.resolve("src")}}};');
  put("tsconfig.json",JSON.stringify({compilerOptions:{baseUrl:"src",paths:{"alias/*":["missing/*","*"]}}}));
  put("src/a.ts");
  put("src/trap.ts");
  put("libs/child/package.json",'{"name":"child","main":"run.ts"}');
  put("libs/child/run.ts",'import "alias/a";');
  put("libs/child/tsconfig.json",JSON.stringify({compilerOptions:{paths:{"alias/*":["local/*"]}}}));
  put("libs/child/local/a.ts");
  const r=check(1);
  assert.deepEqual(r.unused,["src/trap.ts"]);
  assert.deepEqual(r.staticImports.unlisted,["fake"]);
  assert.deepEqual(r.workspaceImports["libs/child/package.json"].unlisted,[]);
});

test("possible generated modules keep unresolved status and require reachable fs writers",t=>{
  const {put,check}=project(t);
  put("package.json",JSON.stringify({main:"server/main.ts",scripts:{build:"node scripts/build.mjs"}}));
  put("server/main.ts",'import "../.worker/assets";import "../fake";import "../hidden";import "../assets";');
  put("scripts/build.mjs",[
    'import {writeFileSync as emit} from "node:fs";',
    'emit("./.worker/assets.js","");',
    'function shadow(emit){emit("fake.js","")}',
    'emit("../assets.js","");'
  ].join("\n"));
  put("orphan.js",'import {writeFileSync} from "node:fs";writeFileSync("hidden.js","");');
  const r=check(1);
  assert.deepEqual(r.unused,["orphan.js"]);
  assert.equal(r.staticImports.unresolved.length,4);
  assert.deepEqual(r.possibleOutputs,[{file:"server/main.ts",specifier:"../.worker/assets",output:".worker/assets.js",writer:"scripts/build.mjs",line:2}]);
});

test("custom conditions follow package order for imports and exports without leaking into defaults",t=>{
  const {put,check,cwd}=project(t);
  put("package.json",JSON.stringify({name:"app",main:"index.mjs",workspaces:["lib"],
    imports:{"#env":{development:"./dev.js",default:"./prod.js"}}}));
  put("index.mjs",'import "#env";import "lib/entry";');
  put("lib/package.json",JSON.stringify({name:"lib",exports:{"./entry":{worker:"./edge.js",development:"./local.js",default:"./normal.js"}}}));
  for(const f of ["dev.js","prod.js","lib/edge.js","lib/local.js","lib/normal.js"])put(f);
  assert.deepEqual(check(1).unused,["dev.js","lib/edge.js","lib/local.js"]);
  const r=check(1,"--condition=development","--condition=worker");
  assert.deepEqual(r.unused,["lib/local.js","lib/normal.js","prod.js"]);
  const resolved=execFileSync(process.execPath,["--conditions=development","--conditions=worker","--input-type=module","-e",'console.log(import.meta.resolve("lib/entry"))'],{cwd:join(cwd,"lib"),encoding:"utf8"});
  assert.ok(resolved.trim().endsWith("/lib/edge.js"));
});

test("local const chains narrow enum usage while mutable, exported and dynamic aliases stay open",t=>{
  const {put,check}=project(t);
  put("package.json",'{"main":"main.ts"}');
  put("defs.ts","export enum Color {Green,Red}");
  const use=body=>put("main.ts",'import {Color as C} from "./defs";'+body);
  use('const a=C;const b=a;console.log(b["Green"]);function f(b){return b.Red} consume(f);');
  assert.deepEqual(check(0).modules.issues.enumMembers,[{file:"defs.ts",owner:"Color",name:"Red"}]);
  for(const code of ["let a=C;a.Green","export const a=C;a.Green","const a=C;export {a as Palette};a.Green","const a=C;a[key]","const a=C;consume(a)"]){
    use(code);
    assert.deepEqual(check(0).modules.issues.enumMembers??[],[],code);
  }
});

test("object patterns consume original keys across const aliases and namespace imports",t=>{
  const {put,check}=project(t);
  put("package.json",'{"main":"app.ts"}');
  put("colors.ts","export enum Color {Green,Red,Blue}");
  put("tools.ts","export const used=1,spare=2;");
  const run=code=>{
    put("app.ts",'import {Color} from "./colors"; import * as tools from "./tools"; const c=Color; const {used:spare}=tools;consume(spare); '+code);
    const issues=check(0).modules.issues;
    assert.deepEqual(issues.exports.map(x=>x.name),["spare"]);
    return (issues.enumMembers??[]).map(x=>x.name);
  };
  assert.deepEqual(run('const {Green:Red=1,["Blue"]:b}=c;consume(Red,b);'),["Red"]);
  assert.deepEqual(run("let Green,b; ({Green,Blue:b}=c);consume(Green,b);"),["Red"]);
  assert.deepEqual(run("const {Green,...rest}=c; consume(rest);"),[]);
  assert.deepEqual(run("const {[key]:selected}=c;consume(selected);"),[]);
  assert.deepEqual(run("let Green; consume(({Green}=c));consume(Green);"),[]);
});

test("verify outputs inspects only metadata and never changes graph reachability",t=>{
  const {put,check,cwd,inspect:readIndex}=project(t);
  put("package.json",'{"main":"app.js","scripts":{"build":"node build.mjs"}}');
  put("app.js",'import "./out/data";');

  put("build.mjs",'import {mkdirSync,writeFileSync} from "node:fs";mkdirSync("out");writeFileSync("out/data.js","export default 1");');
  const base=check(0);
  const inspect=(status,extra={})=>{
    const report=readIndex(0,"--verify-outputs");
    assert.deepEqual(report.possibleOutputs,[{...base.possibleOutputs[0],status,...extra}]);
    assert.deepEqual({...report,possibleOutputs:base.possibleOutputs},base);
  };
  inspect("missing");
  // Execute only this synthetic fixture. The analyzer never starts the writer.
  execFileSync(process.execPath,["build.mjs"],{cwd});
  const writer=join(cwd,"build.mjs"), output=join(cwd,"out/data.js");
  utimesSync(writer,1000000000,1000000000);
  utimesSync(output,1000000100,1000000100);
  inspect("present",{writerModifiedAfterOutput:false});
  utimesSync(writer,1000000200,1000000200);
  inspect("present",{writerModifiedAfterOutput:true});
  assert.deepEqual(readIndex(0),base);
  const out=join(cwd,"out");
  renameSync(out,join(cwd,"out-copy"));
  if(process.platform!=="win32"){
    symlinkSync("out-copy",out,"dir");
    inspect("unknown");
  }else{
    mkdirSync(join(out,"data.js"),{recursive:true});
    inspect("unknown");
  }
});

test("workflow run scalars keep command boundaries and skip other YAML values",t=>{
  const {put,check}=project(t);
  const workflow=".github/workflows/test.yml";
  put("package.json","{}");
  put(workflow,[
    "env:","  EXAMPLE: |","    node decoy.js","    run: node decoy.js",
    "jobs:","  ci:","    steps:","      - run: >-","          node","          folded.js",
    "      - name: Checks","        run: |","          DIR=scripts",'          node "$DIR/check.js"',
    "          node plain.js","        env:","          X: node decoy.js",
    "      - run: 'node quoted.js'"
  ].join("\n"));
  for(const f of ["decoy.js","folded.js","scripts/check.js","plain.js","quoted.js"])put(f);
  const result=check(1);
  assert.deepEqual(result.unused,["decoy.js"]);
  assert.deepEqual(result.unresolved,[]);
  assert.equal(check(1,"--no-actions").unused.length,6);
});

test("only literal shell assignments resolve and other expansions remain warnings",t=>{
  const {put,check}=project(t);
  put("package.json",JSON.stringify({scripts:{
    run:'DIR=src && node "${DIR}/entry.js"',
    example:"node '$DIR/decoy.js'",
    external:'node "$HOME/private.js"',
    changed:"DIR=src; DIR=$OTHER; node $DIR/decoy.js"
  }}));
  put("src/entry.js");
  put("src/decoy.js");
  const result=check(1);
  assert.deepEqual(result.unused,["src/decoy.js"]);
  assert.deepEqual(result.unresolved.map(x=>x[2]),["dynamic script target in scripts.changed","dynamic script target in scripts.external"]);
});

test("workflow scalar anchors retain both locations without executing env examples",t=>{
  const {put,check}=project(t);
  const f=".github/workflows/ci.yml";
  put("package.json","{}");
  put(f,[
    "env:","  BUILD: &build |-","    node --import ./pre.mjs 'src/app file.js'",
    "  UNUSED: &unused node decoy.js","jobs:","  ci:","    steps:",
    "        - run: *build # earlier scalar",
    "        - run: &test 'node test.js'","        - run: *test",
    "        - name: Examples","          env:","            run: node decoy.js",
    '          run: echo "ok && node decoy.js"'
  ].join("\n"));
  for(const path of ["pre.mjs","src/app file.js","test.js","decoy.js"])put(path);
  const r=check(1);
  assert.deepEqual(r.unused,["decoy.js"]);
  assert.ok(r.edges.some(([from,to,why])=>from===f&&to==="pre.mjs"&&why.includes("line 8 from anchor at line 2")));
  assert.ok(r.edges.some(([,to,why])=>to==="test.js"&&why.includes("line 10 from anchor at line 9")));
  assert.deepEqual(r.unresolved,[]);
});

test("unbound workflow aliases warn and never cross files or look ahead",t=>{
  const {put,check}=project(t);
  put("package.json","{}");
  put(".github/workflows/a.yml","env:\n  SETUP: &setup node absent.js");
  const file=".github/workflows/b.yml";
  put(file,"steps:\n  - run: *setup\n  - run: &setup echo ok");
  assert.deepEqual(check(0).unresolved,[[file,2,"unresolved workflow run alias"]]);
  check(1,"--strict-dynamic");
  assert.deepEqual(check(1,"--no-actions").unresolved,[]);
});

test("node preloads and option values stay separate from script entry and arguments",t=>{
  const {put,check}=project(t);
  put("package.json",JSON.stringify({scripts:{
    run:'pnpm exec node -r ./setup.cjs --import=./hooks.mjs --conditions unused.js "entry file.js" unused.js',
    eval:'node --import loader/pkg --eval "unused.js"',
    dynamic:'node --import="$LOADER" ./second.js'
  },devDependencies:{loader:"*",spare:"*"}}));
  for(const f of ["setup.cjs","hooks.mjs","entry file.js","second.js","unused.js"])put(f);
  const r=check(1);
  assert.deepEqual(r.unused,["unused.js"]);
  assert.deepEqual(r.staticImports.unusedDependencyCandidates.devDependencies,["spare"]);
  assert.deepEqual(r.unresolved,[["package.json",1,"dynamic --import in scripts.dynamic"]]);
});

test("constant generated read paths stay visible without probing runtime data",t=>{
  const {put,check}=project(t);
  put("package.json",'{"main":"build.mjs"}');
  put("build.mjs",'import {readFileSync as load} from "node:fs";\nconst p="dist/.vite/manifest.json";load(p);\nfunction shadow(p){load(p)} consume(shadow);');
  const r=check(1,"--strict-dynamic");
  assert.deepEqual(r.untrackedReads,[{file:"build.mjs",line:2,target:"dist/.vite/manifest.json"}]);
  assert.deepEqual(r.unresolved,[["build.mjs",2,"untracked read target"],["build.mjs",3,"dynamic readFileSync"]]);
  put("dist/.vite/manifest.json","{}");
  assert.deepEqual(check(0).untrackedReads,[]);
});

test("simple shell substitutions respect literal quotes and comments",t=>{
  const {put,check}=project(t);
  put("package.json",JSON.stringify({scripts:{build:'result=$(node compute.js)'}}));
  put(".github/workflows/test.yml",[
    "steps:","  - run: |",'      echo "$(node version.js)"',
    "      echo '$(node trap.js)'","      echo ok # $(node trap.js)"
  ].join("\n"));
  for(const path of ["compute.js","version.js","trap.js"])put(path);
  assert.deepEqual(check(1).unused,["trap.js"]);
});

test("Actions directory precedence selects only the script executed by each step",async t=>{
  const {analyze}=await import("../src/graph.mjs");
  const {put,check,cwd}=project(t);
  const paths=["app/check.mjs","check.mjs","job/check.mjs","wf/check.mjs"];
  for(const path of paths)put(path,'throw Error("fixture must never execute");');
  put("package.json","{}");
  const f=".github/workflows/test.yml";
  for(const [workflow,job,step,expected] of [
    [false,false,"","check.mjs"],
    [false,false,"./app","app/check.mjs"],
    [true,false,"","wf/check.mjs"],
    [true,true,"","job/check.mjs"],
    [true,true,"./app","app/check.mjs"],
    [true,true,"${{ matrix.dir }}",null]
  ]){
    put(f,[
      "on: push","jobs:","  ci:","    runs-on: ubuntu-latest","    steps:",
      "      - run: node ./check.mjs",
      ...(step?["        working-directory: "+step]:[]),
      ...(job?["    defaults:","      run:","        working-directory: ./job"]:[]),
      ...(workflow?["defaults:","  run:","    working-directory: ./wf"]:[])
    ].join("\n"));
    const unused=paths.filter(path=>path!==expected);
    const rust=check(1),js=analyze(cwd);
    assert.deepEqual(rust.unused,unused);
    assert.deepEqual(js.unusedSuspects,unused);
    if(expected){
      assert.ok(rust.edges.some(([from,to])=>from===f&&to===expected));
    }else{
      assert.equal(rust.unresolved[0][2],"unknown workflow working-directory");
      assert.equal(js.unresolved[0].reason,"unknown workflow working-directory");
    }
  }
  put(f,"on: push\njobs:\n  ci:\n    steps:\n      - working-directory: ./app\n        run: node check.mjs\n      - run: node ./check.mjs");
  assert.deepEqual(check(1).unused,["job/check.mjs","wf/check.mjs"]);
  assert.deepEqual(analyze(cwd).unusedSuspects,["job/check.mjs","wf/check.mjs"]);
});

test("workspace npm scripts use the member directory for bare file paths",async t=>{
  const {analyze}=await import("../src/graph.mjs");
  const {put,check,cwd}=project(t);
  put("package.json",'{"workspaces":["app"]}');
  put("app/package.json",'{"name":"app","scripts":{"check":"node check.mjs"}}');
  put("app/check.mjs");
  put("check.mjs");
  assert.deepEqual(check(1).unused,["check.mjs"]);
  assert.deepEqual(analyze(cwd).unusedSuspects,["check.mjs"]);
});

test("CI blocks both high confidence and review findings",t=>{
  const {put,check,cwd}=project(t);
  put("package.json",'{"private":true,"type":"module","main":"./src/main.js"}');
  put("src/main.js",'import "./live.js";');
  put("src/live.js","export const value=1;");
  put("src/orphan.js","export const unused=2;");
  put("public/favicon.ico");
  const r=check(1,"--ci");
  assert.equal(r.schemaVersion,2);
  assert.equal(r.errors,3);
  assert.deepEqual(r.findings.filter(f=>f.confidence==="high"),[{
    category:"files",severity:"error",confidence:"high",file:"src/orphan.js",line:null,
    detail:"private package main src/main.js, no incoming edge or reachable path"
  }]);
  assert.deepEqual(r,check(1,"--ci","--format=json"));
  const md=spawnSync(native,["--project","--ci","--format=markdown"],{cwd,encoding:"utf8"});
  assert.equal(md.status,1);
  assert.match(md.stdout,/Errors 3 · Ignores 0/);
  assert.match(md.stdout,/error\*\* files .*src\/orphan.js/);
  put("src/main.js",'import "./live.js";import "./orphan.js";');
  assert.equal(check(1,"--ci").findings.some(x=>x.category==="files"&&x.file==="src/orphan.js"),false);
  for(const code of ["import(target);","eval(source);",'import "./missing.js";','require(user);']){
    put("src/main.js",code);
    const out=check(1,"--ci");
    assert.ok(out.findings.some(x=>x.file==="src/orphan.js"&&x.confidence==="review"));
  }
  put("src/main.js","import(target);");
  assert.ok(!check(1,"--ci").findings.some(x=>x.category==="uncertain"));
  check(1,"--strict-dynamic");
});

test("CI requires reasons and separates generated evidence from violations",t=>{
  const {put,check}=project(t);
  put("package.json",'{"private":true,"main":"src/main.js","exports":{"./api":"./src/api.js"}}');
  put("src/main.js","");
  put("src/api.js","export const api=1;");
  assert.ok(check(1,"--ci").findings.some(x=>x.file==="src/api.js"));
  put("package.json",'{"main":"src/main.js"}');
  assert.ok(check(1,"--ci").findings.some(x=>x.detail.includes("public")));
  put("package.json",'{"private":true,"main":"src/main.js"}');
  put("src/generated/output.js","");
  assert.ok(check(1,"--ci").findings.every(x=>x.confidence==="review"));
  put(".unused-check-ignore","src/generated/* # external build\nold.js\n");
  put("src/api.js","// unused-check:ignore-file intentional\nimport(input);");
  const r=check(1,"--ci");
  assert.deepEqual(r.findings.map(x=>x.category),["ignore"]);
  put(".unused-check-ignore","src/generated/* # external build\n");
  assert.deepEqual(check(0,"--ci").findings,[]);
  put("src/main.js",'import "../dist/data.js";');
  put("src/api.js",'import {writeFileSync} from "node:fs";writeFileSync("dist/data.js","");');
  put("package.json",'{"private":true,"main":"src/main.js","scripts":{"build":"node src/api.js"}}');
  assert.ok(check(1,"--ci","--verify-outputs").possibleOutputs.some(x=>x.status==="missing"));
});

test("CI analysis failures have a distinct exit and hostile Markdown is bounded",t=>{
  const {put,check,cwd}=project(t);
  put("package.json",'{"private":true,"main":"src/main.js"}');
  put("src/main.js","const broken=;");
  execFileSync("git",["add","."],{cwd});
  for(const extra of [[],["--strict-dynamic"],["--format=xml"]]){
    const r=spawnSync(native,["--project","--ci",...extra],{cwd,encoding:"utf8"});
    assert.equal(r.status,2);
    assert.equal(r.stdout,"");
  }
  put("src/main.js","");
  put(".unused-check-ignore",Array.from({length:67},(_,i)=>"@team <a> ` [link](https://example.invalid) ${{ github.token }} "+i).join("\n"));
  assert.equal(check(1,"--ci").errors,67);
  const md=spawnSync(native,["--project","--ci","--format=markdown"],{cwd,encoding:"utf8"}).stdout;
  assert.doesNotMatch(md,/@|<a>|https:|\$\{|::/);
  assert.match(md,/7 more findings/);
  assert.ok(md.length<26000);
});

test("trusted Actions adapter updates one bot comment and resolves without publishing raw input",async()=>{
  const {publishIgnores}=await import("./actions.mjs");
  const comments=[],summaries=[],annotations=[];
  const bot={id:41898282,login:"github-actions[bot]"};
  const sha="a".repeat(40);
  const run={workflow_id:8,event:"pull_request",head_repository:{id:7},head_sha:sha,status:"completed",
    conclusion:"success",pull_requests:[{number:42}]};
  const context={repo:{owner:"example",repo:"demo"},eventName:"workflow_run",payload:{workflow_run:run,repository:{id:7}}};
  const core={summary:{addRaw:text=>({write:async()=>summaries.push(text)})},warning:text=>annotations.push(text)};
  let reads=0;
  const issues={
    listComments:async()=>{reads++;return {data:comments}},
    createComment:async({issue_number,body})=>{assert.equal(issue_number,42);comments.push({id:9,user:bot,body})},
    updateComment:async({comment_id,body})=>{assert.equal(comment_id,9);comments.find(c=>c.id===9).body=body}
  };
  const pulls={get:async()=>({data:{state:"open",head:{repo:{id:7},sha}}})};
  const options={context,core,sourceWorkflowId:8,github:{rest:{issues,pulls}}};
  const hostile="@org `\n::warning::\n${{ secrets.X }} [click](https://example.invalid) <img>";
  const raw=(n,file=hostile)=>JSON.stringify({schemaVersion:2,errors:0,findings:[],
    ignores:Array.from({length:n},()=>({category:"files",line:3,file,target:file,at:null,name:null,
      reason:"外部利用 "+hostile,matches:0,review:true}))});
  const send=data=>publishIgnores(data,options);
  assert.equal(await send(raw(0)),"clean");
  assert.equal(await send(raw(45)),"created");
  assert.doesNotMatch(comments[0].body,/@|::|https:|\$\{|<img>|\[click\]/);
  assert.equal(comments[0].body.match(/^- [*][*]削除を検討/gm).length,40);
  comments.unshift({...comments[0],id:10,user:{id:123,login:"github-actions[bot]"}});
  assert.equal(await send(raw(1,"src/file.js")),"updated");
  assert.equal(await send(raw(1,"src/file.js")),"unchanged");
  assert.match(comments[1].body,/外部利用/);
  run.conclusion="failure";
  const failed=JSON.parse(raw(1,"src/file.js"));
  failed.errors=1;
  failed.findings=[{category:"files",confidence:"review",severity:"error",file:"x",line:null,detail:hostile}];
  assert.equal(await send(JSON.stringify(failed)),"unchanged");
  run.conclusion="success";
  for(const bad of ["{","x".repeat(262145),raw(1).replace('"review":true','"review":false'),raw(1).replace('"files"','"@team"')]){
    assert.equal(await send(bad),"summary");
  }
  assert.match(comments[1].body,/src\/file.js/);
  assert.equal(await send(raw(0)),"resolved");
  assert.equal(comments.length,2);
  assert.match(comments[1].body,/現在の除外はありません/);
  const before=reads;
  run.head_repository.id=999;
  assert.equal(await send(raw(1)),"summary");
  run.head_repository.id=7;
  context.eventName="pull_request_target";
  assert.equal(await send(raw(1)),"summary");
  assert.equal(reads,before);
  context.eventName="workflow_run";
  run.head_sha="b".repeat(40);
  assert.equal(await send(raw(1)),"summary");
  run.head_sha=sha;
  issues.updateComment=async()=>{throw Error("denied")};
  assert.equal(await send(raw(1)),"summary");
  assert.doesNotMatch(summaries.join(""),/@|::|https:|\$\{/);
  core.summary.addRaw=()=>{throw Error("unavailable")};
  assert.equal(await send(raw(1)),"summary");
  assert.equal(annotations.length,1);
});

test("CI admits a checker-only workflow and direct Node entries but rejects wider assumptions",t=>{
  const {put,check}=project(t);
  put("package.json",JSON.stringify({private:true,main:"src/main.ts",scripts:{start:"node ./src/other.js"}}));
  put("src/main.ts","export const n=1;");
  for(const f of ["other","dead"])put("src/"+f+".js","export const n=1;");
  const file=".github/workflows/ci.yml";
  const workflow=["on: pull_request","permissions:","  contents: read","jobs:","  check:",
    "    runs-on: ubuntu-latest","    steps:","      - run: unused-check-probe --project --ci"].join("\n");
  put(file,workflow);
  assert.deepEqual(check(1,"--ci").findings.map(x=>x.file),["src/dead.js"]);
  put(file,workflow+"\n      - run: some-plugin");
  assert.ok(check(1,"--ci").findings.every(x=>x.confidence==="review"));
  put(file,workflow);
  put("src/main.ts",'const key: import("./dead.js").Type = 1');
  assert.ok(check(1,"--ci").findings.every(x=>x.confidence==="review"));
});

function committed(t,changes={},defaults=true){
  const p=project(t),{cwd,put}=p;
  const git=(...args)=>execFileSync("git",args,{cwd,encoding:"utf8"});
  git("config","core.autocrlf","false");
  const files=defaults?{
    "package.json":JSON.stringify({private:true,type:"module",main:"src/main.ts"}),
    "src/main.ts":'import {live} from "./lib.ts";',
    "src/lib.ts":"export const spare=1;export const live=2;",
    "src/old.ts":"export const old=1;",
    ...changes
  }:changes;
  for(const [f,v] of Object.entries(files))put(f,v);
  git("add",".");
  git("-c","user.name=Fixture","-c","user.email=test@example.invalid","commit","-qm","fixture");
  const run=(...args)=>spawnSync(native,["--project",...args],{cwd,env:localEnv,encoding:"utf8"});
  const unchanged=()=>{for(const [f,v] of Object.entries(files))assert.deepEqual(readFileSync(join(cwd,f)),Buffer.from(v),f)};
  return {...p,run,git,unchanged};
}

test("プレビューと明示した修正は一致し、宣言・使用中のファイル・理由付き除外を維持する",t=>{
  const {inspect,unchanged,cwd,git}=committed(t,{"src/keep.ts":"export const keep=1;",".unused-check-ignore":"src/keep.ts # external tool"});
  const preview=inspect(0,"--preview");
  unchanged();
  assert.equal(preview.applied,false);
  assert.equal(preview.changes[0].action,"remove-export");
  assert.deepEqual(preview.changes[1],{action:"delete",file:"src/old.ts",reason:"private package main src/main.ts, no incoming edge or reachable path"});
  assert.deepEqual(inspect(0,"--autofix"),{...preview,applied:true});
  assert.equal(readFileSync(join(cwd,"src/lib.ts"),"utf8")," const spare=1;export const live=2;");
  assert.equal(readFileSync(join(cwd,"src/keep.ts"),"utf8"),"export const keep=1;");
  assert.equal(git("diff","--cached","--name-only"),"");
  assert.ok(git("diff","--name-only").trim().split("\n").includes("src/old.ts"));
  assert.deepEqual(inspect(0,"--autofix").changes,[]);
});

test("CI、動的参照、外部公開、生成物、ブラウザ資材、入力の変更がある場合は削除しない",t=>{
  const base={"src/lib.ts":"export const live=1;"};
  for(const change of [
    {"src/main.ts":'import(name);'},{"src/main.ts":'import "./missing.ts";'},
    {"package.json":'{"type":"module","main":"src/main.ts","private":false}'},
    {"public/favicon.ico":""},{"vite.config.ts":"export default {}"},
    {"src/main.ts":'import {old} from "./old.ts";import {live} from "./lib.ts";'},
    {"src/dead.ts":'import "./old.ts";'},
    {"src/dead.ts":'/// <reference path="./old.ts" />'},
    {"src/dead.ts":'import(name);'},
    {"src/old.ts":"// unused-check:ignore-file external tool\nexport const old=1;"},
    {"src/old.ts":"// generated\nexport const old=1;"},
    {".unused-check-ignore":"exports=old src/old.ts # external tool"},
    {".unused-check-ignore":"src/old.ts"}, {"src/old.ts":"export const old=run();"}
  ]){
    const {run,unchanged}=committed(t,{...base,...change});
    const result=run("--autofix");
    assert.ok([0,2].includes(result.status));
    unchanged();
  }
  const {run,unchanged,put,git,cwd}=committed(t,base);
  for(const args of [["--ci","--autofix"],["--autofix","--ci"],["--autofix=../old.ts"],["--preview","--autofix"]]){
    assert.equal(run(...args).status,2);unchanged();
  }
  assert.equal(spawnSync(native,["--project","--autofix"],{cwd,env:{...localEnv,CI:"true"}}).status,2);
  unchanged();
  put("src/old.ts","export const edited=5;");
  assert.equal(JSON.parse(run("--autofix").stdout).applied,false);
  git("add",".");
  assert.equal(JSON.parse(run("--autofix").stdout).applied,false);
  assert.equal(readFileSync(join(cwd,"src/old.ts"),"utf8"),"export const edited=5;");
  const protectedFiles=committed(t,{...base,"src/old.ts":"// unused-check:ignore-file external tool\nexport const old=1;",
    "src/generated.ts":"export const generated=1;","src/config.ts":"export const config=1;"});
  assert.equal(protectedFiles.inspect(0,"--autofix").applied,false);
  protectedFiles.unchanged();
  const other=committed(t,base);
  other.put("src/new.ts",'import "./old.ts";');
  assert.equal(other.run("--autofix").status,2);other.unchanged();
  if(process.platform!=="win32"){
    const path=join(other.cwd,"src/old.ts");
    renameSync(path,path+".saved");
    symlinkSync(path+".saved",path);
    assert.equal(other.run("--autofix").status,2);other.unchanged();
  }
});

test("Vite の HTML と公開先を照合し、対応する明示リンクがないアイコンだけを保護する",t=>{
  const {put,check}=project(t);
  put("package.json",'{"scripts":{"build":"vite build"}}');
  for(const dir of ["public","web/static","src"])for(const file of ["favicon.ico","apple-touch-icon.png","old.png"])put(dir+"/"+file);
  put("index.html","<!-- <link rel='icon' href='/old.png'> -->");
  const icons=()=>check(1).edges.filter(e=>e[2].startsWith("browser fallback")).map(e=>e[1]).sort();
  assert.deepEqual(icons(),["public/apple-touch-icon.png","public/favicon.ico"]);
  put("vite.config.ts",'export default {root:"web",publicDir:"static"}');
  assert.deepEqual(icons(),[]);
  put("web/index.html",'<link rel="shortcut ICON" href="/old.png">');
  assert.deepEqual(icons(),["web/static/apple-touch-icon.png"]);
  assert.ok(check(1).unused.includes("web/static/favicon.ico"));
  put("web/index.html",'<link href="/old.png" rel="apple-touch-icon">');
  assert.deepEqual(icons(),["web/static/favicon.ico"]);
  for(const v of ["false","runtime"]){
    put("vite.config.ts","export default {publicDir:"+v+"}");
    assert.deepEqual(icons(),[]);
  }
});

function viteClient(t){
  const p=project(t);
  const pkg={private:true,type:"module",scripts:{dev:"vite",build:"vite build"},
    dependencies:{react:"^19","react-dom":"^19",extra:"1"},
    devDependencies:{vite:"^8","@vitejs/plugin-react":"^6"}};
  p.put("package.json",JSON.stringify(pkg));
  p.put("pnpm-lock.yaml","lockfileVersion: '9.0'");
  p.put("vite.config.ts",`import { defineConfig } from "vite";
    import react from "@vitejs/plugin-react";
    export default defineConfig({ plugins: [react()] });`);
  p.put("index.html",'<div id="root"></div><script type="module" src="/src/main.tsx"></script>');
  const main=`import {createRoot} from "react-dom/client";
    import App from "./App";
    createRoot(document.getElementById("root")!).render(<App/>);`;
  p.put("src/main.tsx",main);
  p.put("src/App.tsx",'import logo from "./assets/logo.png"; export default function App(){return <img src={logo}/>;}');
  p.put("src/assets/logo.png");
  p.put("public/favicon.ico");
  p.put("src/assets/spare.png");
  p.put("src/Old.tsx","export default function Old(){return <div/>}");
  return {...p,pkg,main};
}

test("CI uses the Vite HTML entry and static JSX imports for private source and image evidence",t=>{
  const {put,check,main}=viteClient(t);
  const report=check(1,"--ci");
  assert.deepEqual(report.findings.filter(x=>x.confidence==="high").map(x=>x.file).sort(),
    ["src/Old.tsx","src/assets/spare.png"]);
  assert.ok(report.findings.some(x=>x.category==="dependencies"&&x.detail==="extra"&&x.confidence==="review"));
  assert.ok(!report.findings.some(x=>x.file==="public/favicon.ico"));
  put("src/main.tsx",main+'\nimport "./Old"; import "./assets/spare.png";');
  assert.equal(check(1,"--ci").findings.some(x=>x.category==="files"&&x.file.startsWith("src/")),false);
  put("src/main.tsx",main);
  put("src/Old.tsx","// unused-check:ignore-file external\nexport const x=0");
  put(".unused-check-ignore","src/assets/spare.png # external");
  assert.ok(check(1,"--ci").findings.every(x=>x.confidence==="review"));
});

test("CI flags uncertain Vite boundaries for review, including suppressed uncertainty",t=>{
  const {put,check,main,pkg}=viteClient(t);
  for(const code of ['import(path)','import.meta.glob(pattern)','new URL(path,import.meta.url)',
    'import "./missing"','// unused-check:ignore-file\nimport(path)']){
    put("src/main.tsx",main+"\n"+code);
    assert.ok(check(1,"--ci").findings.some(x=>x.file==="src/Old.tsx"&&x.confidence==="review"));
  }
  put("src/main.tsx",main);
  for(const change of [{private:false},{exports:"./src/Old.tsx"},{scripts:{...pkg.scripts,prebuild:"node generate"}}]){
    put("package.json",JSON.stringify({...pkg,...change}));
    assert.ok(check(1,"--ci").findings.every(x=>x.confidence==="review"));
  }
  put("package.json",JSON.stringify(pkg));
  put("vite.config.ts","export default {plugins:[custom()]}");
  assert.ok(check(1,"--ci").findings.some(x=>x.detail.includes("vite.config.ts")));
});

test("CI filters only the named detection and reports obsolete exceptions without changing reachability",t=>{
  const {put,check}=project(t);
  put("package.json",'{"private":true,"main":"src/main.ts"}');
  put("src/main.ts","import(first);\nimport(second);");
  put("src/old.ts",'// unused-check:ignore-file external client\nimport "./other";');
  put("src/other.ts","export const x=1;");
  put(".unused-check-ignore","uncertain:1 src/main.ts # 実行時に選択\n");
  const r=check(1,"--ci");
  assert.deepEqual(r.findings.map(x=>[x.file,x.line]),[["src/other.ts",null]]);
  assert.deepEqual(r.ignores.map(x=>[x.reason,x.matches]),[["実行時に選択",0],["external client",1]]);
  put(".unused-check-ignore","uncertain:1 src/main.ts # runtime\nuncertain:2 src/main.ts # remote\nsrc/other.ts # external");
  assert.equal(check(0,"--ci").ignores.length,4);
  put("src/main.ts",'import "./old";');
  const obsolete=check(1,"--ci");
  assert.equal(obsolete.ignores.filter(x=>x.review).length,4);
  assert.deepEqual(obsolete.findings.map(x=>x.detail),["x"]);
  put("src/old.ts","// unused-check:ignore-file");
  put(".unused-check-ignore","** # all\nuncertain **/*.ts # all\nsrc/other.ts\nignore .unused-check-ignore # bypass");
  assert.equal(check(1,"--ci").findings.filter(x=>x.category==="ignore").length,5);
});

test("CI distinguishes local-only and unused exports and scopes dependency exceptions by name",t=>{
  const {put,check,main}=viteClient(t);
  put("src/main.tsx",main+'\nimport "./values";');
  put("src/values.ts","export const local=1; const use=local;\nexport const spare=3;\nexport type Old=string;");
  put(".unused-check-ignore","dependencies=extra package.json # runtime dependency\nexports=spare src/values.ts # external consumer");
  const r=check(1,"--ci");
  assert.deepEqual(r.ignores.map(x=>x.matches),[1,1]);
  assert.ok(r.findings.some(x=>x.detail==="local"&&x.confidence==="review"));
  assert.ok(r.findings.some(x=>x.detail==="Old"&&x.confidence==="high"&&x.line===3));
  assert.ok(r.findings.some(x=>x.file==="src/Old.tsx"));
});

test("CI follows the JSX binding and keeps a shadowing parameter uncertain",t=>{
  const {put,check}=viteClient(t);
  const r=check(1,"--ci");
  assert.ok(!r.findings.some(x=>x.category==="uncertain"||x.detail==="react"));
  put("src/App.tsx",'import logo from "./assets/logo.png";\nexport default function App(logo){return <img src={logo}/>;}');
  assert.ok(check(1).unresolved.some(x=>x[1]===2));
  put("src/App.tsx",'import "./absent";');
  assert.ok(check(1,"--ci").findings.some(x=>x.category==="unresolved"&&x.line===1));
});

test("CI records static JSX imports, fixed hosts and fragments without accepting unknown bindings",t=>{
  const {put,check}=project(t);
  put("package.json",'{"main":"src/view.tsx"}');
  put("vite.config.ts","export default {}");
  put("src/web.ts",'export const page="https://example.invalid/path"; export const local="/logo.svg";');
  put("src/a.svg");put("src/b.svg");put("src/old.svg");
  const code=[
    'import {page as target,local} from "./web";',
    'import a from "./a.svg?inline"; import b from "./b.svg";',
    'const view=<><img src={a}/><img src={b}/><a href={target}/></>;',
    'const jump=<a href={`#day/${id}`}/>;',
    'const ref=<a href={`https://example.invalid/items/${id}`}/>;consume(view,jump,ref,local);'
  ];
  put("src/view.tsx",code.join("\n"));
  const r=check(1,"--ci");
  assert.deepEqual(r.findings.map(x=>x.file),["src/old.svg"]);
  assert.deepEqual(r.referenceEvidence.map(x=>x.kind),["asset-import","asset-import","imported-http","fragment","absolute-http"]);
  put("src/view.tsx",[...code,'const dyn=<a href={`https://${host}/`}/>;',
    'const site=<a href={local}/>;','function shadow(a){return <img src={a}/>}',
    'import raw from "./b.svg?raw";const el=<img src={raw}/>;',
    'const path=<a href={`/${id}`}/>;'].join("\n"));
  assert.deepEqual(check(1).unresolved.map(x=>x[1]),[6,7,8,9,10]);
});

test("CI traces module-relative const URL and distinguishes object URLs from overridden names",t=>{
  const {put,check}=project(t);
  put("package.json",'{"main":"src/main.js"}');
  put("src/live.png");
  put("src/main.js",[
    'const path="./live.png";new URL(path,import.meta.url);',
    'const url=URL.createObjectURL(file);media.src=url;',
    'function shadow(URL){media.src=URL.createObjectURL(file)} consume(shadow);',
    'new URL(path,base);','new URL(unknown,import.meta.url);',
    'const gone="./gone.png";new URL(gone,import.meta.url);'
  ].join("\n"));
  const r=check(0,"--ci");
  assert.deepEqual(r.referenceEvidence.map(x=>x.kind),["module-url","object-url"]);
  assert.deepEqual(check(0).unresolved.map(x=>x[1]),[3,4,5,6]);
});

test("CI recognizes newly allocated temp paths only through bound Node functions and safe segments",t=>{
  const {put,check}=project(t);
  put("package.json",'{"main":"main.js"}');
  const code=['import {mkdtempSync,readFileSync as read} from "node:fs";',
    'import {tmpdir} from "node:os";import {join as j} from "node:path";',
    'const dir=mkdtempSync(j(tmpdir(),"trace-"));const file=j(dir,"out.json");read(file);'];
  put("main.js",code.join("\n"));
  assert.equal(check(0,"--ci").referenceEvidence[0].kind,"mkdtemp");
  put("main.js",[...code,'read(j(dir,"..","input.json"));','read(j(dir,name));',
    'function local(j){read(j(dir,"test"))}','function f(dir){read(j(dir,"x"))} consume(local,f);'].join("\n"));
  assert.deepEqual(check(0).unresolved.map(x=>x[1]),[4,5,6,7]);
});

test("CI reports local use separately and never equates writer commands with a resolved import",t=>{
  const {put,check}=project(t);
  put("package.json",JSON.stringify({main:"index.ts",scripts:{build:"vite build && node scripts/write.mjs"}}));
  put("scripts/write.mjs",'import {writeFileSync} from "node:fs";writeFileSync("out.js","");');
  put("index.ts",'import "./lib";import "./out";');
  put("lib.ts","export type Inner=string;export const outside=1; const local:Inner='x';");
  const r=check(1,"--ci","--verify-outputs");
  assert.ok(r.findings.some(x=>x.detail==="Inner"&&x.usedLocally));
  assert.ok(r.findings.some(x=>x.detail==="outside"&&!x.usedLocally));
  assert.ok(r.findings.some(x=>x.category==="unresolved"));
  assert.deepEqual(r.possibleOutputs.map(x=>[x.importLine,x.buildStep,x.status]),[[1,2,"missing"]]);
  put("package.json",JSON.stringify({main:"index.ts",scripts:{build:"node scripts/write.mjs || echo failed"}}));
  assert.equal(check(1,"--ci").possibleOutputs[0]?.buildStep,undefined);
});

test("CI only associates path-compatible dynamic references with actual candidates",t=>{
  const {put,check}=project(t);
  put("package.json",'{"main":"src/app.tsx"}');
  put("src/app.tsx",[
    'import {readFileSync} from "node:fs";',
    'const logo=<Logo src={g[s].logo}/>;',
    'readFileSync(`images/${name}.png`);',
    'const cat=<img src={`/images/${id}.png`}/>;',
    'import(`./pages/${page}.ts`);consume(logo,cat);'
  ].join("\n"));
  assert.equal(check(0,"--ci").errors,0);
  put("images/cat.png");put("images/cat.jpg");put("public/images/fox.png");
  put("src/pages/index.ts","export const page=1;");
  put("src/pages/side.ts","export const side=1;");
  const r=check(1,"--ci");
  assert.equal(r.errors,5);
  const lines=f=>r.findings.find(x=>x.file===f).possibleReferences?.map(x=>x.line);
  assert.deepEqual(lines("images/cat.png"),[3]);
  assert.deepEqual(lines("public/images/fox.png"),[4]);
  assert.equal(lines("images/cat.jpg"),undefined);
  assert.deepEqual(lines("src/pages/side.ts"),[5]);
  put("src/app.tsx",'const image=<Logo src={g[s].logo}/>; import "./missing";');
  const staticIssue=check(1,"--ci");
  assert.ok(staticIssue.findings.some(x=>x.category==="unresolved"));
  assert.ok(staticIssue.findings.every(x=>!x.possibleReferences));
});

test("export preview and explicit application preserve internal type usage, runtime declarations and CRLF",t=>{
  const {put,cwd,check,inspect}=project(t);
  put("package.json",'{"private":true,"type":"module","main":"src/main.ts"}');
  put("src/main.ts",'import {type Entry,live} from "./storage.ts";\ntype Result=Entry;\nconst use=live;');
  const file="src/storage.ts";
  const text=["export type EpisodePlayback = { position: number; played: boolean };","export type Entry = { playback: EpisodePlayback; };",
    "export const hidden=1;","export function helper(){return hidden;}","export const live=helper;",""].join("\r\n");
  put(file,text);
  const read=()=>readFileSync(join(cwd,file),"utf8");
  const typecheck=()=>execFileSync(process.execPath,[join(here,"../node_modules/typescript/bin/tsc"),
    "--noEmit","--skipLibCheck","--strict","--allowImportingTsExtensions","--module","nodenext","src/main.ts"],{cwd});
  const fix="--fix-exports="+file;
  const preview=check(0,"--preview-exports="+file);
  assert.equal(preview.applied,false);
  assert.deepEqual(preview.edits.map(x=>[x.name,x.line]),[["EpisodePlayback",1],["hidden",3],["helper",4]]);
  const before=inspect(1,"--ci").findings;
  assert.deepEqual(before.filter(x=>x.category!=="local").map(x=>x.detail).sort(),["EpisodePlayback","helper","hidden"]);
  assert.equal(read(),text);
  typecheck();
  assert.equal(inspect(0,fix).applied,true);
  assert.equal(read(),text.replace(/export(?= type Episode| const hidden| function helper)/g,""));
  typecheck();
  const after=inspect(1,"--ci").findings;
  assert.deepEqual(after,before.filter(x=>x.category==="local"));
  assert.deepEqual(after.map(x=>x.detail).sort(),["Result","use"]);
  assert.deepEqual(inspect(0,fix).edits,[]);
});

test("export fix refuses last TS marker, public APIs, re-exports, dynamic consumers and unsafe paths",t=>{
  const {put,cwd}=project(t);
  const pkg={private:true,type:"module",main:"src/main.ts"};
  const src="src/lib.ts",option="--fix-exports="+src;
  const main='import {live} from "./lib.ts";';
  const safe='export const x=1;export const live=x;';
  const reject=(...args)=>{
    const before=readFileSync(join(cwd,src));
    const r=spawnSync(native,["--project",...args],{cwd,encoding:"utf8",env:localEnv});
    assert.equal(r.status,2,r.stdout);
    assert.deepEqual(readFileSync(join(cwd,src)),before);
    return r.stderr;
  };
  for(const [entry,lib,change] of [
    ['import "./lib.ts";',"export type Only=string;",{}],
    [main,safe,{private:false}],[main,safe,{exports:"./src/lib.ts"}],
    [main,safe,{scripts:{build:"vite build"}}],
    ['export { live } from "./lib.ts";',safe,{}],
    [main,"export const live=1; export default live;",{}],
    [main,"export const live=1,x=2;",{}],
    [main,"export interface T{} export interface T{} export const live=1;",{}],
    [main+" import(path);",safe,{}],[main+" import.meta.glob('./*');",safe,{}],
    [main+" import * as ns from './lib.ts';",safe,{}],
  ]){
    put("package.json",JSON.stringify({...pkg,...change}));put(src,lib);put("src/main.ts",entry);
    execFileSync("git",["add","."],{cwd});
    const error=reject(option);
    if(lib.includes("Only"))assert.match(error,/module scope/);
  }
  put("src/main.ts",main);
  execFileSync("git",["add","."],{cwd});
  reject("--ci",option);reject(option,"--ci");reject("--fix-exports=../lib.ts");reject("--fix-exports=src/main.ts");
  put(src,safe+"\n");reject(option);
  put(src,safe);
  if(process.platform!=="win32"){
    chmodSync(join(cwd,src),0o444);
    try{reject(option);}finally{chmodSync(join(cwd,src),0o644);}
  }
  put("src/untracked.ts",safe);
  reject("--fix-exports=src/untracked.ts");reject(option);
});

test("export fix refuses symlinks",{skip:process.platform==="win32"},t=>{
  const {put,cwd}=project(t);
  put("package.json",'{"private":true,"type":"module","main":"src/main.js"}');
  put("src/main.js",'import {live} from "./link.js";');
  const original='export const x=1;export const live=x;';
  put("src/real.js",original);
  symlinkSync("real.js",join(cwd,"src/link.js"));
  execFileSync("git",["add","."],{cwd});
  assert.equal(spawnSync(native,["--project","--fix-exports=src/link.js"],{cwd}).status,2);
  assert.equal(readFileSync(join(cwd,"src/real.js"),"utf8"),original);
});

test("生成予定の名前と実ファイルの状態を区別し、未解決 import は残す",t=>{
  const {put,check,inspect,cwd}=project(t);
  put("package.json",JSON.stringify({private:true,main:"server/worker.ts",scripts:{build:"node scripts/build.mjs"}}));
  put("server/worker.ts",'import {assets as files} from "../.worker/assets";console.log(files);');
  const writer=[
    'import {mkdirSync,writeFileSync as write} from "node:fs";',
    'mkdirSync(".worker",{recursive:true});const entries=[["icon","data"]];',
    'write(".worker/assets.js",`export const assets=new Map(${JSON.stringify(entries)});\\n`);'
  ].join("\n");
  put("scripts/build.mjs",writer);
  const args=["--ci","--verify-outputs"];
  const before=check(1,...args);
  const output=before.possibleOutputs[0];
  assert.deepEqual(output,{file:"server/worker.ts",specifier:"../.worker/assets",output:".worker/assets.js",
    writer:"scripts/build.mjs",line:3,writerEntry:"package.json script",buildStep:1,importLine:1,
    requestedNames:["assets"],templateExport:"assets",namedImportsMatch:true,status:"missing"});
  assert.ok(before.findings.some(x=>x.category==="unresolved"));
  // 同じ実行順と予定名でも、条件次第で生成されない。名前だけで解決済みにしない。
  put("scripts/build.mjs",writer.replace('write(".worker/', 'if(false) write(".worker/'));
  const conditional=inspect(1,...args);
  assert.equal(conditional.possibleOutputs[0].namedImportsMatch,true);
  assert.equal(conditional.possibleOutputs[0].buildStep,1);
  assert.ok(conditional.findings.some(x=>x.category==="unresolved" && x.detail==="../.worker/assets"));
  put("scripts/build.mjs",writer);
  execFileSync(process.execPath,["scripts/build.mjs"],{cwd});
  const path=join(cwd,output.output);
  assert.equal(readFileSync(path,"utf8"),'export const assets=new Map([["icon","data"]]);\n');
  utimesSync(path,10000,10000);
  const after=inspect(1,...args);
  assert.deepEqual(after.findings,before.findings);
  assert.deepEqual(after.possibleOutputs,[{...output,status:"present",writerModifiedAfterOutput:true}]);
  put("server/worker.ts",'import {assets,other} from "../.worker/assets";');
  assert.equal(inspect(1,...args).possibleOutputs[0].namedImportsMatch,false);
  for(const code of ["const JSON={stringify(){return 0}};"+writer,
    writer.replace("JSON.stringify(entries)","entries"),writer.replace("new Map","new Set"),writer+writer.split("\n")[2]]){
    put("scripts/build.mjs",code);
    const item=inspect(1,...args).possibleOutputs[0];
    assert.equal(item.templateExport,undefined);
    assert.equal(item.namedImportsMatch,undefined);
  }
});

test("内部利用の行は同じ束縛だけを集計し、同名の引数や公開指定を含めない",t=>{
  const {put,check}=project(t);
  put("package.json",'{"private":true,"main":"main.ts"}');
  put("main.ts",'import "./lib";');
  put("lib.ts",["export type T=string;","export function reply(){}","const a:T='';",
    "function f(reply:()=>void){reply()}","reply();reply();","reply();"].join("\r\n"));
  const {findings}=check(1,"--ci");
  assert.deepEqual(findings.find(x=>x.detail==="T").localUseLines,[3]);
  assert.deepEqual(findings.find(x=>x.detail==="reply").localUseLines,[5,6]);
});

test("引用符の有無にかかわらず明示されたアイコンだけを JS・Rust・CI で追跡する",t=>{
  const {cwd,put,check,inspect}=project(t);
  put("package.json",'{"scripts":{"build":"vite build"}}');
  for(const dir of ["public","static"]){
    for(const name of ["brand.png","spare.png","favicon.ico"])put(dir+"/"+name);
  }
  for(const [config,dir] of [['{}',"public"],['{publicDir:"static"}',"static"],["{publicDir:false}",null]]){
    put("vite.config.ts","export default "+config);
    for(const quote of ['"',"'",""]){
      put("index.html",`<link rel=icon href=${quote}/brand.png${quote}>`);
      const graph=check(1);
      const ci=inspect(1,"--ci");
      const js=spawnSync(process.execPath,[join(here,"../src/cli.mjs"),"--strict-assets"],{cwd,encoding:"utf8"});
      assert.equal(js.status,1,js.stderr);
      const assets=JSON.parse(js.stdout).assets;
      const expected=["public","static"].flatMap(d=>["brand.png","spare.png","favicon.ico"].map(n=>d+"/"+n))
        .filter(file=>file!==dir+"/brand.png").sort();
      assert.deepEqual(assets.unusedSuspects,expected);
      assert.deepEqual(graph.unused,expected);
      assert.deepEqual(ci.findings.filter(x=>x.category==="files").map(x=>x.file).sort(),expected);
      if(dir){
        assert.equal(assets.used[dir+"/brand.png"].at(-1).file,dir+"/brand.png");
        assert.ok(graph.edges.some(([from,to,why])=>from==="index.html" && to===dir+"/brand.png" && why==="HTML"));
      }
    }
  }
  put("vite.config.ts","export default {}");
  put("index.html",`<LINK title='demo href=/spare.png >' HREF = /brand.png?v=1 REL="shortcut ICON">`);
  assert.ok(check(1).edges.some(([from,to])=>from==="index.html" && to==="public/brand.png"));
  assert.ok(inspect(1).unused.includes("public/spare.png"));
});

test("Git の除外は追跡外の相対 import だけに適用し、未生成・実在で結果を変えない",t=>{
  const {cwd,put,inspect}=project(t);
  put("package.json",'{"private":true,"main":"server/worker.ts"}');
  put("server/worker.ts",'import {assets} from "../.worker/assets";');
  put("server/old.ts","export const old=1;");
  execFileSync("git",["add","."],{cwd});
  put(".gitignore",".worker/\nserver/old.ts\n");
  put("server/.gitignore","out/*.js\n!out/required.js\n");
  put("server/worker.ts",[
    'import {assets} from "../.worker/assets";','import "./out/ignored file.js";',
    'import "./out/required.js";','import "../.wroker/assets";','import "./local.js";'
  ].join("\n"));
  execFileSync("git",["add","."],{cwd});
  const js=()=>{
    const p=spawnSync(process.execPath,[join(here,"../src/cli.mjs"),"--strict-assets"],{cwd,encoding:"utf8"});
    assert.equal(p.status,1,p.stderr);
    return JSON.parse(p.stdout);
  };
  const ignored=["../.worker/assets","./out/ignored file.js"].sort();
  const missing=["./out/required.js","../.wroker/assets","./local.js"].sort();
  const names=items=>items.map(x=>x.specifier).sort();
  for(const present of [false,true]){
    if(present){
      put(".worker/assets.js","invalid JavaScript !");
      put("server/out/ignored file.js","invalid JavaScript !");
      put("server/local.js","export const local=1;");
    }
    const r=inspect(1,"--ci");
    assert.deepEqual(names(r.gitIgnoredImports),ignored);
    assert.deepEqual(r.findings.filter(x=>x.category==="unresolved").map(x=>x.detail).sort(),missing);
    assert.ok(r.findings.some(x=>x.file==="server/old.ts" && x.category==="files"));
    const projectReport=inspect(1);
    assert.deepEqual(projectReport.staticImports.unresolved.map(x=>x[1]).sort(),missing);
    const {assets,modules}=js();
    assert.ok(assets.unusedSuspects.includes("server/old.ts"));
    assert.deepEqual(names(modules.gitIgnoredImports),ignored);
    assert.deepEqual(names(modules.unresolvedImportCandidates),missing);
  }
});

test("未生成の Git 除外パスへの import だけでは CI を止めない",t=>{
  const {put,check}=project(t);
  put("package.json",'{"main":"server/worker.ts"}');
  put(".gitignore",".worker/\n");
  put("server/worker.ts",'import { assets } from "../.worker/assets";consume(assets);');
  const r=check(0,"--ci");
  assert.equal(r.errors,0);
  assert.deepEqual(r.gitIgnoredImports,[{file:"server/worker.ts",specifier:"../.worker/assets"}]);
});

const vitePackage={private:true,type:"module",scripts:{build:"vite build"},devDependencies:{vite:"^8"}};
const viteFiles={
  "package.json":JSON.stringify(vitePackage),
  "pnpm-lock.yaml":"lockfileVersion: '9.0'",
  "index.html":'<script type="module" src="/src/main.ts"></script>',
  "src/main.ts":'import {type Library, live} from "./lib.ts";type View=Library;const value=live;',
  "src/lib.ts":[
    "export type Progress = { offset: number; complete: boolean };",
    "export type Library = { selected: string; items: Record<string, Progress>; };",
    "export const live=1;"
  ].join("\n"),
  "src/old.ts":"export const old=1;"
};

test("非公開 Vite で内部の辞書に使う型だけを非公開にし、孤立ファイルは消さない",t=>{
  const {cwd,inspect,unchanged,git}=committed(t,viteFiles);
  const checkTypes=()=>execFileSync(process.execPath,[join(here,"../node_modules/typescript/bin/tsc"),
    "--noEmit","--strict","--skipLibCheck","--module","esnext","--moduleResolution","bundler",
    "--allowImportingTsExtensions","src/main.ts"],{cwd});
  const before=inspect(1,"--ci");
  assert.ok(before.findings.some(v=>v.detail==="Progress" && v.usedLocally));
  checkTypes();
  const preview=inspect(0,"--preview");
  unchanged();
  assert.deepEqual(preview.changes,[{file:"src/lib.ts",action:"remove-export",
    edits:[{name:"Progress",line:1,byte:0,remove:"export"}]}]);
  assert.deepEqual(inspect(0,"--autofix"),{...preview,applied:true});
  assert.equal(readFileSync(join(cwd,"src/lib.ts"),"utf8"),viteFiles["src/lib.ts"].slice(6));
  assert.equal(git("diff","--name-only").trim(),"src/lib.ts");
  assert.deepEqual(inspect(1,"--ci").findings,before.findings.filter(v=>v.detail!=="Progress"));
  checkTypes();
  assert.deepEqual(inspect(0,"--autofix").changes,[]);
});

test("Vite の公開 API・最後のモジュール識別子・未確定の利用先・除外は変更しない",t=>{
  for(const change of [
    {"package.json":JSON.stringify({...vitePackage,private:false})},
    {"package.json":JSON.stringify({...vitePackage,exports:"./src/lib.ts"})},
    {"vite.config.ts":"export default {plugins:[custom()]};"},
    {"src/main.ts":'import "./lib.ts";',"src/lib.ts":"export type Only=string;type Use=Only;"},
    {"src/main.ts":viteFiles["src/main.ts"]+"import(path);"},
    {"src/main.ts":viteFiles["src/main.ts"]+'export {type Progress} from "./lib.ts";'},
    {"src/main.ts":viteFiles["src/main.ts"]+'import type {Progress} from "./lib.ts";type Use=Progress;'},
    {"src/main.ts":viteFiles["src/main.ts"]+"export type Entry=number;type Use=Entry;",
     "src/lib.ts":viteFiles["src/lib.ts"].slice(6)},
    {".unused-check-ignore":"types=Progress src/lib.ts # shared contract"},
    {"src/lib.ts":"// unused-check:ignore-file shared contract\n"+viteFiles["src/lib.ts"]}
  ]){
    const {run,unchanged}=committed(t,{...viteFiles,...change});
    const r=run("--autofix");
    assert.ok(r.status===2 || (r.status===0 && !JSON.parse(r.stdout).applied),r.stdout);
    unchanged();
  }
});

test("内部で使われる応答・判定・検証・実行環境の関数は Vite の型修正から除く",t=>{
  for(const [name,code] of [
    ["respond","export function respond(data: string){return new Response(data)} export function live(){return respond('ok')}"],
    ["denied","export function denied(host:string){return host.endsWith('.invalid')} export function live(xs:string[]){return xs.some(x=>denied(x))}"],
    ["validShape","export function validShape(obj,allowed){return Object.keys(obj).every(k=>allowed.has(k))} export function live(a,b){return validShape(a,b)&&a.ready}"],
    ["settings","export function settings(env){return {active:env.MODE==='on'}} export function live(env){settings(env);return settings(env).active}"]
  ]){
    const js=name==="validShape" || name==="settings";
    const file=js?"src/tool.mjs":"src/lib.ts";
    const entry=js?'import {live} from "./tool.mjs";':'import {live} from "./lib.ts";';
    const {inspect,run,unchanged}=committed(t,{...viteFiles,"src/main.ts":entry+"const call=live;",[file]:code});
    assert.ok(inspect(1,"--ci").findings.some(v=>v.file===file && v.detail===name && v.usedLocally));
    if(js)assert.equal(run("--autofix").status,2);
    else assert.deepEqual(inspect(0,"--autofix").changes,[]);
    unchanged();
  }
});

const reactManifest={
  private:true,type:"module",scripts:{build:"vite build",typecheck:"tsc --noEmit",dev:"vite"},
  dependencies:{react:"1.0.0","react-dom":"1.0.0"},
  devDependencies:{vite:"1.0.0",typescript:"1.0.0","@vitejs/plugin-react":"1.0.0"}
};
const reactApp={
  "package.json":JSON.stringify(reactManifest),
  "index.html":'<div id="root"></div><script type="module" src="/src/start.tsx"></script>',
  "tsconfig.json":JSON.stringify({compilerOptions:{strict:true,noEmit:true,module:"ESNext",moduleResolution:"Bundler",jsx:"react-jsx"},include:["src"]}),
  "vite.config.ts":'import { defineConfig } from "vite"; import react from "@vitejs/plugin-react"; export default defineConfig({plugins:[react()]});',
  "src/start.tsx":'import { createRoot } from "react-dom/client"; import React from "react"; import { read } from "./state"; createRoot(document.body).render(React.createElement("span",null,read().size));',
  "src/state.ts":"export type Progress = { offset: number; complete: boolean };\r\nexport function read() { return new Map<string, Progress>(); }\r\n"
};

test("React の静的入口から使う型別名だけを変更し、実行時の関数と改行を残す",t=>{
  const {inspect,unchanged,cwd,git}=committed(t,reactApp,false);
  const plan=inspect(0,"--preview");
  unchanged();
  assert.equal(plan.changes.length,1);
  assert.deepEqual(plan.changes[0].edits,[{name:"Progress",line:1,byte:0,remove:"export"}]);
  assert.deepEqual(inspect(0,"--autofix"),{...plan,applied:true});
  assert.equal(readFileSync(join(cwd,"src/state.ts"),"utf8"),reactApp["src/state.ts"].slice(6));
  assert.equal(git("diff","--name-only").trim(),"src/state.ts");
  assert.deepEqual(inspect(0,"--ci").findings,[]);
  assert.deepEqual(inspect(0,"--autofix").changes,[]);
});

test("React でも外部公開・未知の入力・除外・最後の識別子を保護する",t=>{
  const manifest=changes=>({"package.json":JSON.stringify({...reactManifest,...changes})});
  const entry=reactApp["src/start.tsx"];
  for(const change of [
    manifest({private:false}),manifest({exports:"./src/state.ts"}),
    manifest({scripts:{...reactManifest.scripts,prebuild:"node generator.js"}}),
    manifest({devDependencies:{...reactManifest.devDependencies,transform:"1.0.0"}}),
    {"vite.config.ts":reactApp["vite.config.ts"].replace("react()","react(),{name:'extra',transform(){}}")},
    {"src/start.tsx":entry+"import(name);"},
    {"src/start.tsx":entry+'export * from "./state";'},
    {"src/start.tsx":entry+'import type { Progress } from "./state";'},
    {"src/start.tsx":entry.replace("createRoot(document.body).render","console.log")},
    {"src/state.ts":reactApp["src/state.ts"].replace("export function","function"),"src/start.tsx":entry.replace('import { read }','import').replace("read().size","0")},
    {".unused-check-ignore":"src/state.ts # 外部の型利用"},
    {"src/state.ts":reactApp["src/state.ts"]+"// unused-check:ignore-file 外部の型利用"}
  ]){
    const {run,unchanged}=committed(t,{...reactApp,...change},false);
    const result=run("--autofix");
    if(result.status===0)assert.deepEqual(JSON.parse(result.stdout).changes,[]);
    else assert.equal(result.status,2,result.stderr);
    unchanged();
  }
  const {run,unchanged,put}=committed(t,reactApp,false);
  put("src/untracked.ts","import type { Progress } from './state';");
  assert.equal(run("--autofix").status,2);
  unchanged();
});

test("Vite の開発サーバー・出力フックと入力変換を区別する",t=>{
  const config=[
    'import { defineConfig } from "vite";',
    'import react from "@vitejs/plugin-react";',
    'import { local } from "./server/local.ts";',
    'export default defineConfig({plugins:[react(),local(),{name:"meta",apply:"build",enforce:"post",generateBundle(){this.emitFile({type:"asset",fileName:"meta.txt",source:"ok"});}}]});'
  ].join("\n");
  const server='export function local(){return {name:"serve",configureServer(){}}}';
  for(const [vite,plugin,allowed] of [
    [config,server,true],
    [config,server.replace("configureServer","transform"),false],
    [config.replace("generateBundle","resolveId"),server,false],
    [config.replace('type:"asset"','type:"chunk"'),server,false],
    [config.replace("plugins:",'build:{lib:{}},plugins:'),server,false],
  ]){
    const {run,unchanged}=committed(t,{...reactApp,"vite.config.ts":vite,"server/local.ts":plugin},false);
    const preview=run("--preview");
    assert.equal(preview.status,allowed?0:2,preview.stderr||preview.stdout);
    if(allowed)assert.equal(JSON.parse(preview.stdout).changes.length,1);
    unchanged();
  }
});

const helperPath="server/check.ts";
const helperApp={
  ...reactApp,
  "package.json":JSON.stringify({...reactManifest,
    scripts:{...reactManifest.scripts,test:"vitest run server"},
    devDependencies:{...reactManifest.devDependencies,vitest:"1.0.0"}}),
  "tsconfig.json":JSON.stringify({...JSON.parse(reactApp["tsconfig.json"]),include:["src","server","*.config.ts"]}),
  "vite.config.ts":[
    'import { defineConfig } from "vite";',
    'import react from "@vitejs/plugin-react";',
    'import { serve } from "./server/check.ts";',
    'const handle = () => serve("fixture");',
    'const api = {name:"api",configureServer(server){server.middlewares.use(handle);},configurePreviewServer(server){server.middlewares.use(handle);}};',
    'export default defineConfig({plugins:[react(),api]});'
  ].join("\n"),
  "src/state.ts":reactApp["src/state.ts"].slice(7),
  [helperPath]:[
    '// 合成入力だけを扱う',
    'export function valid(value: string) { return value.length > 0; }',
    'export async function serve(value: string) { return valid(value); }'
  ].join("\r\n"),
  "server/check.test.ts":'import { test } from "vitest"; import { serve } from "./check"; test("example",()=>serve("ok"));'
};

test("設定とテストが使う関数を残し、内部で直接呼ぶ補助関数だけ非公開にする",t=>{
  const {inspect,unchanged,cwd,git}=committed(t,helperApp,false);
  const original=helperApp[helperPath];
  assert.equal(inspect(1,"--ci").findings[0].detail,"valid");
  const plan=inspect(0,"--preview");
  unchanged();
  assert.equal(plan.changes.length,1);
  assert.deepEqual(plan.changes[0].edits,[{name:"valid",line:2,byte:Buffer.byteLength(original.split("export")[0]),remove:"export "}]);
  assert.deepEqual(plan.changes[0].localUseLines,[3]);
  assert.deepEqual(inspect(0,"--autofix"),{...plan,applied:true});
  assert.equal(readFileSync(join(cwd,helperPath),"utf8"),original.replace("export function","function"));
  assert.equal(git("diff","--name-only").trim(),helperPath);
  assert.deepEqual(inspect(0,"--ci").findings,[]);
  assert.deepEqual(inspect(0,"--autofix").changes,[]);
});

test("同名の束縛・間接利用・外部公開・不明な入口を持つサーバー関数は変更しない",t=>{
  const file=helperApp[helperPath],config=helperApp["vite.config.ts"],unit=helperApp["server/check.test.ts"];
  for(const change of [
    {[helperPath]:file.replace("return valid","{ const valid = () => false; valid(); } return valid")},
    {[helperPath]:file.replace("return valid","const callback=valid; return callback")},
    {[helperPath]:file.replace("export async","async")},
    {[helperPath]:file+"\nexport default serve;"},
    {"src/start.tsx":reactApp["src/start.tsx"]+"import(name);"},
    {"src/start.tsx":reactApp["src/start.tsx"]+'export * from "../server/check";'},
    {"server/check.test.ts":unit+'import * as api from "./check"; console.log(api);'},
    {"server/check.test.ts":unit.replace("serve(\"ok\")","true")},
    {"vite.config.ts":config.replace("configureServer","transform")},
    {"vite.config.ts":config.replace("react(),api","react()")},
    {"tsconfig.json":reactApp["tsconfig.json"]},
    {"package.json":JSON.stringify({...JSON.parse(helperApp["package.json"]),exports:"./server/check.ts"})},
    {".unused-check-ignore":helperPath+" # 外部ツールが参照"},
    {[helperPath]:"// unused-check:ignore-file 外部利用\n"+file}
  ]){
    const {run,unchanged}=committed(t,{...helperApp,...change},false);
    const result=run("--autofix");
    if(result.status===0)assert.deepEqual(JSON.parse(result.stdout).changes,[]);
    else assert.equal(result.status,2,result.stderr);
    unchanged();
  }
});

const workflowApp={
  "package.json":JSON.stringify({type:"module",private:true}),
  "src/main.ts":"const ready=true;",
  "index.html":'<script type="module" src="/src/main.ts"></script>',
  ".github/workflows/test.yml":"on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node tools/run.mjs\n      - run: node tools/run.test.mjs\n",
  "tools/run.mjs":'import { execute } from "./lib/main.mjs"; if (import.meta.main) execute();',
  "tools/run.test.mjs":'import test from "node:test"; import { execute } from "./lib/main.mjs"; test("fixture",()=>execute());',
  "tools/lib/main.mjs":'import { check } from "./validate.mjs";\nexport function normalize(x){return x.trim()}\nexport function execute(){return check(normalize("ok"))}',
  "tools/lib/validate.mjs":'// テスト入力\r\nexport function valid(x){return x.length>0}\r\nexport function check(x){return valid(x)}'
};
test("通常のワークフローとテストからたどれる別々の補助関数を同時に非公開にする",t=>{
  const {cwd,inspect,unchanged,git}=committed(t,workflowApp,false);
  assert.equal(inspect(1,"--ci").errors,2);
  const plan=inspect(0,"--preview");
  unchanged();
  assert.deepEqual(plan.changes.map(c=>c.edits[0].name).sort(),["normalize","valid"]);
  assert.deepEqual(inspect(0,"--autofix"),{...plan,applied:true});
  for(const c of plan.changes){
    assert.equal(c.action,"remove-export");
    assert.equal(readFileSync(join(cwd,c.file),"utf8"),workflowApp[c.file].replace("export function","function"));
  }
  assert.equal(git("diff","--cached","--name-only"),"");
  assert.equal(inspect(0,"--ci").errors,0);
  assert.deepEqual(inspect(0,"--autofix").changes,[]);
});

test("公開・動的な利用・除外・入口や束縛の不一致はワークフロー修正全体を止める",t=>{
  const cli=workflowApp["tools/run.mjs"],file="tools/lib/validate.mjs",source=workflowApp[file];
  for(const change of [
    {"package.json":JSON.stringify({private:true,type:"module",exports:"./tools/lib/validate.mjs"})},
    {"package.json":JSON.stringify({private:false,type:"module"})},
    {"tools/run.mjs":cli.replace("import.meta.main","true")},
    {"tools/run.mjs":cli+'import(name);'},
    {"tools/run.mjs":cli+'export * from "./lib/validate.mjs";'},
    {"tools/run.mjs":cli+'import * as mod from "./lib/validate.mjs";console.log(mod);'},
    {"tools/run.test.mjs":'import test from "node:test";test("x",()=>{});'},
    {[file]:source.replace("return valid(x)","const handler=valid;return handler(x)")},
    {[file]:source.replace("return valid(x)","{let valid=true;void valid}return valid(x)")},
    {[file]:source.replace("export function check","function check")},
    {[file]:"// unused-check:ignore-file 外部から利用\n"+source},
    {".unused-check-ignore":file+" # 外部から利用"},
    {"vite.config.ts":"export default {plugins:[custom()]};"}
  ]){
    const {run,unchanged}=committed(t,{...workflowApp,...change},false);
    const out=run("--autofix");
    if(out.status===0)assert.deepEqual(JSON.parse(out.stdout).changes,[]);
    else assert.equal(out.status,2,out.stderr);
    unchanged();
  }
  const {put,inspect,git}=committed(t,workflowApp,false);
  put(file,source+"\n");
  assert.deepEqual(inspect(0,"--autofix").changes,[]);
  assert.equal(git("diff","--name-only").trim(),file);
});

test("外部ツールのパス解決と動的なモジュール利用を区別する",t=>{
  for(const [specifier,allowed] of [['"@fixture/tool/bin.js"',true],['name',false],['"./lib/main.mjs"',false]]){
    const files={...workflowApp,
      "package.json":JSON.stringify({private:true,type:"module",devDependencies:{"@fixture/tool":"1.0.0"}}),
      "tools/run.test.mjs":workflowApp["tools/run.test.mjs"]+
        'import { createRequire } from "node:module"; createRequire(import.meta.url).resolve('+specifier+');'
    };
    const {run,unchanged}=committed(t,files,false);
    const result=run("--preview");
    assert.equal(result.status,allowed?0:2,result.stderr||result.stdout);
    if(allowed)assert.equal(JSON.parse(result.stdout).changes.length,2);
    unchanged();
  }
});

const workerPackage={...reactManifest,scripts:{build:"vite build && node scripts/pack.mjs",test:"vitest run tests",typecheck:"tsc --noEmit"},
  devDependencies:{...reactManifest.devDependencies,vitest:"1.0.0"}};
const workerApp={
  ...reactApp,
  "src/state.ts":reactApp["src/state.ts"].slice(7),
  "package.json":JSON.stringify(workerPackage),
  "tsconfig.json":JSON.stringify({...JSON.parse(reactApp["tsconfig.json"]),include:["src","server","tests","*.config.ts"]}),
  ".github/workflows/test.yml":"on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pnpm typecheck\n      - run: pnpm test\n      - run: pnpm build\n",
  "wrangler.jsonc":JSON.stringify({main:".output/entry.mjs"}),
  "vite.config.ts":[
    'import react from "@vitejs/plugin-react";',
    'import { build, defineConfig } from "vite";',
    'export default defineConfig({build:{manifest:true},plugins:[react(),{name:"local",configureServer(){return build({configFile:false,build:{ssr:"server/worker.ts",write:false}})}}]});'
  ].join("\n"),
  "scripts/pack.mjs":[
    'import { mkdirSync, writeFileSync } from "node:fs";',
    'mkdirSync(".output",{recursive:true});',
    'const files={};',
    'writeFileSync(".output/entry.mjs",`import worker from "../server/worker.ts";const files=${JSON.stringify(files)};export default {fetch(req,env){return worker.fetch(req,env,files)}};`);'
  ].join("\n"),
  "server/worker.ts":'import { Router } from "./routes.ts"; export default {fetch(){return new Router().run(true)}};',
  "server/routes.ts":'// 応答\r\nexport function respond(code:number){return new Response(null,{status:code})}\r\nexport class Router {run(ok:boolean){\r\nif(ok)return respond(200);\r\nreturn respond(404)}}',
  "tests/routes.test.ts":'import entry from "../server/worker.ts";void entry;import {test} from "vitest"; import { Router } from "../server/routes.ts"; test("example",()=>{new Router().run(false)});'
};

test("Worker とテストが生成するクラスの内部呼び出しと公開を維持する",t=>{
  const {inspect,cwd,unchanged,git}=committed(t,workerApp,false);
  const before=inspect(1,"--ci");
  assert.equal(before.findings[0].detail,"respond");
  const plan=inspect(0,"--preview");
  unchanged();
  const [item]=plan.changes;
  assert.equal(plan.changes.length,1);
  assert.equal(item.class,"Router");
  assert.equal(item.entry,"server/worker.ts");
  assert.deepEqual(item.localUseLines,[4,5]);
  assert.deepEqual(item.edits,[{name:"respond",line:2,byte:Buffer.byteLength("// 応答\r\n"),remove:"export "}]);
  assert.deepEqual(inspect(0,"--autofix"),{...plan,applied:true});
  assert.equal(git("diff","--name-only").trim(),"server/routes.ts");
  assert.equal(readFileSync(join(cwd,item.file),"utf8"),workerApp[item.file].replace("export function","function"));
  assert.equal(inspect(0,"--ci").errors,0);
  assert.deepEqual(inspect(0,"--autofix").changes,[]);
});

test("Worker の生成契約、クラス外の利用、公開範囲、動的参照が不確かなら変更しない",t=>{
  const file="server/routes.ts",code=workerApp[file],pack=workerApp["scripts/pack.mjs"],vite=workerApp["vite.config.ts"];
  for(const change of [
    {"package.json":JSON.stringify({...workerPackage,exports:"./server/routes.ts"})},
    {"wrangler.jsonc":JSON.stringify({main:".output/other.mjs"})},
    {"scripts/pack.mjs":pack.replace("writeFileSync(\"","if(flag) writeFileSync(\"")},
    {"scripts/pack.mjs":pack.replace("JSON.stringify(files)","generate()")},
    {"scripts/pack.mjs":pack.replace("worker.fetch","other.fetch")},
    {"wrangler.jsonc":JSON.stringify({main:".output/entry.mjs",env:{staging:{main:"other.ts"}}})},
    {"scripts/pack.mjs":pack.replace("../server/worker.ts","../server/routes.ts")},
    {"vite.config.ts":vite.replace("server/worker.ts","server/routes.ts")},
    {"vite.config.ts":vite.replace("configureServer","transform")},
    {"vite.config.ts":vite.replace("return build","return true}}]});function unused(){return build").replace("}})}}]});","}})}")},
    {"tests/routes.test.ts":workerApp["tests/routes.test.ts"]+'import {createRequire} from "node:module";createRequire(import.meta.url)(path);'},
    {"src/start.tsx":workerApp["src/start.tsx"]+'const load=import.meta.glob;load("../server/*");'},
    {"tests/routes.test.ts":workerApp["tests/routes.test.ts"].replace("new Router().run(false)","void Router")},
    {[file]:code+"\nrespond(400);"},
    {[file]:code.replace("if(ok)","{const respond=()=>1;respond()}if(ok)")},
    {[file]:code.replace("return respond(404)","return respond")},
    {[file]:code.replace("export class","class")},
    {"server/worker.ts":workerApp["server/worker.ts"]+'export * from "./routes.ts";'},
    {"src/start.tsx":workerApp["src/start.tsx"]+"import(name);"},
    {"src/start.tsx":workerApp["src/start.tsx"]+'import.meta.glob("../server/*.ts");'},
    {".unused-check-ignore":file+" # 外部利用"}
  ]){
    const {run,unchanged}=committed(t,{...workerApp,...change},false);
    const result=run("--autofix");
    if(result.status===0)assert.deepEqual(JSON.parse(result.stdout).changes,[]);
    else assert.equal(result.status,2,result.stderr);
    unchanged();
  }
});

test("孤立した定数だけを削除し、同じ形式で利用中の定数を残す",t=>{
  for(const vite of [false,true]){
    const {inspect,git,unchanged}=committed(t,{
      ...(vite?{"index.html":viteFiles["index.html"],"package.json":viteFiles["package.json"]}:{}),
      "src/lib.ts":'export const live="blue";',
      "src/old.ts":'export const old="green";'
    });
    const plan=inspect(0,"--preview");
    unchanged();
    assert.deepEqual(plan.changes.map(x=>[x.file,x.action]),[["src/old.ts","delete"]]);
    assert.deepEqual(inspect(0,"--autofix"),{...plan,applied:true});
    assert.equal(git("diff","--name-only").trim(),"src/old.ts");
    assert.deepEqual(inspect(1,"--ci").findings.map(x=>[x.category,x.detail]),[["localImport","live"]]);
  }
});

test("ハードリンクや追跡後の Git 除外があるファイルは削除しない",t=>{
  for(const linked of [false,true]){
    const {cwd,git,run,unchanged}=committed(t,{"src/lib.ts":"export const live=2;"});
    if(linked)linkSync(join(cwd,"src/old.ts"),join(cwd,".git/linked-copy"));
    else writeFileSync(join(cwd,".git/info/exclude"),"src/old.ts\n");
    assert.equal(run("--autofix").status,2);
    unchanged();
    assert.equal(git("diff","--name-only"),"");
  }
});

const isolatedTypes={
  ...reactApp,
  "src/state.ts":reactApp["src/state.ts"].slice(7).replace("type Progress = { offset: number; complete: boolean };",'import type { Progress } from "./progress";'),
  "src/progress.ts":"export type Progress = { offset: number; complete: boolean };",
  "src/unused-record.ts":"export type UnusedRecord = { offset: number; complete: boolean };"
};
test("React の型専用ファイルを識別し、使用中の型を保護する",t=>{
  const {inspect,unchanged,git}=committed(t,isolatedTypes,false);
  const before=inspect(1,"--ci");
  assert.deepEqual(before.findings.map(x=>[x.file,x.confidence]),[["src/unused-record.ts","high"]]);
  const plan=inspect(0,"--preview");
  unchanged();
  assert.deepEqual(plan.changes,[{action:"delete",file:"src/unused-record.ts",reason:before.findings[0].detail}]);
  assert.deepEqual(inspect(0,"--autofix"),{...plan,applied:true});
  assert.equal(git("diff","--name-only").trim(),"src/unused-record.ts");
  assert.equal(inspect(0,"--ci").errors,0);
  assert.deepEqual(inspect(0,"--autofix").changes,[]);
});
test("型の外部利用や暗黙の入口、動的探索、除外が疑われる構成を保護する",t=>{
  const file="src/unused-record.ts",entry="src/start.tsx",start=isolatedTypes[entry];
  for(const change of [
    {"package.json":JSON.stringify({...reactManifest,private:false})},
    {"package.json":JSON.stringify({...reactManifest,types:file})},
    {"src/test.ts":isolatedTypes[file],[file]:"export type Placeholder = { key: number };"},
    {[entry]:start+'import("./unused-record");'},
    {[entry]:start+'import("./"+name);'},
    {[entry]:start+'import.meta.glob("./*.ts");'},
    {[entry]:start+'export * from "./unused-record";'},
    {[entry]:start+'import "./screen.css";',"src/screen.css":"body{background:url(./unused-record.ts)}"},
    {"public/favicon.ico":"icon"},
    {"src/assets/logo.png":"png"},
    {[file]:isolatedTypes[file]+"\nrun();"},
    {[file]:"// generated\n"+isolatedTypes[file]},
    {[file]:"// unused-check:ignore-file external\n"+isolatedTypes[file]},
    {".unused-check-ignore":file+" # 別のツールで利用"}
  ]){
    const {run,unchanged}=committed(t,{...isolatedTypes,...change},false);
    const result=run("--autofix");
    assert.ok([0,2].includes(result.status),result.stderr);
    unchanged();
  }
});

test("作業ツリーから削除された静的 import 先は未解決として残す",t=>{
  const {cwd,inspect,git}=committed(t);
  rmSync(join(cwd,"src/lib.ts"));
  assert.ok(inspect(1,"--ci").findings.some(row=>row.category==="unresolved" && row.file==="src/main.ts"));
  assert.equal(inspect(0,"--autofix").applied,false);
  assert.equal(git("diff","--name-only").trim(),"src/lib.ts");
});

const pixel=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64");
const assetProject={
  "package.json":JSON.stringify(vitePackage),
  "index.html":viteFiles["index.html"],
  "src/main.ts":'import "./assets/live.css";import badge from "./assets/badge.png";',
  "src/assets/live.css":'.live { color: #063; background-image: url("./live.png"); }',
  "src/assets/spare.css":".spare { color: #036; }",
  "src/assets/live.png":pixel,
  "src/assets/badge.png":pixel,
  "src/assets/spare.png":pixel,
  "public/apple-touch-icon.png":pixel,
  "public/favicon.ico":"icon"
};

test("Vite の孤立した PNG と CSS だけを削除し、直接・間接・暗黙の参照を残す",t=>{
  const {inspect,unchanged,git}=committed(t,assetProject,false);
  const files=["src/assets/spare.css","src/assets/spare.png"];
  const graph=inspect(1);
  assert.deepEqual(graph.unused,files);
  assert.ok(graph.edges.some(([a,b])=>a==="src/assets/live.css" && b==="src/assets/live.png"));
  const report=inspect(1,"--ci");
  assert.deepEqual(report.findings.filter(x=>x.category==="files").map(x=>x.file).sort(),files);
  assert.equal(report.findings.filter(x=>x.confidence==="high").length,2);
  assert.deepEqual(report.findings.filter(x=>x.category==="cssClass").map(x=>x.detail),["live"]);
  const plan=inspect(0,"--preview");
  assert.deepEqual(plan.changes.map(x=>x.file).sort(),files);
  assert.ok(plan.changes.every(x=>x.action==="delete" && x.reason.includes("src/main.ts")));
  unchanged();
  assert.deepEqual(inspect(0,"--autofix"),{...plan,applied:true});
  assert.deepEqual(git("diff","--name-only").trim().split(/\r?\n/),files);
  assert.equal(git("diff","--cached","--name-only"),"");
  assert.deepEqual(inspect(1,"--ci").findings.map(x=>x.detail).sort(),["badge","live"]);
  assert.deepEqual(inspect(1).edges,graph.edges);
  assert.deepEqual(inspect(0,"--autofix").changes,[]);
});

test("Vite の資材を参照に切り替えると削除案からも消える",t=>{
  const {inspect,unchanged}=committed(t,{...assetProject,
    "src/main.ts":assetProject["src/main.ts"]+'import "./assets/spare.css";',
    "src/assets/spare.css":'.spare { background: url("./spare.png"); }'
  },false);
  assert.deepEqual(inspect(1,"--ci").findings.map(x=>x.detail).sort(),["badge","live","spare"]);
  assert.deepEqual(inspect(0,"--autofix").changes,[]);
  unchanged();
});

test("Vite の公開先・動的利用・依存・除外が不明なら資材をまとめて保護する",t=>{
  const entry="src/main.ts",start=assetProject[entry],style="src/assets/spare.css";
  for(const changes of [
    {"package.json":JSON.stringify({...vitePackage,private:false})},
    {"package.json":JSON.stringify({...vitePackage,exports:"./src/assets/spare.css"})},
    {"vite.config.ts":'export default {publicDir:"src/assets"}'},
    {"vite.config.ts":"export default {publicDir:false}"},
    {"public/other.png":pixel},
    {"src/assets/favicon.png":pixel},
    {"src/assets/generated.css":".tag { color: red; }"},
    {"src/assets/spare.png":"not PNG"},
    {"index.html":'<link rel="stylesheet" href="/src/assets/spare.css">'+assetProject["index.html"]},
    {[entry]:start+'import.meta.glob("./assets/*.png");'},
    {[entry]:start+'new URL(`./assets/${name}.png`,import.meta.url);'},
    {[entry]:start+'import "./assets/missing.css";'},
    {[style]:'.old { background: url("./spare.png"); }'},
    {[style]:'.old { background: url("./missing.png"); }'},
    {[style]:'@import "./live.css";'},
    {[style]:'/* unused-check:ignore-file 別のビルドで利用 */ .old { color: red; }'},
    {".unused-check-ignore":"src/assets/spare.png # 手動で利用"}
  ]){
    const {run,unchanged}=committed(t,{...assetProject,...changes},false);
    assert.equal(run("--autofix").status,2,JSON.stringify(changes));
    unchanged();
  }
});

test("Vite の未コミット変更やリンクを資材削除で失わない",t=>{
  const file="src/assets/spare.png";
  const {cwd,put,git,run,inspect}=committed(t,assetProject,false);
  put(file,Buffer.concat([pixel,pixel]));
  assert.equal(inspect(0,"--autofix").applied,false);
  assert.deepEqual(readFileSync(join(cwd,file)),Buffer.concat([pixel,pixel]));
  assert.equal(git("diff","--name-only").trim(),file);
  put(file,pixel);
  linkSync(join(cwd,file),join(cwd,".git/linked-pixel"));
  assert.equal(run("--autofix").status,2);
  assert.equal(git("diff","--name-only"),"");
});

const dotSvg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 12"><circle id="dot" cx="6" cy="6" r="4" fill="#123"/></svg>';
const webp=Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA","base64");
const sprites={
  "package.json":JSON.stringify(vitePackage),"index.html":viteFiles["index.html"],
  "vite.config.ts":'import { defineConfig } from "vite"; export default defineConfig({ publicDir: false });',
  "src/main.ts":'import "./assets/live.css";',
  "src/assets/live.css":'@import "./palette.css"; .hero, .detail:hover { background: url(./sprite.svg#mark) center no-repeat; }',
  "src/assets/palette.css":".title { background: url('./used.webp'); }",
  "src/assets/sprite.svg":'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image href="./live.png"/><use xlink:href="./used.svg#dot"/></svg>',
  "src/assets/live.png":pixel,"src/assets/used.svg":dotSvg,"src/assets/used.webp":webp,
  "src/assets/old.svg":dotSvg,"src/assets/old.webp":webp
};

test("SVG の href と xlink:href、CSS の間接利用は残し、孤立した SVG と WebP だけを外す",t=>{
  const {inspect,git,unchanged}=committed(t,sprites,false);
  const old=["src/assets/old.svg","src/assets/old.webp"];
  const before=inspect(1);
  assert.deepEqual(before.unused,old);
  assert.deepEqual(before.edges.filter(e=>e[2]==="SVG href").map(e=>e[1]).sort(),["src/assets/live.png","src/assets/used.svg"]);
  assert.equal(inspect(1,"--ci").errors,5);
  const plan=inspect(0,"--preview");
  unchanged();
  assert.deepEqual(plan.changes.map(x=>x.file).sort(),old);
  assert.deepEqual(inspect(0,"--autofix"),{...plan,applied:true});
  assert.deepEqual(git("diff","--name-only").trim().split(/\r?\n/),old);
  assert.deepEqual(inspect(1).edges,before.edges);
  assert.deepEqual(inspect(1,"--ci").findings.map(x=>x.detail).sort(),["detail","hero","title"]);
  assert.deepEqual(inspect(0,"--autofix").changes,[]);
  const linked=committed(t,{...sprites,"vite.config.ts":"export default {publicDir:false};",
    "src/main.ts":sprites["src/main.ts"]+'import "./assets/old.svg";import "./assets/old.webp";'
  },false);
  assert.deepEqual(linked.inspect(0,"--autofix").changes,[]);
  linked.unchanged();
});

test("複雑な SVG でも参照の根拠を残し、未知の参照・外部公開・除外では削除しない",t=>{
  const file="src/assets/old.svg",css="src/assets/live.css",config="vite.config.ts";
  for(const change of [
    {"src/assets/sprite.svg":sprites["src/assets/sprite.svg"].replace("</svg>",'<path fill="url(./paint.svg#ink)"/></svg>'),"src/assets/paint.svg":dotSvg},
    {[file]:'<svg><script>fetch(name)</script></svg>'},
    {[file]:'<svg><use href="./missing.svg#id"/></svg>'},
    {[file]:'<svg><image href="https://example.invalid/icon.png"/></svg>'},
    {[file]:'<svg onload="run()"/>'},
    {[file]:'<svg><path></svg>'},
    {[file]:'<!DOCTYPE svg SYSTEM "https://example.invalid/test.dtd"><svg/>'},
    {[file]:'<!-- unused-check:ignore-file 別経路 -->'+dotSvg},
    {"src/assets/old.webp":pixel},
    {"src/main.ts":sprites["src/main.ts"]+'import.meta.glob("./assets/*.svg");'},
    {[css]:sprites[css]+'.old { background: var(--icon); }'},
    {[css]:sprites[css]+'@import "./missing.css";'},
    {[config]:'export default {publicDir:"src/assets"};'},
    {[config]:'export default {publicDir:false,plugins:[custom()]};'},
    {"package.json":JSON.stringify({...vitePackage,exports:"./src/assets/old.svg"})},
    {".unused-check-ignore":file+" # 外部参照"}
  ]){
    const {inspect,run,unchanged}=committed(t,{...sprites,...change},false);
    if(change["src/assets/paint.svg"])assert.ok(inspect(1).edges.some(([a,b])=>a==="src/assets/sprite.svg" && b==="src/assets/paint.svg"));
    assert.equal(run("--autofix").status,2,JSON.stringify(change));
    unchanged();
  }
});

test("SVG の style からだけ参照される CSS は両方の @import 形式で保護する",t=>{
  for(const spec of ['"./palette.css"','url("./palette.css")']){
    const from="src/assets/theme.svg",to="src/assets/palette.css",spare="src/assets/spare.css";
    const {inspect,unchanged,run}=committed(t,{
      "package.json":JSON.stringify(vitePackage),"index.html":viteFiles["index.html"],
      "src/main.ts":'import "./assets/theme.svg";',
      [from]:'<svg xmlns="http://www.w3.org/2000/svg">\n<style>/* @import "./spare.css"; */ @import '+spec+';</style></svg>',
      [to]:".palette { color: red; }",[spare]:".spare { color: blue; }"
    },false);
    const graph=inspect(1);
    assert.deepEqual(graph.unused,[spare]);
    assert.ok(graph.edges.some(([a,b])=>a===from && b===to));
    const report=inspect(1,"--ci");
    assert.deepEqual(report.findings.map(x=>[x.file,x.confidence]),[[spare,"review"]]);
    assert.deepEqual(report.referenceEvidence,[{file:from,line:2,kind:"svg-display-dependent",detail:"./palette.css"}]);
    assert.equal(run("--autofix").status,2);
    unchanged();
  }
});

test("--files はファイルと不正な除外だけで判定し、他分類の除外も照合する",t=>{
  const {cwd,put,check}=project(t);
  put("package.json",'{"private":true,"main":"src/main.ts"}');
  put("src/main.ts",'import "./lib"; import "./missing"; import(name);');
  put("src/lib.ts","export const spare=1;");
  const full=check(1,"--ci");
  assert.deepEqual(full.findings.map(x=>x.category).sort(),["exports","unresolved"]);
  function run(status,...args){
    execFileSync("git",["add","."],{cwd});
    const result=spawnSync(native,["--files",...args],{cwd,encoding:"utf8",env:localEnv});
    assert.equal(result.status,status,result.stderr||result.stdout);
    assert.equal(execFileSync("git",["diff","--name-only"],{cwd,encoding:"utf8"}),"");
    return result.stdout;
  }
  assert.deepEqual(JSON.parse(run(0)).findings,[]);
  put("src/orphan.ts","export const extra=1;");
  put("src/spare.png","asset");
  put(".unused-check-ignore","exports=spare src/lib.ts # 外部利用");
  const files=JSON.parse(run(1));
  assert.equal(files.scope,"files");
  assert.equal(files.errors,2);
  assert.equal(files.ignores[0].matches,1);
  assert.deepEqual(files.findings.map(x=>x.file).sort(),["src/orphan.ts","src/spare.png"]);
  assert.deepEqual(check(1,"--ci","--files"),files);
  assert.match(run(1,"--format=markdown"),/unused-check --files[\s\S]*Errors 2/);
  for(const flag of ["--autofix","--preview","--fix-exports=src/lib.ts","--strict-dynamic","--files"]) run(2,flag);
  put("src/main.ts",'import "./lib"; import "./orphan"; import "./spare.png";');
  assert.equal(JSON.parse(run(0)).errors,0);
  put(".unused-check-ignore","src/lib.ts");
  assert.deepEqual(JSON.parse(run(1)).findings.map(x=>x.category),["ignore"]);
  put(".unused-check-ignore","src/lib.ts # 以前の入口");
  assert.equal(JSON.parse(run(0)).ignores[0].review,true);
  put("src/main.ts","const = ;");
  run(2);
});

test("ローカルの再利用ワークフローから複合アクションと Node 入口をたどる",async t=>{
  const {analyze}=await import("../src/graph.mjs");
  const {put,check,cwd}=project(t);
  const ci=".github/workflows/check.yml",reuse=".github/workflows/reuse.yaml";
  const composite=".github/actions/check/action.yml",dir=".github/actions/task/";
  put("package.json",'{"private":true}');
  put(ci,[
    "on: push","jobs:","  check:","    uses: './"+reuse+"' # 呼び出し",
    "    with:","      uses: ./.github/workflows/unrelated.yml",
    "  remote:","    uses: owner/repo/.github/workflows/unrelated.yml@main"
  ].join("\n"));
  put(reuse,"on:\n  workflow_call:\njobs:\n  run:\n    steps:\n      - uses: ./.github/actions/check");
  put(composite,[
    "runs:","  using: composite","  steps:",
    "    - run: node tools/check.mjs","      shell: bash",
    "    - uses: ./.github/actions/task","      with:","        uses: ./.github/actions/unused"
  ].join("\n"));
  put(dir+"action.yaml",'runs:\n  using: "node24"\n  pre: pre.js\n  main: ./main.js\n  post: post.js');
  put(".github/actions/unused/action.yml","runs:\n  using: composite\n  steps:\n    - run: node dead.js\n      shell: bash");
  put(".github/workflows/unrelated.yml","on: [workflow_call]\njobs:\n  do:\n    steps:\n      - run: node dead.js");
  put(".github/workflows/mixed.yml","on:\n  workflow_call:\n  push:\njobs:\n  do:\n    steps:\n      - run: node mixed.js");
  for(const file of ["tools/check.mjs",dir+"main.js",dir+"pre.js",dir+"post.js","main.js","mixed.js","dead.js"])
    put(file,'throw Error("実行禁止");');
  const expected=[".github/actions/unused/action.yml",".github/workflows/unrelated.yml","dead.js","main.js"];
  const graph=check(1);
  assert.deepEqual(graph.unused,expected);
  assert.deepEqual(analyze(cwd).unusedSuspects,expected);
  assert.deepEqual(check(1,"--files").findings.map(x=>x.file).sort(),expected);
  assert.ok(graph.edges.some(([from,to,why])=>from===ci&&to===reuse&&why==="workflow uses at line 4"));
  assert.ok(graph.edges.some(([from,to])=>from===composite&&to===dir+"action.yaml"));
  assert.ok(check(1,"--no-actions").unused.includes("mixed.js"));
  put(ci,"on: push\njobs:\n  check:\n    uses: ./../"+reuse);
  const detached=check(1).unused;
  assert.deepEqual(detached,analyze(cwd).unusedSuspects);
  for(const path of [reuse,composite,dir+"main.js","tools/check.mjs"])assert.ok(detached.includes(path));
});

test("外部から呼び出せるワークフローは除外後も修正を許可しない",t=>{
  const file=".github/workflows/public.yml";
  const {run,unchanged,inspect}=committed(t,{
    ...workflowApp,
    [file]:"on: workflow_call\njobs:\n  job:\n    steps:\n      - run: node tools/run.mjs",
    ".unused-check-ignore":file+" # 外部リポジトリから利用"
  },false);
  assert.equal(inspect(0,"--files").ignores[0].matches,1);
  for(const flag of ["--preview","--autofix"]){
    const result=run(flag);
    assert.equal(result.status,2);
    assert.match(result.stderr,/external Actions consumers possible/);
    unchanged();
  }
});

test("Actions の cd はステップ内でだけ有効で、ジョブの既定から相対解決する",async t=>{
  const {analyze}=await import("../src/graph.mjs");
  const {put,check,cwd}=project(t);
  const workflow=".github/workflows/ci.yml";
  put("package.json","{}");
  put(workflow,[
    "on: push","jobs:","  test:","    defaults:","      run:","        working-directory: ./app",
    "    steps:","      - run: |","          cd tools","          node check.mjs",
    "      - run: node other.mjs","      - run: cd ../shared && bash test.sh",
    "      - run: cd -- 'with space' && node ./task.js"
  ].join("\n"));
  const used=["app/tools/check.mjs","app/other.mjs","shared/test.sh","app/with space/task.js"];
  const unused=["app/check.mjs","app/task.js","app/test.sh","app/tools/other.mjs","check.mjs"];
  for(const file of [...used,...unused])put(file,file.endsWith(".sh")?"exit 99":'throw Error("実行禁止")');
  const r=check(1);
  assert.deepEqual(r.unused,unused);
  assert.deepEqual(analyze(cwd).unusedSuspects,unused);
  assert.deepEqual(check(1,"--files").findings.map(x=>x.file).sort(),unused);
  assert.ok(r.edges.some(([from,to,why])=>from===workflow&&to===used[0]&&why.includes("in app/tools")));
});

test("npm script の cd はパッケージ基準で、動的な移動や分岐でルートの同名ファイルを使わない",async t=>{
  const {analyze}=await import("../src/graph.mjs");
  const {put,check,cwd}=project(t);
  put("package.json",JSON.stringify({workspaces:["app"]}));
  put("app/package.json",JSON.stringify({name:"app",scripts:{
    run:"cd sub && cd tools && node check.js",
    check:"cd ../tools && bash check.sh",
    decoy:'echo "cd sub && node dead.js"'
  }}));
  const unused=["app/check.js","app/check.sh","app/dead.js","check.js"];
  for(const file of [...unused,"app/sub/tools/check.js","tools/check.sh"])put(file);
  assert.deepEqual(check(1).unused,unused);
  assert.deepEqual(analyze(cwd).unusedSuspects,unused);
  for(const cmd of ['cd "$RUNNER_TEMP" && node check.js',"cd ../escape && node check.js","cd app || node check.js","cd /tmp && node check.js","cd app; node check.js","cd app && node check.js || node check.js"]){
    put(".github/workflows/check.yml","on: push\njobs:\n  test:\n    steps:\n      - run: "+cmd);
    const r=check(1);
    assert.deepEqual(r.unused,unused,cmd);
    assert.deepEqual(analyze(cwd).unusedSuspects,unused,cmd);
    assert.ok(r.unresolved.some(x=>x[2]==="unknown shell directory"),cmd);
  }
});

test("動的な cd 単独は失敗にせず修正の根拠にも使わない",t=>{
  const file=".github/workflows/check.yml";
  for(const cmd of ['cd "$TEMP" && node tools/run.mjs',"cd tools&&node run.mjs"]){
    const {run,inspect,unchanged}=committed(t,{...workflowApp,
      [file]:"on: push\njobs:\n  test:\n    steps:\n      - run: "+cmd
    },false);
    assert.equal(inspect(0,"--files").errors,0);
    for(const flag of ["--preview","--autofix"]){
      const result=run(flag);
      assert.equal(result.status,2);
      assert.match(result.stderr,/unsupported shell directory/);
      unchanged();
    }
  }
});

test("動的な作業場所と未解決の別名は単独で失敗せず、候補にだけ参照元を示す",async t=>{
  const {analyze}=await import("../src/graph.mjs");
  const workflow=".github/workflows/check.yml",target="tools/check.mjs";
  for(const [step,line,reason] of [
    ['run: cd "$TARGET_DIR" && node ./check.mjs',6,"unknown shell directory"],
    ['working-directory: ${{ env.TARGET_DIR }}\n        run: node check.mjs',7,"unknown workflow working-directory"],
    ['run: *missing',6,"unresolved workflow run alias"]
  ]){
    const {cwd,put,check}=project(t);
    put("package.json",'{"private":true,"type":"module"}');
    put(workflow,"on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - "+step);
    assert.deepEqual(check(0).unresolved,[[workflow,line,reason]]);
    assert.deepEqual(check(0,"--ci").findings,[]);
    assert.deepEqual(check(0,"--files").findings,[]);
    assert.deepEqual(analyze(cwd).unusedSuspects,[]);
    put(target,'throw Error("実行禁止");');
    const refs=step==="run: *missing"?undefined:[{file:workflow,line,kind:"script"}];
    const graph=check(1);
    assert.deepEqual(graph.unused,[target]);
    assert.deepEqual(graph.possibleReferences?.[target],refs);
    for(const flag of ["--ci","--files"]){
      const {findings}=check(1,flag);
      assert.equal(findings.length,1);
      assert.equal(findings[0].file,target);
      assert.equal(findings[0].confidence,"review");
      assert.deepEqual(findings[0].possibleReferences,refs);
    }
    const js=analyze(cwd);
    assert.deepEqual(js.unusedSuspects,[target]);
    assert.equal(js.possibleDynamicReferences[target]?.[0].line,refs?.[0].line);
    assert.equal(js.possibleDynamicReferences[target]?.[0].file,refs?.[0].file);
    put(".unused-check-ignore",target+" # 動的な起動を確認済み");
    assert.deepEqual(check(0).diagnostics,[]);
    assert.deepEqual(analyze(cwd).unusedSuspects,[]);
    for(const flag of ["--ci","--files"])assert.equal(check(0,flag).ignores[0].matches,1);
    put("tools/uncheck.mjs","");
    put(target,'import "./uncheck.mjs";');
    put(".unused-check-ignore","files "+target+" # 動的な起動を確認済み");
    assert.deepEqual(check(1).unused,["tools/uncheck.mjs"]);
    assert.deepEqual(analyze(cwd).unusedSuspects,["tools/uncheck.mjs"]);
    for(const flag of ["--ci","--files"]){
      const {findings}=check(1,flag);
      assert.deepEqual(findings.map(x=>x.file),["tools/uncheck.mjs"]);
      assert.equal(findings[0].possibleReferences,undefined);
    }
  }
});

test("静的な作業場所は入口となり、動的な場合は除外後も変更しない",t=>{
  const target="tools/check.mjs",workflow=".github/workflows/check.yml";
  for(const dir of ["./tools","${{ env.TARGET_DIR }}"]){
    const dynamic=dir!=="./tools";
    const {inspect,unchanged,run}=committed(t,{
      "package.json":'{"private":true,"type":"module"}',
      [workflow]:"on: push\njobs:\n  test:\n    steps:\n      - working-directory: "+dir+"\n        run: node check.mjs\n      - run: node tools/entry.test.mjs",
      "tools/entry.test.mjs":'import test from "node:test";test("fixture",()=>{});',
      [target]:'throw Error("実行禁止");',
      ...(dynamic?{".unused-check-ignore":target+" # 外部からも起動"}:{})
    },false);
    assert.deepEqual(inspect(0).unused,[]);
    assert.deepEqual(inspect(0,"--ci").findings,[]);
    for(const flag of ["--preview","--autofix"]){
      const result=run(flag);
      assert.equal(result.status,dynamic?2:0,result.stderr);
      if(dynamic)assert.match(result.stderr,/unsupported shell directory/);
      unchanged();
    }
  }
});

test("理由付きのパターンは対象候補だけに効き、無効な全件除外は拒否する",async t=>{
  const {analyze}=await import("../src/graph.mjs");
  const {put,check,cwd}=project(t);
  put("package.json","{}");
  put("tools/task.mjs","");
  put("spare.png","");
  put(".unused-check-ignore","** # すべて");
  assert.equal(check(1).diagnostics.length,1);
  assert.equal(check(1,"--ci").findings.length,3);
  assert.deepEqual(analyze(cwd).unusedSuspects,["spare.png","tools/task.mjs"]);
  put(".unused-check-ignore","files tools/*.mjs # 外部処理\nuncertain:6 .github/workflows/ci.yml # 旧設定");
  assert.deepEqual(check(1).unused,["spare.png"]);
  const ci=check(1,"--ci");
  assert.deepEqual(ci.findings.map(x=>x.file),["spare.png"]);
  assert.deepEqual(ci.ignores.map(r=>r.review),[false,true]);
  assert.deepEqual(analyze(cwd).unusedSuspects,["spare.png"]);
});

test("Docker アクションの定義だけを参照し、リモート画像や未到達の設定は使わない",async t=>{
  const {analyze}=await import("../src/graph.mjs");
  const {put,check,cwd}=project(t);
  const workflow=".github/workflows/ci.yml",dir=".github/actions/build/",action=dir+"action.yaml";
  put("package.json",'{"private":true}');
  put(workflow,"on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ./.github/actions/build");
  const paths=["Dockerfile",dir+"Dockerfile",dir+"sub/Dockerfile.test",dir+"entry.sh"];
  for(const path of paths)put(path,path.endsWith(".sh")?"exit 99":"FROM scratch");
  for(const [image,target] of [
    ["Dockerfile",paths[1]],["'./sub/Dockerfile.test' # 別の定義",paths[2]],
    ["docker://example.invalid/Dockerfile",null],["${{ inputs.image }}",null],
    ["../../../../Dockerfile",null],["entry.sh",null]
  ]){
    put(action,"runs:\n  using: docker\n  image: "+image+"\n  entrypoint: entry.sh");
    const expected=paths.filter(f=>f!==target).sort();
    const r=check(1);
    assert.deepEqual(r.unused,expected,image);
    assert.deepEqual(analyze(cwd).unusedSuspects,expected,image);
    assert.deepEqual(check(1,"--files").findings.map(x=>x.file).sort(),expected,image);
    if(target)assert.ok(r.edges.some(([from,to,why])=>from===action&&to===target&&why==="action Dockerfile at line 3"));
  }
  put(action,"runs:\n  using: docker\n  image: Dockerfile");
  put(workflow,"on: push\njobs:\n  test:\n    steps:\n      - run: echo test");
  const detached=[action,...paths].sort();
  assert.deepEqual(check(1).unused,detached);
  assert.deepEqual(analyze(cwd).unusedSuspects,detached);
});

test("ローカルアクションの定義がない場合だけ Dockerfile を直接たどる",async t=>{
  const {analyze}=await import("../src/graph.mjs");
  const {cwd,inspect,run,unchanged}=committed(t,{
    "package.json":'{"private":true}',
    ".github/workflows/ci.yml":"on: push\njobs:\n  test:\n    steps:\n      - uses: ./.github/actions/build\n      - uses: ./.github/actions/second",
    ".github/actions/build/Dockerfile":"FROM scratch\nCOPY start.sh /start.sh",
    ".github/actions/build/start.sh":"exit 99",
    ".github/actions/second/dockerfile":"FROM scratch"
  },false);
  assert.deepEqual(inspect(0,"--ci").findings,[]);
  assert.deepEqual(analyze(cwd).unusedSuspects,[]);
  assert.equal(inspect(1,"--no-actions").unused.length,4);
  assert.equal(analyze(cwd,{githubActions:false}).unusedSuspects.length,4);
  for(const flag of ["--preview","--autofix"]){
    assert.equal(run(flag).status,2);
    unchanged();
  }
});

test("Docker アクションはビルド元の固定ファイルだけを COPY / ADD で参照する",async t=>{
  const {analyze}=await import("../src/graph.mjs");
  const {put,check,cwd}=project(t);
  const dir=".github/actions/build/",base=dir+"sub/",docker=base+"Dockerfile.test";
  put("package.json",'{"private":true}');
  put(".github/workflows/ci.yml","on: push\njobs:\n  test:\n    steps:\n      - uses: ./.github/actions/build");
  put(dir+"action.yml","runs:\n  using: docker\n  image: sub/Dockerfile.test");
  const inputs=[base+"run.sh",base+"data.txt"];
  const spare=[dir+"run.sh",base+"stage",base+"remote",base+"dynamic",base+"spare"].sort();
  for(const path of [...inputs,...spare])put(path,"# fixture");
  const source=["FROM scratch","COPY ./run.sh /bin/run","add data.txt /data",
    "COPY --from=build stage /","ADD https://example.invalid/remote /","COPY $dynamic /","# COPY spare /"].join("\n");
  put(docker,source);
  const compare=expected=>{
    const report=check(1);
    assert.deepEqual(analyze(cwd).unusedSuspects,expected);
    assert.deepEqual(report.unused,expected);
    assert.deepEqual(check(1,"--ci").findings.map(x=>x.file).sort(),expected);
  };
  compare(spare);
  assert.ok(check(1).edges.some(([from,to,why])=>from===docker&&to===inputs[0]&&why==="Docker COPY at line 2"));
  put(docker,"FROM scratch\nRUN <<EOF\nCOPY run.sh /\nEOF");
  compare([...inputs,...spare].sort());
  put(docker,source);
  put(base+".dockerignore","run.sh");
  compare([...inputs,...spare].sort());
});

test("npm と Actions の条件分岐では各枝のコマンドを追い、引用やコメントは追わない",async t=>{
  const {analyze}=await import("../src/graph.mjs");
  const {put,check,cwd}=project(t);
  const workflow=".github/workflows/ci.yml";
  put("package.json",JSON.stringify({private:true,scripts:{
    check:'if node test.mjs; then MODE=ci node ok.mjs; elif node retry.mjs; then bash retry.sh; else node fail.mjs; fi',
    loop:"while ! node done.mjs; do node poll.mjs; done; until node ready.mjs; do bash wait.sh; done",
    escaped:"th\\en node quoted.mjs",
    data:'echo "if node quoted.mjs; then node quoted.mjs; fi"; "then" node quoted.mjs'
  }}));
  put(workflow,["on: push","jobs:","  a:","    steps:","      - run: |",
    '          if [ "$CI" = true ]; then node first.mjs',
    '          else node second.mjs; fi # else node unused.mjs'].join("\n"));
  const spare=["quoted.mjs","unused.mjs"];
  for(const f of [...spare,"done.mjs","poll.mjs","ready.mjs","wait.sh","test.mjs","ok.mjs","retry.mjs","retry.sh","fail.mjs","first.mjs","second.mjs"])put(f,f.endsWith(".sh")?"exit 99":"throw Error()");
  const report=check(1);
  assert.deepEqual(report.unused,spare);
  assert.deepEqual(analyze(cwd).unusedSuspects,spare);
  assert.ok(report.edges.some(([from,to])=>from===workflow&&to==="second.mjs"));
  put(".unused-check-ignore","files quoted.mjs # 例示用");
  assert.deepEqual(check(1,"--ci").findings.map(x=>x.file),["unused.mjs"]);
  assert.deepEqual(analyze(cwd).unusedSuspects,["unused.mjs"]);
});

test("条件分岐の途中で移動先が不明なら同名ファイルを使用済みにせず修正も止める",async t=>{
  const workflow=".github/workflows/check.yml";
  const cmd='if [ "$CI" ]; then cd "$TARGET" && node check.mjs; fi';
  for(const candidate of [false,true]){
    const {cwd,run,inspect,unchanged}=committed(t,{...workflowApp,
      [workflow]:"on: push\njobs:\n  test:\n    steps:\n      - run: "+cmd,
      ...(candidate?{"tools/check.mjs":"throw Error()"}:{})
    },false);
    const r=inspect(candidate?1:0,"--files");
    const {analyze}=await import("../src/graph.mjs");
    assert.deepEqual(analyze(cwd).unusedSuspects,candidate?["tools/check.mjs"]:[]);
    assert.deepEqual(r.findings.map(x=>x.file),candidate?["tools/check.mjs"]:[]);
    if(candidate)assert.equal(r.findings[0].possibleReferences[0].file,workflow);
    for(const flag of ["--preview","--autofix"]){
      const result=run(flag);
      assert.equal(result.status,2);
      assert.match(result.stderr,/unsupported shell directory/);
      unchanged();
    }
  }
});

test("条件付き imports は宣言順・要求種別・未使用キーを分けて判定する",async t=>{
  const {analyze}=await import("../src/graph.mjs");
  const {put,check,cwd}=project(t);
  const imports={
    "#a":{import:{development:"./dev.js",default:"./a.js"},default:"./other.js"},
    "#b":{default:"./b.js",import:"./other.js"},
    "#c":{import:"./other.js",require:"./c.cjs"},
    "#d":{types:"./d.d.ts",default:"./other.js"},
    "#unused":{import:{default:"./a.js"},default:"./b.js"},
    "#forward":{import:"external",default:"./a.js"},"#blocked":{default:null},
    "#":{default:"./a.js"},"#/bad":{default:"./a.js"},"#escape":{default:"./../a.js"},"#list":["./b.js"],"#pattern/*/*":{default:"./*.js"}
  };
  put("package.json",JSON.stringify({private:true,main:"index.ts",imports}));
  put("index.ts",'import "#a"; import "#b"; require("#c"); import type { D } from "#d"; const d:D=1;consume(d);');
  for(const f of ["a.js","b.js","c.cjs","other.js","dev.js"])put(f);
  put("d.d.ts","export type D=number;");
  const expected=["dev.js","other.js"];
  const r=check(1),js=analyze(cwd);
  assert.deepEqual(r.unused,expected);
  assert.deepEqual(js.unusedSuspects,expected);
  assert.deepEqual(r.staticImports.subpaths,["#unused"]);
  assert.deepEqual(js.unusedSubpaths.map(x=>x.name),["#unused"]);
  assert.deepEqual(check(1,"--ci").findings.filter(x=>x.category==="subpaths").map(x=>x.detail),["#unused"]);
  put(".unused-check-ignore","subpaths=#unused package.json # 外部ビルド用");
  assert.deepEqual(check(1,"--ci").findings.map(x=>x.file).sort(),expected);
});

test("ワークスペースの条件付きキーをルートと混同せず別条件のファイルを変更しない",async t=>{
  const {analyze}=await import("../src/graph.mjs");
  const imports={"#env":{development:"./dev.js",default:"./prod.js"}};
  const {cwd,inspect,run,unchanged}=committed(t,{
    "package.json":JSON.stringify({private:true,type:"module",main:"index.js",imports,workspaces:["packages/*"]}),
    "index.js":'import "#env";',"dev.js":"export const spare=1;","prod.js":"",
    "packages/lib/package.json":JSON.stringify({name:"lib",imports,main:"main.js"}),
    "packages/lib/main.js":'import "./prod.js";',"packages/lib/prod.js":"","packages/lib/dev.js":""
  },false);
  const report=inspect(1),js=analyze(cwd);
  assert.deepEqual(report.staticImports.subpaths,[]);
  assert.deepEqual(report.workspaceImports["packages/lib/package.json"].subpaths,["#env"]);
  assert.deepEqual(js.unusedSubpaths.map(x=>x.file),["packages/lib/package.json"]);
  assert.deepEqual(report.unused,["dev.js","packages/lib/dev.js"]);
  assert.deepEqual(js.unusedSuspects,report.unused);
  assert.deepEqual(inspect(1,"--condition=development").unused,["packages/lib/dev.js","prod.js"]);
  for(const flag of ["--preview","--autofix"]){
    assert.equal(run(flag).status,2);
    unchanged();
  }
});

test("imports は完全一致と最も具体的なパターンを優先し、選ばれなかったキーだけを報告する",async t=>{
  const {analyze}=await import("../src/graph.mjs");
  const imports={"#lib/*":"./wide/*.js","#lib/ui/*":"./ui/*.js",
    "#lib/ui/*.js":{import:"./src/*.js",default:"./other/*.js"},"#lib/ui/exact.js":"./exact.js",
    "#lib/ui/blocked.js":null};
  const {cwd,inspect,run,unchanged,put,check}=committed(t,{
    "package.json":JSON.stringify({type:"module",private:true,main:"index.js",imports}),
    "index.js":'import "#lib/ui/nested/x.js";import "#lib/ui/exact.js";',
    "exact.js":"","src/nested/x.js":"","src/exact.js":"","src/blocked.js":"",
    "ui/nested/x.js.js":"","wide/ui/nested/x.js.js":"","other/nested/x.js":""
  },false);
  const keys=["#lib/*","#lib/ui/*"];
  const files=["other/nested/x.js","src/blocked.js","src/exact.js","ui/nested/x.js.js","wide/ui/nested/x.js.js"];
  const r=inspect(1),js=analyze(cwd);
  assert.deepEqual(r.unused,files);
  assert.deepEqual(js.unusedSuspects,files);
  assert.deepEqual(r.staticImports.subpaths,keys);
  assert.deepEqual(js.unusedSubpaths.map(x=>x.name),keys);
  for(const flag of ["--preview","--autofix"]){
    assert.equal(run(flag).status,2);
    unchanged();
  }
  put(".unused-check-ignore","subpaths=#lib/* package.json # 外部ビルド用");
  const ci=check(1,"--ci");
  assert.deepEqual(ci.findings.filter(x=>x.category==="subpaths").map(x=>x.detail),["#lib/ui/*"]);
  assert.equal(ci.ignores[0].matches,1);
  put("index.js",'import "#lib/ui/blocked.js";');
  const blocked=check(1);
  assert.ok(blocked.unused.includes("src/blocked.js"));
  assert.ok(analyze(cwd).unusedSuspects.includes("src/blocked.js"));
  assert.equal(blocked.staticImports.unresolved[0][1],"#lib/ui/blocked.js");
});

function usageFixture(){
  return {
    "package.json":JSON.stringify({private:true,type:"module",scripts:{test:"vitest run tests"},
      dependencies:{live:"1",mock:"1",common:"1"},devDependencies:{builder:"1",vitest:"1"}}),
    "index.html":'<script type="module" src="./app.ts"></script>',
    "app.ts":'import {Gateway,prod} from "./server/api"; new Gateway();prod();import "live";import "common";',
    "server/api.ts":"function reply(){return 1}\nexport function prod(){return reply()}\nexport class Gateway{}\nexport function memoryGateway(){}",
    "tests/api.test.ts":'import "mock";import "common";\nimport {memoryGateway as stub,Gateway} from "../server/api";stub();new Gateway();',
    "vite.config.ts":'import "builder";export default {}'
  };
}

test("参照元を調べてもテスト利用は未使用にならず、内部専用の公開と未使用は区別する",t=>{
  const files=usageFixture();
  const {inspect,run,unchanged,put,check}=committed(t,files,false);
  const {usage,...ordinary}=inspect(0,"--usage");
  assert.deepEqual(ordinary,inspect(0));
  const classes=items=>Object.fromEntries(items.map(x=>[x.name,x.classification]));
  assert.deepEqual(classes(usage.exports),{prod:"production",Gateway:"shared",memoryGateway:"testOnly"});
  const mock=usage.exports.find(x=>x.name==="memoryGateway");
  assert.equal(mock.line,4);
  assert.deepEqual(mock.sources,[{file:"tests/api.test.ts",line:2,roles:["test"]}]);
  assert.deepEqual(classes(usage.dependencies),{live:"production",mock:"testOnly",common:"shared",builder:"development",vitest:"testOnly"});
  assert.equal(usage.dependencies.find(x=>x.name==="mock").group,"dependencies");
  assert.deepEqual(inspect(0,"--ci").findings,[]);
  for(const mode of ["--ci","--files","--preview","--autofix"])assert.equal(run("--usage",mode).status,2);
  for(const mode of ["--preview","--autofix"])assert.equal(run(mode).status,2);
  unchanged();
  put("server/api.ts",files["server/api.ts"]+"\nmemoryGateway();");
  const internal=check(0,"--usage").usage.exports.find(x=>x.name==="memoryGateway");
  assert.deepEqual(internal.importRoles,["test"]);
  assert.deepEqual(internal.localUseLines,[5]);
  assert.equal(internal.classification,"shared");
  put("server/api.ts","export "+files["server/api.ts"]+"\nexport const dead=1;");
  const {findings}=check(1,"--ci");
  assert.deepEqual(findings.map(x=>x.detail).sort(),["dead","reply"]);
  assert.deepEqual(findings.find(x=>x.detail==="reply").localUseLines,[2]);
  put("app.ts",files["app.ts"]+'function f(memoryGateway){memoryGateway()} consume(f);');
  assert.equal(classes(check(0,"--usage").usage.exports).memoryGateway,"testOnly");
});

test("公開・間接参照や用途不明の入口からテスト専用と推定しない",t=>{
  const files=usageFixture();
  for(const changes of [
    {"package.json":JSON.stringify({...JSON.parse(files["package.json"]),private:false})},
    {"package.json":JSON.stringify({private:true,scripts:{start:"node tests/api.test.ts",test:"vitest run tests"}})},
    {"app.ts":files["app.ts"]+'import * as api from "./server/api";api.memoryGateway()'},
    {"app.ts":files["app.ts"]+'export * from "./server/api"'},
    {"app.ts":files["app.ts"]+'void import("./server/api")'},
    {"package.json":JSON.stringify({...JSON.parse(files["package.json"]),bin:"app.ts"})},
    {"index.html":"", "package.json":JSON.stringify({...JSON.parse(files["package.json"]),main:"app.ts"})}
  ]){
    const {inspect}=committed(t,{...files,...changes},false);
    assert.equal(inspect(0,"--usage").usage.exports.find(x=>x.name==="memoryGateway").classification,"unknown");
  }
});

test("Worker の生成先とビルドが一致しても再公開の可能性を保持する",t=>{
  const {put,check}=project(t);
  const manifest={private:true,scripts:{build:"vite build && node build.mjs",test:"vitest run tests"}};
  put("package.json",JSON.stringify(manifest));
  put("wrangler.json",'{"main":".worker/index.mjs"}');
  put("build.mjs",'import {writeFileSync} from "node:fs";writeFileSync(".worker/index.mjs",`import worker from "../worker.ts";export {Store} from "../worker.ts";export default worker`);');
  put("worker.ts",'import {Gateway} from "./api";export class Store{};export default new Gateway()');
  put("api.ts","export class Gateway{}");
  put("tests/api.test.ts",'import {Gateway} from "../api";import {Store} from "../worker";new Store();new Gateway()');
  const {usage}=check(0,"--usage");
  assert.equal(usage.entries.find(x=>x.writer==="build.mjs").file,"worker.ts");
  assert.equal(usage.exports.find(x=>x.name==="Gateway").classification,"shared");
  assert.equal(usage.exports.find(x=>x.name==="Store").classification,"unknown");
  manifest.scripts.build="node other.mjs";
  put("package.json",JSON.stringify(manifest));
  assert.ok(!check(1,"--usage").usage.entries.some(x=>x.writer));
});

test("CSS 調査は HTML と TSX を結び、コメントや UI 文字列にある名前を利用と数えない",t=>{
  const files={
    "package.json":'{"private":true}',
    "index.html":`<link href=./page.css rel=stylesheet><script type=module src="./main.tsx"></script>
<style>.embedded, #top {color:#fff}</style>
<main class="embedded" id=top title="class='stale'"></main><!-- <i class="stale"> -->`,
    "page.css":`@import url("./extra.css");
/* .fake { } */
@media screen {.methods.compact, .done,.soon,.news-notice,.empty,#panel {color:#fff}}
.stale,#stale,[title=".fake"]{content:".fake { }";background:#bad}
.added,.second,.removed,.checked,.base,.mode-a,.mode-b,.starter,.two-way{}`,
    "extra.css":'@import "./palette.css";.direct{}',
    "palette.css":"#later{}",
    "main.tsx":`import "./app.css";
document.documentElement.classList.toggle("compact", small);
el.classList.add("added","second");el.classList.remove("removed");el.classList.contains("checked");
const note="stale"; // el.classList.add("stale")
const ui=<section className={panel ? "compact" : "methods"} id={"panel"}>
<i className={done?"done":undefined}/><i className={urgent && "soon"}/>
<i className={notice ? (empty ? "empty news-notice" : "news-notice") : undefined}/>
<p className={\`base mode-\${flag?"a":"b"}\`}>stale</p>
<b className={[starter && "starter", marked && "two-way"].filter(Boolean).join(" ")}/>
<span className="direct app"/></section>`,
    "app.css":".app{}"
  };
  const {inspect,run,unchanged,put,check}=committed(t,files,false);
  const {css,...base}=inspect(1,"--css","--usage");
  assert.deepEqual(base,inspect(1,"--usage"));
  const rows=css.definitions;
  assert.deepEqual(rows.filter(x=>x.status==="candidate").map(x=>[x.kind,x.name]),[["class","stale"],["id","later"],["id","stale"]]);
  assert.deepEqual(rows.filter(x=>x.status==="referenced").map(x=>x.name).sort(),
    "methods compact done soon news-notice empty panel added second removed checked base mode-a mode-b starter two-way embedded top direct app".split(" ").sort());
  assert.deepEqual(rows.find(x=>x.name==="compact").sources[0],{file:"main.tsx",line:2,via:"classList"});
  assert.equal(rows.find(x=>x.name==="embedded").line,2);
  for(const mode of ["--autofix","--preview","--ci","--files"])assert.equal(run("--css",mode).status,2);
  unchanged();
  put("other.html",'<div class="stale" id="later"></div>');
  put("unused.css",".other{}");
  const other=check(1,"--css");
  assert.deepEqual(other.css,css);
  assert.ok(other.unused.includes("unused.css"));
  put("main.tsx",files["main.tsx"]+';el.classList.add("stale");');
  assert.equal(check(1,"--css").css.definitions.find(x=>x.name==="stale"&&x.kind==="class").status,"referenced");
});

test("CSS の動的な補間と外部参照は保留し、ファイル除外と CI は独立させる",t=>{
  const {put,check}=project(t);
  put("package.json",'{"private":true}');
  put("index.html",'<link rel=stylesheet href="main.css"><script type=module src="app.tsx"></script>');
  put("main.css",'.known,.failed,#unmatched{}');
  put("app.tsx",'const view=<i className={`known ${state}`}/>;');
  assert.deepEqual(check(1,"--css").css.definitions.map(x=>[x.name,x.status]),[["failed","unknown"],["known","referenced"],["unmatched","candidate"]]);
  assert.deepEqual(check(1,"--ci").findings.map(x=>x.category),["cssId"]);
  put("main.css",'.known{}');
  assert.deepEqual(check(0,"--ci").findings,[]);
  put("main.css",'@import "https://example.invalid/reset.css";.known,#external{}');
  const external=check(0,"--css").css;
  assert.deepEqual(external.incomplete,["main.css"]);
  assert.equal(external.definitions.find(x=>x.name==="external").status,"unknown");
  put("app.tsx",'import styles from "./panel.module.css";const ui=<p className={styles.title}/>;consume(ui);');
  put("panel.module.css",".title{}");
  put("main.css",".fallback{}");
  const module=check(0,"--css").css;
  assert.deepEqual(module.incomplete,["panel.module.css"]);
  assert.deepEqual(module.definitions.map(x=>x.name),["fallback"]);
  put(".unused-check-ignore","main.css # 外部ウィジェット用");
  assert.equal(check(0,"--css").css.definitions[0].status,"unknown");
  put(".unused-check-ignore","");
  put("main.css","/* unused-check:ignore-file 外部ウィジェット用 */.fallback{}");
  assert.equal(check(0,"--css").css.definitions[0].status,"unknown");
});

test("CSS カスタムプロパティはインライン SVG と setProperty の読み書きを区別する",t=>{
  const {put,check}=project(t);
  put("package.json",'{"private":true}');
  put("index.html",'<link rel=stylesheet href="./shop.css"><script type=module src="./app.tsx"></script>');
  put("app.tsx",'import "./today.css";page.style.setProperty("--ratio",String(r));\nconst view=err && <svg><path fill="var(--accent)" /></svg>;');
  put("shop.css",':root{--accent:red;--old:black}\n'+[1,2,3,4].map(i=>'[data-shop="'+i+'"]{--accent:blue}').join("\n"));
  put("today.css",'div{zoom:var(--ratio);content:"var(--old)"} /* var(--old) */');
  const {definitions}=check(1,"--css").css;
  assert.deepEqual(definitions.filter(x=>x.name==="--accent"&&x.sources[0].file==="app.tsx").map(x=>x.line),[1,2,3,4,5]);
  assert.equal(definitions.find(x=>x.name==="--old").status,"candidate");
  assert.deepEqual(definitions.find(x=>x.name==="--ratio").sources,[{file:"today.css",line:1,via:"var"}]);
});

test("別の SVG 文書とテンプレート、テスト、文字列用の CSS は画面に混ぜない",t=>{
  const {put,check}=project(t);
  put("package.json",JSON.stringify({private:true,scripts:{test:"vitest run tests"},devDependencies:{vitest:"1"}}));
  put("index.html",`<script type=module src="app.tsx"></script><img src="icon.svg">
<template><i class="unused"></i></template><textarea><i id="badge"></i></textarea>
<style>.unused,#badge{color:red}</style>`);
  put("icon.svg",'<svg xmlns="http://www.w3.org/2000/svg"><path id="badge" class="unused"/></svg>');
  put("tests/demo.test.tsx",'const demo=<i className="unused"/>;');
  put("app.tsx",'import text from "./raw.css?raw";console.log(text);');
  put("raw.css",".raw{}");
  const rows=check(1,"--css").css.definitions;
  assert.deepEqual(rows.map(x=>[x.name,x.status]),[["unused","candidate"],["badge","candidate"]]);
  put("app.tsx",'import text from "./raw.css?raw";const icon=<svg><path id="badge" className="unused" /></svg>;consume(icon,text);');
  assert.deepEqual(check(0,"--css").css.definitions.map(x=>x.status),["referenced","referenced"]);
});

test("型のキーを使う動的クラスは、同じ束縛の表示条件で絞る",t=>{
  const {put,check}=project(t);
  put("package.json",'{"private":true}');
  put("index.html",'<script type=module src="row.tsx"></script><style>.base,.busy,.failed,.ready,.old{}</style>');
  const labels='export const labels={busy:"old",failed:"失敗",ready:"完了"};\nexport type State=keyof typeof labels;';
  put("labels.ts",labels);
  const row=`import type { State as Mode } from "./labels";
type Props={status?:Mode};
function Row(props:Props){
  const {status:mode}=props;
  return mode && mode !== "ready" && <i className={\`base \${mode}\`}/>;
} consume(Row);`;
  put("row.tsx",row);
  const read=(code=1)=>check(code,"--css").css.definitions;
  const status=(code)=>Object.fromEntries(read(code).map(r=>[r.name,r.status]));
  assert.deepEqual(status(),{base:"referenced",busy:"referenced",failed:"referenced",ready:"candidate",old:"candidate"});
  assert.deepEqual(read().find(r=>r.name==="busy").sources,[{file:"row.tsx",line:5,via:"JSX keyof",typeFile:"labels.ts",typeLine:2,type:"State"}]);
  put("row.tsx",row.replace('mode !== "ready" && ',''));
  assert.equal(status().ready,"referenced");
  put("row.tsx",row.replace('return mode &&','void mode;return (mode:string) => mode &&'));
  assert.equal(status(0).busy,"unknown");
  put("row.tsx",row);
  put("labels.ts",labels.replace("labels=","labels:Record<string,string>="));
  assert.equal(status(0).old,"unknown");
  put("labels.ts",labels.replace('{busy:', '{...others,busy:'));
  assert.equal(status(0).old,"unknown");
});

test("キーフレームの短縮形は各成分、順序、複数指定、条件付きの利用を区別する",t=>{
  const {put,check}=project(t);
  put("package.json",'{"private":true}');
  put("index.html",'<link rel="stylesheet" href="main.css"><b style="animation-name: inline"></b>');
  put("main.css",`@import "./keys.css";
@media(prefers-reduced-motion:no-preference){
  b {animation: refresh 1s linear infinite, 2s steps(4, end) -1s download 2 alternate both running}
  i {animation: .5s cubic-bezier(.1, .5, .2, .8) spin, spin 300ms ease-out}
}
@media(prefers-reduced-motion:reduce){b{animation:none}}
p{animation-name: "title", none, paused;content:"animation-name: old"}
/* @keyframes fake{} p{animation:1s old} */
body{animation: 1s ease ease, normal 1s normal}`);
  const names=["refresh","download","spin","inline","paused","ease","normal","old","linear","infinite","alternate","running","both","end"];
  put("keys.css",names.map(n=>"@keyframes "+n+" {to{opacity:.4}}").join("\n")+'\n@keyframes "title" {}');
  const {css,...base}=check(1,"--css");
  assert.deepEqual(base,check(1));
  assert.deepEqual(check(1,"--ci").findings.map(x=>x.detail).sort(),names.slice(7).sort());
  const rows=css.definitions.filter(x=>x.kind==="keyframes");
  assert.deepEqual(rows.filter(x=>x.status==="referenced").map(x=>x.name),[...names.slice(0,7),"title"].sort());
  assert.deepEqual(rows.filter(x=>x.status==="candidate").map(x=>x.name),names.slice(7).sort());
  assert.deepEqual(rows.find(x=>x.name==="download").sources,[{file:"main.css",line:3,via:"animation"}]);
});

test("キーフレームは動的な JS や var で保留し、再参照時に静的な根拠を示す",t=>{
  const {put,check}=project(t);
  put("package.json",'{"private":true}');
  const html='<script type=module src="main.tsx"></script><style>@keyframes fade{} @keyframes pulse{} @keyframes other{} @keyframes extra{}';
  put("index.html",html+'i{animation-name:fade,var(--motion)}</style>');
  put("main.tsx",'const note="animation: 1s other";');
  const status=(code=0)=>Object.fromEntries(check(code,"--css").css.definitions.map(r=>[r.name,r.status]));
  assert.deepEqual(status(),{fade:"referenced",pulse:"unknown",other:"unknown",extra:"unknown"});
  put("index.html",html+'</style>');
  put("main.tsx",'el.style.animationName=dynamic;');
  assert.equal(status().other,"unknown");
  put("main.tsx",'el.style.animation="1s fade";el.style.setProperty("animation-name","pulse");const view=<b style={{animationName: ok ? "extra" : "none"}}/>;');
  assert.deepEqual(status(1),{fade:"referenced",pulse:"referenced",other:"candidate",extra:"referenced"});
  assert.deepEqual(check(1,"--ci").findings.map(x=>x.detail),["other"]);
});

test("CSS の具体候補だけを通常と CI で検出し、ファイル単位と区別する",t=>{
  const {put,check,cwd}=project(t);
  put("package.json",'{"private":true}');
  put("index.html",'<link href="app.css" rel=stylesheet><main id="root"></main>');
  const style='.old,#old,#root{}\n:root{--spare:red}\n@keyframes idle{}\n.old{}';
  put("app.css",style);
  const md=code=>{
    const r=spawnSync(native,["--project","--ci","--format=markdown"],{cwd,encoding:"utf8"});
    assert.equal(r.status,code,r.stderr);
    return r.stdout;
  };
  const normal=check(1);
  assert.deepEqual(normal.unused,[]);
  assert.equal(normal.cssCandidates.length,5);
  const errors=check(1,"--ci");
  assert.deepEqual(errors.findings.map(x=>x.category).sort(),["cssClass","cssClass","cssId","cssKeyframes","cssProperty"]);
  assert.ok(errors.findings.every(x=>x.file==="app.css"&&x.confidence==="review"));
  assert.match(md(1),/cssKeyframes .*app.css L3.*idle/);
  assert.equal(check(0,"--files").errors,0);
  put("orphan.css",".never{}");
  assert.deepEqual(check(1,"--ci").findings.filter(x=>x.file==="orphan.css").map(x=>x.category),["files"]);
  const rules=["orphan.css # 手動で読み込む","cssClass:1=old app.css # 埋め込み表示"];
  put(".unused-check-ignore",rules.join("\n"));
  assert.deepEqual(check(1,"--ci").findings.filter(x=>x.category==="cssClass").map(x=>x.line),[4]);
  assert.equal(check(1).cssCandidates.length,4);
  rules.push("cssClass:4=old app.css # 別の表示","cssId=old app.css # 外部リンク","cssProperty=--spare app.css # 外部テーマ","cssKeyframes=idle app.css # 外部アニメーション");
  put(".unused-check-ignore",rules.join("\n"));
  assert.equal(check(0).cssIgnores.length,5);
  assert.ok(check(0,"--ci").ignores.every(x=>x.matches===1&&!x.review));
  assert.ok(check(0,"--files").ignores.every(x=>x.matches===1));
  assert.match(md(0),/active .*cssClass:1=old app.css.*埋め込み表示/);
  put("app.css",style+"\nbody{animation:idle 1s}");
  assert.equal(check(0).cssIgnores.at(-1).review,true);
  assert.equal(check(0,"--ci").ignores.at(-1).matches,0);
  assert.match(md(0),/recheck .*cssKeyframes=idle/);
  for(const bad of ["cssClass=old app.css","cssClass:1 app.css # 同じ行の別名まで除外","cssId=old *.css # 広すぎる"]){
    put(".unused-check-ignore",rules.concat(bad).join("\n"));
    assert.deepEqual(check(1,"--ci").findings.map(x=>x.category),["ignore"]);
    assert.equal(check(1,"--files").errors,1);
  }
});

test("実行時生成は保留し、ファイル除外で定義や他の分類を隠さない",t=>{
  const {put,check,cwd}=project(t);
  put("package.json",'{"private":true}');
  put("index.html",'<link rel=stylesheet href="app.css"><script type=module src="main.ts"></script>');
  put("app.css","/* unused-check:ignore-file 外部公開 */\n.old{}#item{}:root{--tone:red}@keyframes wave{}");
  put(".unused-check-ignore","app.css # 外部公開");
  put("main.ts",'el.className="old"; el.setAttribute("id","item"); getComputedStyle(el).getPropertyValue("--tone");');
  assert.deepEqual(check(1,"--ci").findings.map(x=>x.detail),["wave"]);
  assert.equal(check(1).cssCandidates.length,1);
  for(const code of ["el.innerHTML=html","sheet.insertRule(rule)","el.insertAdjacentHTML(position,html)"]){
    put("main.ts",code);
    const out=check(0,"--ci");
    assert.equal(out.cssDeferred.length,4);
    assert.deepEqual(out.findings,[]);
    assert.deepEqual(check(0).cssDeferred,out.cssDeferred);
    assert.equal(check(0,"--files").cssDeferred,undefined);
  }
  const md=spawnSync(native,["--project","--ci","--format=markdown"],{cwd,encoding:"utf8"});
  assert.equal(md.status,0);
  assert.match(md.stdout,/Errors 0[\s\S]*CSS 判定保留[\s\S]*wave/);
  put("main.ts",'el.innerHTML=html;import "./missing"');
  assert.deepEqual(check(1,"--ci").findings.map(x=>x.category),["unresolved"]);
  put("main.ts","el.innerHTML=html");
  put("app.css","body{}");
  assert.equal(check(0,"--ci").cssDeferred,undefined);
});

test("固定の属性展開と XML の書き込みで CSS の未使用を隠さず、可変の展開は保留する",t=>{
  const {put,check}=project(t);
  put("package.json",'{"private":true}');
  put("index.html",'<style>.old,#old{--unused:1}@keyframes spin{}</style><script type=module src="view.tsx"></script>');
  put("view.tsx",'const attrs=()=>({disabled:true}); const v=<button {...attrs()} style={ok?{visibility:"hidden"}:undefined}/>;parser.write(xml);');
  assert.equal(check(1,"--ci").errors,4);
  put("view.tsx","const v=<button {...props}/>;");
  assert.equal(check(0,"--ci").cssDeferred.length,4);
  put("view.tsx",'const v=<button style={{color:"var(--unused)"}}/>');
  assert.deepEqual(check(1,"--ci").findings.map(x=>x.category).sort(),["cssClass","cssId","cssKeyframes"]);
  put("view.tsx","document.write(markup);");
  assert.equal(check(0,"--ci").cssDeferred.length,4);
});

test("ローカル関数の分割代入と属性の再転送を区別する",t=>{
  const {put,check}=project(t);
  put("package.json",'{"private":true}');
  put("index.html",'<style>.old,#old{--unused:1}@keyframes spin{}</style><script type=module src="view.tsx"></script>');
  put("view.tsx",'function Card({title}){return <p id={title}>{title}</p>} const ui=<Card {...props}/>;');
  const result=check(1,"--ci");
  assert.equal(result.errors,3);
  assert.deepEqual(result.cssDeferred.map(x=>x.kind),["id"]);
  for(const component of [
    "function Card({title,...attrs}){return <p {...attrs}/>}",
    "function Card({title}){return <p {...arguments[0]}/>}",
    "function Card({className}){return <p className={className}/>}",
    "function Card({title}){return <p/>} Card=external;",
    "const Card=external;",
  ]){
    put("view.tsx",component+" const ui=<Card {...props}/>;");
    assert.equal(check(0,"--ci").cssDeferred.length,4);
  }
});

test("追跡できる定数 import 先の利用と不明な読み込みを区別する",t=>{
  const {put,check}=project(t);
  put("package.json",'{"private":true}');
  put("index.html",'<style>.used,.old{}</style><script type=module src="main.js"></script>');
  put("main.js",'const target="./lazy.js"; import(target);');
  put("lazy.js",'el.classList.add("used");');
  assert.deepEqual(check(1,"--ci").findings.map(x=>x.detail),["old"]);
  put("lazy.js",'el.className=runtime;');
  assert.equal(check(0,"--ci").cssDeferred.length,2);
  for(const expr of ['runtime','"/not-tracked.js"']){
    put("main.js",'import "./lazy.js"; const target='+expr+'; import(target);');
    put("lazy.js",'el.classList.add("used");');
    assert.equal(check(0,"--ci").cssDeferred[0].name,"old");
  }
});

test("通常要素への固定文表示と数値の百分率だけでは CSS を保留しない",t=>{
  const {put,check}=project(t);
  put("package.json",'{"private":true}');
  const page=(target,script)=>put("index.html",'<style>.old{--unused:1}</style>'+target+'<script>'+script+'</script><script type=module src="app.tsx"></script>');
  const write='document.getElementById("note").textContent="fixed";';
  const paragraph='<p id="note"></p>';
  page(paragraph,'if(location.protocol==="file:") '+write);
  put("app.tsx",'const ui=<i style={{width:`${amount * 100}%`}}/>');
  assert.equal(check(1,"--ci").errors,2);
  put("app.tsx",'const ui=<i style={{width:`${amount}%`}}/>');
  assert.equal(check(1,"--ci").cssDeferred[0].kind,"property");
  for(const [target,script] of [
    ['<style id="note"></style>',write],
    [paragraph,write+"render()"],
    [paragraph,'if(render()) '+write],
    [paragraph,write.replace("textContent","innerHTML")],
    ["",write],
  ]){
    page(target,script);
    assert.equal(check(0,"--ci").cssDeferred.length,2);
  }
});

test("固定の二択と ID の前後を照合し、動的なクラスの空白や属性転送を推測しない",t=>{
  const {put,check}=project(t);
  put("package.json",'{"private":true}');
  put("index.html",'<style>#a-name,#b-name,#other-name,#user-x-end,#user-x,.other{}</style><script type=module src="app.tsx"></script>');
  put("app.tsx",'const key=ok?"a":"b";\nconst ui=<p id={`${key}-name`} className={`pre-${raw}`}/>;\nconst item=<div id={`user-${raw}-end`}/>;');
  const out=check(1,"--ci");
  assert.deepEqual(out.findings.map(x=>x.detail).sort(),["other-name","user-x"]);
  assert.deepEqual(out.cssDeferred.map(x=>[x.name,x.sources[0].line]),[["other",2],["user-x-end",3]]);
  assert.deepEqual(check(0,"--files").findings,[]);
  put(".unused-check-ignore","cssId=other-name index.html # 外部リンク\ncssId=user-x index.html # 別画面");
  assert.equal(check(0,"--ci").errors,0);
  put(".unused-check-ignore","");
  for(const expr of ['<Card id={`user-${raw}`}/>','<i id={raw}/>','<i id={`${one}-${two}`}/>']){
    put("app.tsx",'const ui='+expr+';const other=<i className="other"/>;');
    assert.equal(check(0,"--ci").cssDeferred.length,5);
  }
});

test("長さの数値演算と可変文字列、var の参照を区別する",t=>{
  const {put,check}=project(t);
  put("package.json",'{"private":true}');
  put("index.html",'<style>body{--unused:1;--used:2}</style><script type=module src="app.tsx"></script>');
  const ui=init=>put("app.tsx",'const width='+init+'; const ui=<i style={{height:ok?`${width}%`:"0%",width:`min(44px, calc(${width}% + 16px))`,color:"var(--used)"}}/>;');
  ui("(100 * start) / total");
  assert.deepEqual(check(1,"--ci").findings.map(x=>x.detail),["--unused"]);
  for(const expr of ["compute()","prefix + value","external"]){
    ui(expr);
    assert.deepEqual(check(0,"--ci").cssDeferred.map(x=>x.name),["--unused"]);
  }
  put("app.tsx",'const width=a/b;const ui=<i style={{height:`calc(var(--used) + ${width}%)`}}/>;');
  assert.deepEqual(check(0,"--ci").cssDeferred.map(x=>x.name),["--unused"]);
});

test("ローカル調査は束縛単位で読み取り・書き込み・自己参照を区別し、既存の判定を変えない",t=>{
  const {cwd,put,check}=project(t);
  put("package.json",'{"private":true,"main":"app.tsx"}');
  const source=[
    'import React, {View, spare as alias, type Shape, type SpareType} from "lib";',
    'import type DefaultType from "types";',
    'import * as ns from "tools";',
    'import "./setup.js";',
    'import {api} from "pkg"; export {api}; export {more} from "pkg";',
    'const hidden = dangerous();',
    'let assigned; assigned=1;',
    'function loop(){return loop()}',
    'type Tree={child:Tree};',
    'class Old {}',
    'interface Empty {}',
    'const {old:renamed,fresh}=data; consume(fresh);',
    'const [first,second]=pair; consume(first);',
    'const {nested:{skip,...rest}}=data; consume(rest);',
    'export function render(arg:Shape, optional?:string){const hidden=arg; return <View value={hidden}/>}',
    'export const publicValue=1; export class Public{}; export type PublicType=string;',
    'const named=2; export {named as exposed};',
    'const forward=3; export default forward;',
  ].join("\n");
  put("app.tsx",source);
  put("setup.js",'throw new Error("not executed")');
  const plain=check(1);
  const {locals,...same}=check(1,"--locals");
  assert.deepEqual(same,plain);
  const candidates=locals.filter(x=>x.status==="candidate");
  assert.deepEqual(candidates.map(x=>x.name).sort(),["alias","SpareType","DefaultType","ns","hidden","assigned","loop","Tree","Old","Empty","renamed","second"].sort());
  const byName=Object.fromEntries(locals.map(x=>[x.name,x]));
  assert.equal(byName.hidden.line,6);
  assert.equal(byName.hidden.hasInitializer,true);
  assert.equal(byName.hidden.scope,"top-level");
  assert.equal(byName.alias.from,"lib");
  assert.equal(byName.SpareType.kind,"typeImport");
  assert.equal(byName.DefaultType.kind,"typeImport");
  assert.equal(byName.assigned.reason,"write-only");
  assert.equal(byName.loop.reason,"self-only");
  assert.equal(byName.Tree.selfReferences,1);
  assert.equal(byName.optional.reason,"parameter-contract");
  assert.equal(byName.skip.reason,"object-rest");
  assert.equal(byName.React.reason,"jsx-runtime");
  assert.deepEqual(check(1,"--locals","--usage","--css").locals,locals);
  for(const mode of ["--ci","--files","--preview","--autofix"]){
    assert.equal(spawnSync(native,["--project","--locals",mode],{cwd,env:localEnv}).status,2);
  }
  assert.equal(readFileSync(join(cwd,"app.tsx"),"utf8"),source);
  put("orphan.ts","export {};const unseen=1;");
  assert.deepEqual(check(1,"--locals").locals,locals);
});

test("同名の型と値、typeof、宣言マージ、公開 API とスコープを区別する",t=>{
  const {put,check}=project(t);
  put("package.json",'{"name":"pkg","exports":"./api.ts","main":"api.ts"}');
  put("api.ts",[
    'type A=string; const A=1; consume(A);',
    'const B=1; type B=number; export type FromType=B;',
    'type C=string; const C=1; export type FromValue=typeof C;',
    'interface Joined {a:string} interface Joined {b:number}',
    'declare const external:number;',
    'export default class Service { constructor(public id:string){} }',
    'export const exposed=1; export function f(){const exposed=2; return external}',
    'import "./global.js";import "./dynamic.js";',
  ].join("\n"));
  put("global.js","var globalHook = 1;");
  put("dynamic.js",'export function run(){const fromEval=1;eval("fromEval")}');
  const rows=check(1,"--locals").locals;
  const found=rows.filter(x=>x.status==="candidate");
  assert.deepEqual(found.map(x=>[x.name,x.kind,x.line]),[["A","type",1],["B","variable",2],["C","type",3],["exposed","variable",7]]);
  assert.equal(found.at(-1).scope,"nested");
  assert.deepEqual(rows.filter(x=>x.status==="deferred").map(x=>x.reason).sort(),["direct-eval","merged-declaration","script-global"]);
});

test("ローカル名の検査は通常・CI・Markdown で一致し、名前と位置を指定した除外を見直す",t=>{
  const {cwd,put,check}=project(t);
  put("package.json",'{"private":true,"main":"app.ts","dependencies":{"lib":"1"}}');
  const src=[
    'import {x as unused, type Row} from "lib";',
    'let stale; stale=2;',
    'function recurse(){return recurse()}',
    'const result=start();',
    'type Spare=Row;',
  ].join("\n");
  put("app.ts",src);
  const normal=check(1);
  const ci=check(1,"--ci");
  assert.equal(ci.errors,5);
  assert.deepEqual(normal.localCandidates.map(x=>x.detail).sort(),ci.findings.map(x=>x.detail).sort());
  const byName=Object.fromEntries(ci.findings.map(x=>[x.detail,x]));
  assert.equal(byName.unused.category,"localImport");
  assert.equal(byName.unused.binding.from,"lib");
  assert.equal(byName.result.binding.hasInitializer,true);
  assert.equal(byName.stale.binding.reason,"write-only");
  assert.equal(byName.recurse.binding.reason,"self-only");
  assert.equal(byName.Spare.binding.kind,"type");
  assert.equal(check(0,"--files").errors,0);
  const md=code=>{
    const p=spawnSync(native,["--project","--ci","--format=markdown"],{cwd,encoding:"utf8"});
    assert.equal(p.status,code,p.stderr);
    return p.stdout;
  };
  assert.match(md(1),/localImport .*app.ts L1.*unused/);
  assert.match(md(1),/write-only/);
  const rules=ci.findings.map(x=>x.category+":"+x.line+"="+x.detail+" app.ts # 検証用に保持");
  put(".unused-check-ignore",rules.join("\n"));
  assert.equal(check(0).localIgnores.length,5);
  assert.equal(check(0,"--locals").locals.length,5);
  for(const mode of ["--ci","--files"])assert.ok(check(0,mode).ignores.every(x=>x.matches===1&&!x.review));
  assert.match(md(0),/active .*localImport:1=unused/);
  put("app.ts",src+'\nconsume(unused,stale,recurse,result);export type Live=Spare;');
  assert.ok(check(0,"--ci").ignores.every(x=>x.matches===0&&x.review));
  assert.ok(check(0).localIgnores.every(x=>x.review));
  assert.match(md(0),/recheck .*localImport:1=unused/);
  for(const rule of ["local=stale app.ts # 行なし","local:2 app.ts # 名前なし","local:2=stale *.ts # 広すぎる","local:2=stale app.ts"]){
    put(".unused-check-ignore",rule);
    assert.equal(check(1,"--ci").findings[0].category,"ignore");
  }
});

test("同じ行の別スコープ、公開 API、暗黙の契約と副作用を保護する",t=>{
  const {put,check}=project(t);
  put("package.json",'{"private":true,"main":"app.ts"}');
  put("app.ts",[
    'import "./start.js";',
    'export function one(_arg){const x=1} export function two(arg){const x=2}',
    'const {_drop,keep}=data; consume(keep);',
    'interface Joined{x:string} interface Joined{y:string}',
    'using handle=acquire();',
    'class Registered {static {register(this)}}',
    '@register class Decorated {}',
  ].join("\n"));
  put("start.js",'throw new Error("実行しない")');
  const out=check(1,"--ci");
  assert.equal(out.errors,2);
  const [a,b]=out.findings;
  assert.notEqual(a.detail,b.detail);
  assert.ok(out.findings.every(x=>x.binding.name==="x"&&x.line===2));
  put(".unused-check-ignore","local:2="+a.detail+" app.ts # 片方のみ");
  assert.deepEqual(check(1,"--ci").findings,[b]);
  assert.deepEqual(check(1).localCandidates.map(x=>x.detail),[b.detail]);
  put("app.ts",'import "./start.js";export function one(_arg){const {_skip,keep}=data; return keep}');
  assert.equal(check(0,"--ci").errors,0);
  assert.equal(check(0).localCandidates,undefined);
  assert.ok(check(0,"--locals").locals.every(x=>x.status==="deferred"));
  put("orphan.ts","export {}; const dead=1");
  assert.deepEqual(check(1,"--ci").findings.map(x=>x.category),["files"]);
  put("orphan.ts","// unused-check:ignore-file 手動用\nexport {}; const dead=1;");
  assert.equal(check(0).localCandidates,undefined);
  assert.equal(check(0,"--ci").errors,0);
  put("app.ts",'import "./orphan.ts";import "./start.js";');
  assert.equal(check(1).localCandidates[0].name,"dead");
  assert.equal(check(1,"--ci").findings[0].detail,"dead");
});

test("使用状況が入れ替わっても同じ行の別スコープへ除外を引き継がない",t=>{
  const {put,check}=project(t);
  put("package.json",'{"private":true,"main":"app.ts"}');
  const source=(a,b)=>`export function one(){const x=1;return ${a}} export function two(){const x=2;return ${b}}`;
  const original=source("0","x");
  put("app.ts",original);
  const first="x@"+original.indexOf("x=1");
  const second="x@"+original.indexOf("x=2");
  assert.equal(check(1).localCandidates[0].detail,first);
  assert.equal(check(1,"--ci").findings[0].detail,first);
  put(".unused-check-ignore","local:1="+first+" app.ts # one だけ保持");
  assert.equal(check(0).localIgnores[0].matches,1);
  assert.equal(check(0,"--ci").ignores[0].matches,1);
  put("app.ts",source("x","0"));
  const normal=check(1),ci=check(1,"--ci");
  assert.deepEqual(normal.localCandidates.map(x=>x.detail),[second]);
  assert.deepEqual(ci.findings.map(x=>x.detail),[second]);
  for(const rule of [normal.localIgnores[0],ci.ignores[0]]){
    assert.equal(rule.matches,0);
    assert.equal(rule.review,true);
  }
});

test("Node の実行引数と import.meta.resolve の束縛を追い、同名の別関数や単なる文字列を除く",t=>{
  const {put,check}=project(t);
  put("package.json",JSON.stringify({private:true,main:"tools/run.mjs",devDependencies:{"@demo/check":"*",spare:"*"}}));
  const setup=[
    'import {execFileSync as run} from "node:child_process";',
    'import {dirname,join as path} from "node:path";',
    'import {fileURLToPath as file} from "node:url";',
    'const dir=dirname(file(import.meta.url));',
  ];
  const uses=[
    'run(process.execPath,[path(dir,"direct.mjs")]);',
    'for(const [cmd,...args] of [[process.execPath,path(dir,"control.mjs")]])run(cmd,[...args]);',
    'import.meta.resolve("@demo/check/bin");',
  ];
  for(const name of ["direct","control","launcher","spare"])put("tools/"+name+".mjs",'throw Error("実行しない")');
  put("tools/direct.mjs",'new URL("./launcher.mjs",import.meta.url)');
  const other=[
    'path(dir,"spare.mjs");',
    'run(process.execPath,["--version",path(dir,"spare.mjs")]);',
    'function shadow(run,path,process){run(process.execPath,[path(dir,"spare.mjs")])}',
    'consume(shadow);other.resolve("spare");',
    'for(const [cmd,...args] of [[process.execPath,path(dir,"spare.mjs")]])consume(cmd,args);',
  ];
  put("tools/run.mjs",[...setup,...uses,...other].join("\n"));
  const r=check(1);
  assert.deepEqual(r.unused,["tools/spare.mjs"]);
  assert.deepEqual(r.staticImports.unusedDependencyCandidates.devDependencies,["spare"]);
  assert.deepEqual(check(1,"--ci").findings.map(x=>x.category).sort(),["devDependencies","files"]);
  put("tools/run.mjs",[...setup,...other].join("\n"));
  assert.deepEqual(check(1).unused,["tools/control.mjs","tools/direct.mjs","tools/launcher.mjs","tools/spare.mjs"]);
  assert.deepEqual(check(1,"--ci").findings.filter(x=>x.category==="devDependencies").map(x=>x.detail).sort(),["@demo/check","spare"]);
});

test("外部コマンドの除外は呼び出し元と実行名に限定し、消失後は見直す",t=>{
  const {put,check}=project(t);
  put("package.json",'{"main":"app.mjs"}');
  const run='import {spawnSync} from "child_process";spawnSync("host-tool");';
  put("app.mjs",run+'spawnSync("other");import "./second.mjs"');
  put("second.mjs",run);
  put(".unused-check-ignore","binaries=host-tool app.mjs # CI のホストに導入済み");
  const result=check(1,"--ci");
  assert.equal(result.ignores[0].matches,1);
  assert.deepEqual(result.findings.map(x=>[x.file,x.detail]).sort(),[["app.mjs","other"],["second.mjs","host-tool"]]);
  put("app.mjs",'import "./second.mjs"');
  assert.equal(check(1,"--ci").ignores[0].review,true);
});

test("画面にだけ残る固定クラスを、CSS・DOM・テストの利用と区別する",t=>{
  const files={
    "package.json":JSON.stringify({private:true,scripts:{test:"vitest run tests"},devDependencies:{vitest:"1"}}),
    "index.html":'<link rel="stylesheet" href="main.css"><script type="module" src="view.tsx"></script>\n<div class="center styled attr"></div>',
    "main.css":'@import "./colors.css"; [class~="attr"]{color:red} /* .center{} */',
    "colors.css":".styled{color:blue}",
    "view.tsx":[
      'const view=<main className="season-section no-stats">',
      '<small className="shared"/>',
      '<div className={"chapters"}/>',
      '<button className="play watch read direct nested list"/>',
      '<Widget className="component"/><x-panel class="custom"/>',
      '<i className={active?"open":"closed"}/></main>;',
      'consume(view,"chapters",item.shared);',
      'el.classList.add("shared");el.classList.contains("read");',
      'el.closest(".watch");document.getElementsByClassName("direct");',
      'el.matches(".nested");el.classList.toggle("list");',
    ].join("\n"),
    "tests/player.test.ts":[
      'page.addStyleTag({content:"html { font-size: 200% }"});',
      'controls.querySelector(".play");',
    ].join("\n"),
  };
  const {put,check,run,unchanged}=committed(t,files,false);
  const report=check(1,"--css");
  const expected=["center","chapters","no-stats","season-section","shared"];
  assert.deepEqual(report.cssCandidates.map(x=>x.name).sort(),expected);
  const play=report.css.classTokens.find(x=>x.name==="play");
  assert.deepEqual(play.sources,[{file:"tests/player.test.ts",line:2}]);
  const result=check(1,"--ci");
  assert.equal(result.errors,5);
  assert.ok(result.findings.every(x=>x.category==="cssClassToken"));
  assert.deepEqual(result.findings.map(x=>x.detail).sort(),expected);
  assert.equal(check(0,"--files").errors,0);
  assert.match(run("--ci","--format=markdown").stdout,/cssClassToken .*index.html L2.*center/);
  for(const flag of ["--preview","--autofix"]){
    assert.equal(run(flag).status,2);
    unchanged();
  }
  const rules=result.findings.map(x=>"cssClassToken:"+x.line+"="+x.detail+" "+x.file+" # 外部から操作");
  put(".unused-check-ignore",rules.join("\n"));
  assert.equal(check(0).cssIgnores.length,5);
  assert.ok(check(0,"--ci").ignores.every(x=>x.matches===1));
  put("main.css",files["main.css"]+"\n.center{}");
  assert.equal(check(0,"--ci").ignores.filter(x=>x.review).length,1);
  put(".unused-check-ignore","cssClassToken:1 view.tsx # 名前なし");
  assert.ok(check(1,"--ci").findings.some(x=>x.category==="ignore"));
});

test("外部スタイル・生成 CSS・クラスを読み得る動的な式だけでは失敗させない",t=>{
  for(const [html,js,extra,deps] of [
    ['<link rel=stylesheet href="https://example.invalid/theme.css">'],
    ['<style>@import "https://example.invalid/theme.css";</style>'],
    ['<style>[class^="wi"]{}</style>'],
    ['<script>document.querySelector(selector)</script>'],
    ["",'import "./ui.module.css"',{"ui.module.css":".local{}"}],
    ["",'import "theme/reset.css"',{},{theme:"1"}],
    ["",'import "tailwindcss"',{},{tailwindcss:"1"}],
    ["","el.classList.contains(key)"],
    ["","document.querySelector(\`.\${key}\`)"],
    ["","page.locator(selector)"],
    ["","consume(el.className)"],
    ["","page.addStyleTag({url:theme})"],
  ]){
    const {put,check}=project(t);
    put("package.json",JSON.stringify({private:true,dependencies:deps}));
    put("index.html",html+'<script type="module" src="view.tsx"></script>');
    put("view.tsx",'const view=<i className="widget"/>;consume(view);'+(js??""));
    for(const [file,text] of Object.entries(extra??{}))put(file,text);
    assert.equal(check(0,"--ci").cssDeferred.some(r=>r.kind==="classToken"&&r.name==="widget"),true,html+js);
    assert.equal(check(0,"--files").cssDeferred,undefined);
  }
});

test("ローカル関数の固定セレクタは別の名前を保留にしない",t=>{
  const {put,check}=project(t);
  put("package.json",'{"private":true}');
  put("index.html",'<main class="spare keep other"></main><script type=module src="app.js"></script>');
  put("app.js",'run(()=>{function select(s){page.locator(s)} select(".keep");const show=k=>page.locator(`.row.${k}`);show("other")});');
  assert.deepEqual(check(1,"--ci").findings.map(x=>x.detail),["spare"]);
  put("app.js",'run(()=>{function select(s){page.locator(s)} select(".keep");pass(select)});');
  assert.equal(check(0,"--ci").cssDeferred.length,3);
});

test("CLI のコマンド位置だけを依存の根拠にし、別スコープや引数は保護しない",t=>{
  const {put,check}=project(t);
  const cli="@ttokutake/unused-check", other="@other/unused-check";
  const pkg={devDependencies:{[cli]:"1.0.0",[other]:"1.0.0"},scripts:{}};
  const script=cmd=>put("package.json",JSON.stringify({...pkg,scripts:{check:cmd}}));
  put("pnpm-lock.yaml","lockfileVersion: '9.0'\n");
  for(const cmd of ["unused-check --files","pnpm exec unused-check --files","npm exec -- unused-check","./node_modules/.bin/unused-check --project"]){
    script(cmd);
    const r=check(0,"--usage");
    assert.deepEqual(r.staticImports.unusedDependencyCandidates.devDependencies,[other]);
    assert.deepEqual(r.usage.dependencies.map(x=>[x.name,x.classification]),[[cli,"development"]]);
    assert.deepEqual(check(1,"--ci").findings.map(x=>x.detail),[other]);
    assert.deepEqual(check(0,"--files").findings,[]);
  }
  for(const cmd of ['echo unused-check','pnpm run unused-check','"unused-check --files"','node ./unused-check','echo ok # unused-check']){
    script(cmd);
    assert.deepEqual(check(1,"--ci").findings.map(x=>x.detail).sort(),[other,cli]);
  }
  pkg.devDependencies[cli]="npm:@other/tool@1.0.0";
  script("unused-check");
  assert.equal(check(1,"--ci").errors,2);
});

test("npm ルートの固定した直接依存の bin を照合し、競合・古い版・入れ子を除く",t=>{
  const {put,check}=project(t);
  const a="@fixture/tools",b="@other/probe",devDependencies={[a]:"1.0.0",[b]:"1.0.0"};
  const entry=bin=>({version:"1.0.0",bin:{[bin]:"bin.js"}});
  const packages={"":{devDependencies},["node_modules/"+a]:entry("probe"),["node_modules/"+b]:entry("other"),
    "node_modules/transitive":entry("probe")};
  const lock=(v=3)=>JSON.stringify({lockfileVersion:v,packages});
  put("package.json",JSON.stringify({devDependencies,scripts:{check:"npm exec -- probe"}}));
  put("nested/package-lock.json",lock());
  for(const v of [2,3]){
    put("package-lock.json",lock(v));
    assert.deepEqual(check(1,"--files").findings.map(x=>x.file),["nested/package-lock.json"]);
    const r=check(1,"--ci");
    assert.deepEqual(r.findings.filter(x=>x.category==="devDependencies").map(x=>x.detail),[b]);
  }
  packages["node_modules/"+b]=entry("probe");
  put("package-lock.json",lock());
  assert.equal(check(1,"--ci").errors,3);
  packages["node_modules/"+b]=entry("other");
  packages["node_modules/"+a].version="0.9.0";
  put("package-lock.json",lock());
  assert.equal(check(1,"--ci").errors,3);
  packages["node_modules/"+a]=entry("probe");
  put("npm-shrinkwrap.json",lock());
  assert.deepEqual(check(1,"--files").findings.map(x=>x.file).sort(),["nested/package-lock.json","package-lock.json"]);
  assert.deepEqual(check(1).staticImports.unusedDependencyCandidates.devDependencies,[b]);
});

test("ローカル HTML への遷移だけが次のページとその資材を到達可能にする",t=>{
  const {put,check}=project(t);
  put("index.html",'<a href="next.html?q=1#top" rel="icon">次へ</a><a href="https://example.invalid/old.html">外部</a><!-- <a href="old.html"> -->');
  put("next.html",'<img src="/card.png"><a href="./index.html">先頭</a>');
  put("old.html",'<img src="/old.png">');
  put("public/card.png");put("public/old.png");
  assert.deepEqual(check(1).unused,["old.html","public/old.png"]);
  put("index.html",'<a data-href="next.html">リンクなし</a>');
  assert.deepEqual(check(1).unused,["next.html","old.html","public/card.png","public/old.png"]);
});

test("JSX では同名引数と区別してルート相対の固定画像を追う",t=>{
  const {put,check}=project(t);
  put("index.html",'<script src="main.tsx"></script>');
  put("main.tsx",[
    'const img="/live.svg";const view=<img src={img}/>;',
    'const path="/spare.svg";function App(path){return <img src={path}/>}',
    'const external="https://example.invalid/spare.svg";const x=<img src={external}/>;'
  ].join("\n"));
  put("public/live.svg","<svg/>");put("public/spare.svg","<svg/>");
  const r=check(1);
  assert.deepEqual(r.unused,["public/spare.svg"]);
  assert.ok(r.unresolved.some(([f,line])=>f==="main.tsx"&&line===2));
});

test("npm script の cat のデータ行とコメントを除き、その後の実行行を残す",t=>{
  const {put,check}=project(t);
  const cmd=["cat <<-'DOC'","\tnode false.js","\tDOC","echo ok # node false.js",
    "node live.js","cat <<END","node false.js","END","node tail.js"].join("\n");
  put("package.json",JSON.stringify({scripts:{check:cmd}}));
  for(const name of ["live","false","tail"])put(name+".js");
  assert.deepEqual(check(1).unused,["false.js"]);
  put("package.json",JSON.stringify({scripts:{check:"echo 'cat <<END'\nnode false.js\n# end"}}));
  assert.deepEqual(check(1).unused,["live.js","tail.js"]);
});

test("候補画像の srcset は src と併用し、data URL と無関係な属性は区別する",t=>{
  const {put,check}=project(t);
  put("index.html",`<picture>
    <source SRCSET='/wide.png 800w, /full.png 1600w'>
    <img src="/fallback.png" srcset="data:image/png;base64,AA 1x, /two.png?v=1 2x, /three.png 3x">
    </picture><img srcset=/solo.png><img srcset="/a,b.png 1.5x, /bare.png, /next.png">
    <img data-srcset="/old.png" alt='srcset="/old.png"'>
    <!-- <img srcset="/old.png"> --><div srcset="/old.png"></div>
    <img srcset="/invalid.png invalid, /empty.png 0w, https://example.invalid/old.png 1x"> `);
  for(const id of ["wide","full","fallback","two","three","solo","a,b","bare","next","old","invalid","empty"])
    put("public/"+id+".png");
  assert.deepEqual(check(1).unused,["public/empty.png","public/invalid.png","public/old.png"]);
  put("index.html",'<img srcset="/old.png 1x, /empty.png 2x, /invalid.png 3x">');
  assert.deepEqual(check(1,"--files").findings.map(x=>x.file).sort(),
    ["a,b","bare","fallback","full","next","solo","three","two","wide"].map(n=>"public/"+n+".png"));
});

test("CSS の閉じ引用符の直後も @import と url を追跡し、文字列とコメントを除く",t=>{
  const {put,check}=project(t);
  put("index.html",'<link rel="stylesheet" href="/src/root.css">');
  put("src/root.css",`@import "./nested.css"; @import url('./more.css');
    body{background:url("./bg.png?x=1"),url('./other.png#id'),url(plain.png)}
    b::after{content:'url("stale.png")'} /* url(stale.png) */`);
  put("src/nested.css",'a{background:url("nested.png")}');
  put("src/more.css","a{mask:url('mask.svg')}");
  for(const path of ["bg.png","other.png","plain.png","nested.png","mask.svg","stale.png"])put("src/"+path);
  assert.deepEqual(check(1).unused,["src/stale.png"]);
  put("src/root.css",'@import "./nested.css";body{background:url("stale.png")}');
  assert.deepEqual(check(1).unused,["src/bg.png","src/mask.svg","src/more.css","src/other.png","src/plain.png"]);
});

test("動的 import は参照位置の const 別名だけをたどり、再代入・同名引数・循環は推測しない",t=>{
  const {put,check}=project(t);
  put("index.html",'<script type="module" src="/entry.js"></script>');
  put("entry.js",`const path="./used.js", target=path; import(target);
    const base="./nested.js", link=base, end=link;import(end);
    const input="./shadow.js";function f(input){const alias=input;import(alias)}
    let mutable="./mutable.js";mutable=other;const changed=mutable;import(changed);
    const a=b,b=a;import(a);`);
  for(const id of ["used","nested","shadow","mutable","old"])put(id+".js","export {}");
  const r=check(1);
  assert.deepEqual(r.unused,["mutable.js","old.js","shadow.js"]);
  assert.deepEqual(r.unresolved,[3,4,5].map(n=>["entry.js",n,"dynamic import"]));
  put("entry.js",'const a="./used.js",b=a;import(b);import("./nested.js");import("./shadow.js");import("./mutable.js");import("./old.js")');
  assert.deepEqual(check(0,"--files").findings,[]);
});
