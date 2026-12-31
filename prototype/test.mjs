// unused-check:keep Native probe test entry in CI
import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import {mkdirSync,mkdtempSync,writeFileSync,renameSync,rmSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname,join,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import test from "node:test";

const here=dirname(fileURLToPath(import.meta.url));
const native=resolve(process.env.CARGO_TARGET_DIR??join(here,"target"),"debug",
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
    const result=spawnSync(native,["--project",...args],{cwd,encoding:"utf8"});
    assert.equal(result.status,expected,result.stderr||result.stdout);
    return JSON.parse(result.stdout);
  }
  return {put,check};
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
    'load(input);'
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

test("packed private platform and launcher install offline without scripts",t=>{
  const root=mkdtempSync(join(tmpdir(),"probe pack "));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const stage=join(root,"stage");
  mkdirSync(stage);
  // A disposable test artifact only. Distribution requires reviewed notices.
  execFileSync(process.execPath,[join(here,"stage.mjs"),native,stage,join(here,"Cargo.toml")]);
  function npm(cwd,...args){
    return execFileSync("npm",args,{cwd,encoding:"utf8",shell:process.platform==="win32",
      env:{...process.env,npm_config_cache:join(root,"cache"),npm_config_offline:"true",npm_config_ignore_scripts:"true",npm_config_audit:"false",npm_config_fund:"false"}});
  }
  for(const pkg of ["cli","native"]){
    const dir=join(stage,pkg);
    const [{filename}]=JSON.parse(npm(dir,"pack","--json"));
    renameSync(join(dir,filename),join(root,pkg+".tgz"));
  }
  writeFileSync(join(root,"package.json"),'{"private":true}');
  npm(root,"install","./cli.tgz","./native.tgz");
  const installed=join(root,"node_modules","@unused-check-probe","cli","launcher.cjs");
  const cwd=join(root,"app");
  mkdirSync(cwd);
  writeFileSync(join(cwd,"index.html"),"<p>entry</p>");
  execFileSync("git",["init","-q"],{cwd});
  execFileSync("git",["add","index.html"],{cwd});
  assert.deepEqual(JSON.parse(execFileSync(process.execPath,[installed,"--project"],{cwd})).unused,[]);
});
