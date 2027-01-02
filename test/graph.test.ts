import type {Result,Report} from "../prototype/reports.ts";
import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import { mkdtempSync,mkdirSync,writeFileSync,symlinkSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname,join } from "node:path";
import { nativeBinary } from "../scripts/native.ts";

function fixture(t:TestContext,files:Record<string,string>){
  const root=mkdtempSync(join(tmpdir(),"usage-fixture-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  execFileSync("git",["init","-q"],{cwd:root});
  function put(name:string,content:string){
    const path=join(root,name);
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,content);
  }
  for(const [name,content] of Object.entries(files))put(name,content);
  function run(...args:string[]){
    execFileSync("git",["add","-f","."],{cwd:root});
    const p=spawnSync(nativeBinary,["--project",...args],{cwd:root,encoding:"utf8"});
    assert.ok(p.status===0||p.status===1,p.stderr||p.error?.message);
    return {status:p.status,data:JSON.parse(p.stdout)};
  }
  function graph(...options:("--no-actions"|"--no-cloudflare")[]):Result{
    const {data}=run(...options);
    return data;
  }
  function ci(expected:number):Report{
    const {status,data}=run("--ci");
    assert.equal(status,expected);
    return data;
  }
  return {root,put,graph,ci};
}

function names(g:Result,category:string){
  return (g.modules.issues[category]??[]).map(x=>x.name).sort();
}
function edge(g:Result,parent:string,child:string){
  assert.ok(g.edges.some(([from,to])=>from===parent && to===child),parent+" → "+child);
}
function lines(g:Result){
  return g.unresolved.map(([,line])=>line);
}


test("HTML・CSS・manifest から実参照だけを追跡する",t=>{
  const f=fixture(t,{
    "package.json":"{}",
    "index.html":'<script type="module" src="/src/main.ts"></script><link rel="icon" href="/favicon.ico"><link rel="manifest" href="/app.webmanifest">',
    "src/main.ts":'import "./root.css";',
    "src/root.css":'@import "./nested.css"; body { background: url("./bg.png?x=1"); }',
    "src/nested.css":'@font-face {src:url("../public/fonts/a.woff2")}',
    "src/bg.png":"image","public/favicon.ico":"icon","public/fonts/a.woff2":"font",
    "public/app.webmanifest":'{"icons":[{"src":"/pwa.png"}]}',"public/pwa.png":"pwa",
    "public/old.png":"old","src/unused.css":'@import "./loop.css";',"src/loop.css":'@import "./unused.css";'
  });
  const g=f.graph();
  assert.deepEqual(g.unused,["public/old.png","src/loop.css","src/unused.css"]);
  edge(g,"index.html","src/main.ts");
  edge(g,"src/main.ts","src/root.css");
  edge(g,"src/root.css","src/bg.png");
  edge(g,"src/nested.css","public/fonts/a.woff2");
  edge(g,"public/app.webmanifest","public/pwa.png");
});

test("Actions と Worker の入口は独立し、旧 keep コメントは除外にならない",t=>{
  const f=fixture(t,{
    "package.json":"{}",
    ".github/workflows/ci.yml":"on: [push]\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ./.github/actions/check\n      - run: bash scripts/test.sh\n  reuse:\n    uses: ./.github/workflows/reuse.yml\n",
    ".github/actions/check/action.yml":"runs:\n  using: composite\n  steps:\n    - run: node scripts/action.mjs\n      shell: bash\n",
    ".github/workflows/reuse.yml":"on: workflow_call\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node scripts/reuse.mjs\n",
    ".github/workflows/unused.yml":"on: workflow_call\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node scripts/dead.mjs\n",
    "scripts/test.sh":"echo ok","scripts/action.mjs":"export {}","scripts/reuse.mjs":"export {}","scripts/dead.mjs":"export {}",
    "wrangler.jsonc":'{// config\n"main":"server/worker.ts","assets":{"directory":"dist"}}',
    "server/worker.ts":'import "./api";',"server/api.ts":"export {}",
    "public/stale.svg":"<svg/>","scripts/manual.sh":"# unused-check:keep User manually runs this for recovery\necho ok"
  });
  const g=f.graph();
  assert.deepEqual(g.unused,[".github/workflows/unused.yml","public/stale.svg","scripts/dead.mjs","scripts/manual.sh"]);
  const off=f.graph("--no-actions","--no-cloudflare");
  for(const file of ["scripts/test.sh","server/worker.ts","scripts/manual.sh"])assert.ok(off.unused.includes(file));
});

test("静的 glob と srcset を追跡し、動的 URL は候補を隠さない",t=>{
  const f=fixture(t,{"index.html":'<script type="module" src="/src/main.ts"></script><img srcset="/1x.png 1x, /2x.png 2x">',
    "src/main.ts":'const images = import.meta.glob("./images/*.png"); const src = fetch("/api");',
    "src/images/one.png":"1","src/images/two.png":"2","public/1x.png":"1","public/2x.png":"2","public/old.png":"old"});
  const g=f.graph();
  assert.deepEqual(g.unused,["public/old.png"]);
  f.put("src/main.ts","new URL(dynamicPath,import.meta.url)");
  const after=f.graph();
  assert.ok(after.unused.includes("public/old.png"));
  assert.deepEqual(after.unresolved,[["src/main.ts",1,"dynamic URL"]]);
});

test("リポジトリ外へのリンクをたどらず、理由付き除外を区別する",t=>{
  const f=fixture(t,{"index.html":"<html/>","public/manual.svg":"<svg/>","public/other.svg":"<svg/>"});
  f.put(".unused-check-ignore","public/manual.svg # external\n");
  const report=f.ci(1);
  assert.ok(report.findings.some(x=>x.file==="public/other.svg"));
  assert.ok(!report.findings.some(x=>x.file==="public/manual.svg"));
  assert.equal(report.ignores[0].matches,1);
  const external=fixture(t,{"external.css":"a{background:url(/other.svg)}"});
  try{symlinkSync(join(external.root,"external.css"),join(f.root,"link.css"),"file")}
  catch(error){
    if(process.platform!=="win32" || !(error instanceof Error && "code" in error && (error.code==="EPERM"||error.code==="EACCES")))throw error;
    t.diagnostic("この環境ではシンボリックリンクを作成できません");
    return;
  }
  f.put("index.html",'<link rel="stylesheet" href="link.css">');
  execFileSync("git",["add","."],{cwd:f.root});
  const unsafe=spawnSync(nativeBinary,["--project","--ci"],{cwd:f.root,encoding:"utf8"});
  assert.equal(unsafe.status,2);
  assert.match(unsafe.stderr,/unsafe input link.css/);
});

test("孤立した CSS はその画像も未使用のままにする",t=>{
  const f=fixture(t,{"index.html":"<html/>","src/dead.css":'body{background:url("dead.png")}',"src/dead.png":"dead"});
  const g=f.graph();
  assert.deepEqual(g.unused,["src/dead.css","src/dead.png"]);
});

test("到達した import に限り未解決・未宣言・循環を判定する",t=>{
  const f=fixture(t,{
    "package.json":'{"name":"fixture","dependencies":{"known":"1.0.0"}}',
    "index.html":'<script type="module" src="/src/a.ts"></script>',
    "src/a.ts":'import "./b"; import "known"; import "missing/pkg"; import "./missing"; import "node:fs";',
    "src/b.ts":'import "./a";',
    "src/c.ts":'import "not-reachable";',
  });
  const g=f.graph();
  assert.deepEqual(g.unused,["src/c.ts"]);
  assert.deepEqual(g.staticImports.unlisted,["missing"]);
  assert.deepEqual(g.staticImports.unresolved,[["src/a.ts","./missing"]]);
  assert.deepEqual(g.modules.cycles,[["src/a.ts","src/b.ts"]]);
});

test("Vitest の対象外と明示した CI コマンドを区別する",t=>{
  const f=fixture(t,{
    "package.json":'{"scripts":{"test":"vitest run src"}}',
    "index.html":"<html/>",
    "src/core.test.ts":"export {}",
    "infra/access/audit.test.mjs":"export {}",
    "infra/access/obsolete.test.mjs":"export {}",
    ".github/workflows/ci.yml":'on: [push]\njobs:\n  verify:\n    steps:\n      - run: node --permission --allow-fs-read="$PWD/infra/access" infra/access/audit.test.mjs\n'
  });
  const g=f.graph();
  assert.deepEqual(g.unused,["infra/access/obsolete.test.mjs"]);
});

test("Vitest の既定探索・複数フィルターで対象を落とさない",t=>{
  const f=fixture(t,{"package.json":'{"scripts":{"test":"vitest run","coverage":"vitest run --coverage"}}',"src/a.test.ts":"export {}","server/b.test.ts":"export {}"});
  const g=f.graph();
  assert.deepEqual(g.unused,[]);
  f.put("package.json",JSON.stringify({scripts:{test:"vitest run src server",coverage:"vitest run src server --coverage"}}));
  assert.deepEqual(f.graph().unused,[]);
});

test("除外した入口の参照は追跡し、文字列中のコメントは無視する",t=>{
  const f=fixture(t,{
    "index.html":'<script type="module" src="/src/main.ts"></script>',
    "src/main.ts":'new URL(dynamicPath, import.meta.url)',
    "src/manual.ts":'// unused-check:ignore-file external entry point\nimport "./manual.css";',
    "src/manual.css":'body { background:url("./manual.png"); }',
    "src/manual.png":"image",
    "src/ignored.css":'/* unused-check:ignore-file externally loaded */ body {}',
    "public/dynamic.png":"image",
    "public/externally-linked/a.svg":"image",
    "public/externally-linked/b.svg":"image",
    "src/ordinary.ts":'const text = "// unused-check:ignore-file not an actual comment";',
    ".unused-check-ignore":"# External integration assets\npublic/externally-linked/*.svg # external integration\n"
  });
  const g=f.graph();
  assert.deepEqual(g.unused,["public/dynamic.png","src/ordinary.ts"]);
  edge(g,"src/manual.css","src/manual.png");
  assert.deepEqual(g.diagnostics,[]);
});

test("範囲外・不正・不要な除外パターンを検出する",t=>{
  const f=fixture(t,{"index.html":"<html/>","public/a.png":"a",".unused-check-ignore":"../outside\n/missing\n!public/a.png\npublic/gone.png\n"});
  const g=f.graph();
  assert.equal(g.diagnostics.length,4);
  assert.ok(g.diagnostics.includes("stale ignore: public/gone.png"));
  assert.deepEqual(g.unused,["public/a.png"]);
});

test("除外したファイルの動的参照は別候補を隠さない",t=>{
  const f=fixture(t,{"index.html":'<script type="module" src="/src/main.ts"></script>',"src/main.ts":"// unused-check:ignore-file externally determined path\nnew URL(variable,import.meta.url);","public/stale.png":"stale"});
  const g=f.graph();
  assert.deepEqual(g.unused,["public/stale.png"]);
  assert.deepEqual(g.unresolved,[]);
  assert.deepEqual(g.suppressed,[["src/main.ts",2,"dynamic URL"]]);
});

test("CI は具体的な未使用を検出し、理由付き除外で解決する",t=>{
  const f=fixture(t,{"index.html":'<script type="module" src="/src/main.ts"></script>',"src/main.ts":"new URL(variable,import.meta.url);","public/possible.png":"possible",".unused-check-ignore":"# external assets\n"});
  assert.deepEqual(f.ci(1).findings.map(x=>x.file),["public/possible.png"]);
  f.put(".unused-check-ignore","public/possible.png # external consumer\n");
  assert.equal(f.ci(0).errors,0);
  f.put("src/main.ts","new URL(request.url);");
  assert.equal(f.ci(0).errors,0);
});

test("別名と再公開を経由した値と型の参照を区別する",t=>{
  const f=fixture(t,{
    "index.html":'<script type="module" src="/src/main.ts"></script>',
    "src/main.ts":'import {live, UsedType} from "./barrel"; import other from "./module"; console.log(live,other);',
    "src/barrel.ts":'export {keep as live, type UsedType, type DeadType} from "./module"; export * from "./extra";',
    "src/module.ts":'export const keep=1; export const orphan=2; export default function(){return 3}; export interface UsedType{x:number}; export type DeadType=number;',
    "src/extra.ts":'export const extra=1;',
  });
  const g=f.graph();
  assert.deepEqual(names(g,"exports"),["extra","orphan"]);
  assert.deepEqual([...new Set(names(g,"types"))],["DeadType"]);
});

test("名前空間の動的な消費で別名を誤検出しない",t=>{
  const f=fixture(t,{"index.html":'<script type="module" src="/src/main.ts"></script>',
    "src/main.ts":'import * as ns from "./module"; console.log(ns[key]);',
    "src/module.ts":'export const live=1; export {live as other}; export type Foo=number;'});
  const g=f.graph();
  assert.deepEqual(names(g,"exports"),[]);
  assert.deepEqual(names(g,"types"),[]);
});

test("実行コマンド・カバレッジ・型を依存の根拠とする",t=>{
  const f=fixture(t,{
    "package.json":JSON.stringify({name:"test",scripts:{test:"vitest run --coverage",build:"vite build && tsc --noEmit"},dependencies:{lodash:"1",unused:"1"},devDependencies:{vitest:"1",vite:"1",typescript:"1","@types/node":"1","@vitest/coverage-v8":"1",unusedDev:"1"}}),
    "index.html":'<script type="module" src="/src/main.ts"></script>',
    "src/main.ts":'import "lodash"; import "missing";',
    "tsconfig.json":'{"compilerOptions":{"types":["node"]}}'
  });
  const g=f.graph();
  assert.deepEqual(g.staticImports.unusedDependencyCandidates,{dependencies:["unused"],devDependencies:["unusedDev"]});
  assert.deepEqual(g.staticImports.unlisted,["missing"]);
  assert.ok(g.staticImports.evidence.some(([,dep])=>dep==="@vitest/coverage-v8"));
});

test("catalog 参照と workspace の参加を確認する",t=>{
  const f=fixture(t,{
    "package.json":JSON.stringify({name:"root",dependencies:{a:"catalog:",b:"catalog:build",c:"catalog:",child:"workspace:*",missing:"workspace:*"}}),
    "pnpm-workspace.yaml":"packages:\n  - packages/*\ncatalog:\n  a: 1.0.0\ncatalogs:\n  build:\n    b: 2.0.0\n",
    "packages/child/package.json":'{"name":"child"}'
  });
  const g=f.graph();
  assert.deepEqual(g.catalogs.catalogReferences,["default/c"]);
  assert.ok(g.roots["packages/child/package.json"]);
});

test("パッケージ解決とフレームワークの暗黙利用を区別する",t=>{
  const f=fixture(t,{
    "package.json":JSON.stringify({name:"fixture",dependencies:{"pdfjs-dist":"1",react:"1"},devDependencies:{"@types/react":"1",wrangler:"1"}}),
    "index.html":'<script type="module" src="/src/main.ts"></script>',
    "src/main.ts":'import {createRequire} from "node:module"; import "react"; import "cloudflare:workers"; createRequire(import.meta.url).resolve("pdfjs-dist/package.json");',
    ".github/workflows/ci.yml":'on: push\njobs:\n  build:\n    steps:\n      - run: >-\n          "./node_modules/.bin/wrangler" deploy\n'
  });
  const g=f.graph();
  assert.deepEqual(g.staticImports.unlisted,[]);
  assert.ok(g.staticImports.evidence.some(([,dep])=>dep==="pdfjs-dist"));
  assert.deepEqual(g.staticImports.unusedDependencyCandidates.devDependencies,[]);
});

test("拡張子を問わず手動コマンド・文書参照と孤立ファイルを区別する",t=>{
  const f=fixture(t,{
    "package.json":'{"scripts":{"typecheck":"tsc -p server","test:model":"quint run tests/model.qnt"}}',
    "README.md":"Run `node --test scripts/manual.test.mjs`.\n\n```sh\npython3 scripts/prepare.py\n```",
    "server/tsconfig.json":'{"include":["*.ts"]}',
    "server/api.d.ts":"declare const api:string;",
    "server/dead.ts":"export {}",
    "scripts/manual.test.mjs":"export {}",
    "scripts/prepare.py":"print('ok')",
    "tests/model.qnt":"module m {}",
    ".gitattributes":"* text=auto",
    "public/artifact.unknown":"not referenced"
  });
  const g=f.graph();
  assert.deepEqual(g.unused,["public/artifact.unknown","server/dead.ts"]);
  edge(g,"README.md","scripts/manual.test.mjs");
});

test("動的ファイル名と無関係な資材を使用済みにしない",t=>{
  const f=fixture(t,{"package.json":'{"scripts":{"seed":"node scripts/seed.mjs"}}',
    "scripts/seed.mjs":'readFileSync(`tests/fixtures/${name}.jpg`);',
    "tests/fixtures/a.jpg":"image","public/unrelated.png":"image"});
  const g=f.graph();
  assert.deepEqual(g.unused,["public/unrelated.png","tests/fixtures/a.jpg"]);
  f.put("scripts/seed.mjs",'import {readFileSync} from "node:fs";readFileSync(`tests/fixtures/${name}.jpg`);');
  assert.deepEqual(lines(f.graph()),[1]);
});

test("Playwright 設定を認識し明示したテスト入口の依存をたどる",t=>{
  const f=fixture(t,{
    "package.json":'{"scripts":{"test":"playwright test"}}',
    "playwright.config.ts":"export default {}; export const spare=1;",
    "e2e/example.spec.ts":'import "./worker"; const binding={className:"Ledger"};',
    "e2e/worker.ts":"export class Ledger {}"
  });
  const g=f.graph();
  assert.ok(g.roots["playwright.config.ts"]);
  assert.ok(!names(g,"exports").includes("default"));
  f.put("playwright.config.ts",'export default {testDir:"./e2e"};');
  edge(f.graph(),"e2e/example.spec.ts","e2e/worker.ts");
});

test("名前空間経由の使用と未使用の型・値を分離する",t=>{
  const f=fixture(t,{"index.html":'<script type="module" src="/src/main.ts"></script>',
    "src/main.ts":'import * as lib from "./lib"; const value: lib.Foo=lib.live; console.log(lib["other"],value);',
    "src/lib.ts":"export const live=1; export const other=2; export const dead=3; export type Foo=number; export type Unused=number;"});
  const g=f.graph();
  assert.deepEqual(names(g,"exports"),["dead"]);
  assert.deepEqual(names(g,"types"),["Unused"]);
});

test("workspace・サブパス・tsconfig のローカル参照を追跡する",t=>{
  const f=fixture(t,{
    "package.json":'{"name":"root","dependencies":{"@local/ui":"workspace:*"}}',
    "pnpm-workspace.yaml":"packages:\n  - packages/*\n",
    "index.html":'<script type="module" src="/src/main.ts"></script>',
    "tsconfig.json":'{"compilerOptions":{"baseUrl":".","paths":{"@app/*":["src/*"]}}}',
    "src/main.ts":'import {value} from "@app/util"; import {widget} from "@local/ui/widget";',
    "src/util.ts":'export const value=1;',
    "packages/ui/package.json":'{"name":"@local/ui","exports":{"./widget":"./src/widget.ts"}}',
    "packages/ui/src/widget.ts":'export const widget=1;',
    "packages/ui/src/dead.ts":'export const dead=1;',
  });
  const g=f.graph();
  assert.deepEqual(g.unused,["packages/ui/src/dead.ts"]);
  assert.deepEqual(g.staticImports.unlisted,[]);
});

test("workspace の依存は宣言元ごとに判定する",t=>{
  const f=fixture(t,{
    "package.json":'{"name":"root","dependencies":{"child":"workspace:*"}}',
    "pnpm-workspace.yaml":"packages:\n  - packages/*\n",
    "index.html":'<script type="module" src="/src/main.ts"></script>',
    "src/main.ts":'import {x} from "child";',
    "packages/child/package.json":'{"name":"child","main":"./src/main.ts","dependencies":{"external":"1"}}',
    "packages/child/src/main.ts":'import "external"; export const x=1;',
  });
  const g=f.graph();
  assert.deepEqual(g.staticImports.unlisted,[]);
  assert.deepEqual(g.workspaceImports["packages/child/package.json"].unusedDependencyCandidates.dependencies,[]);
  edge(g,"src/main.ts","packages/child/src/main.ts");
});

test("別名経由の enum と namespace メンバーを照合する",t=>{
  const f=fixture(t,{
    "index.html":'<script type="module" src="/src/main.ts"></script>',
    "src/main.ts":'import {Colors as C, Helpers} from "./lib"; console.log(C.Red,Helpers.used());',
    "src/lib.ts":'export enum Colors {Red,Blue} export namespace Helpers {export function used(){return 1;} export function dead(){return 2;}}'
  });
  const g=f.graph();
  assert.deepEqual(names(g,"enumMembers"),["Blue"]);
  assert.deepEqual(names(g,"namespaceMembers"),["dead"]);
});

test("動的な enum の消費はメンバーを断定しない",t=>{
  const f=fixture(t,{"index.html":'<script type="module" src="/src/main.ts"></script>',
    "src/main.ts":'import {Colors} from "./lib"; Object.values(Colors);',
    "src/lib.ts":"export enum Colors {Red,Blue}"});
  const g=f.graph();
  assert.deepEqual(names(g,"enumMembers"),[]);
});

test("import.meta.resolve はパッケージの使用根拠になる",t=>{
  const f=fixture(t,{"package.json":'{"scripts":{"compare":"node compare.mjs"},"devDependencies":{"knip":"1"}}',"compare.mjs":'console.log(import.meta.resolve("knip"));'});
  const g=f.graph();
  assert.deepEqual(g.staticImports.unusedDependencyCandidates.devDependencies,[]);
  f.put("compare.mjs","console.log('knip')");
  assert.deepEqual(f.graph().staticImports.unusedDependencyCandidates.devDependencies,["knip"]);
});

test("パッケージ管理の install を実行バイナリに数えない",t=>{
  const f=fixture(t,{});
  f.put("package.json",JSON.stringify({scripts:{setup:"pnpm install --frozen-lockfile && npm install"}}));
  assert.deepEqual(names(f.graph(),"binaries"),[]);
  f.put("package.json",JSON.stringify({scripts:{setup:"node build.mjs"}}));
  f.put("build.mjs",'import {execFileSync} from "node:child_process";execFileSync("missing-tool",[])');
  assert.deepEqual(names(f.graph(),"binaries"),["missing-tool"]);
});

test("実行できない Vite 設定でも無関係な資材を保護しない",t=>{
  const f=fixture(t,{
    "package.json":"{}",
    "vite.config.ts":`import path from "node:path";
      throw Error("config must not execute");
      export default defineConfig({publicDir:"static",resolve:{alias:{
        "@":path.resolve(__dirname,"src"),"assets":fileURLToPath(new URL("./images",import.meta.url))
      }}})`,
    "index.html":'<script src="/src/main.ts"></script><img src="/icon.svg">',
    "src/main.ts":'import "@/lib"; import "@/style.css"; import.meta.glob("assets/*.jpg")',
    "src/lib.ts":"", "src/style.css":"body{background:url(assets/a.png?v=1)}",
    "images/a.png":"", "images/a.jpg":"", "images/dead.svg":"",
    "static/icon.svg":"", "public/icon.svg":"", "static/extra.svg":""
  });
  const g=f.graph();
  for(const file of ["images/dead.svg","public/icon.svg","static/extra.svg"])assert.ok(g.unused.includes(file));
  f.put("vite.config.ts",'import path from "node:path";export default {publicDir:"static",resolve:{alias:{"@":path.resolve("src")}}}');
  edge(f.graph(),"src/main.ts","src/lib.ts");
});

test("コールバック式の別名と無関係なパスを混同しない",t=>{
  const f=fixture(t,{
    "vite.config.ts":`export default defineConfig(()=>{const publicDir=false;
      return {publicDir,resolve:{alias:[{find:"app",replacement:"./src"}]}}})`,
    "index.html":'<script src="/main.ts"></script><img src="/icon.svg">',
    "main.ts":'import "app/live"; import "apple/dead"; import "app/missing"',
    "src/live.ts":"", "src/le/dead.ts":"", "public/icon.svg":"", "public/_headers":""
  });
  const g=f.graph();
  assert.ok(g.unused.includes("src/le/dead.ts"));
  assert.ok(g.staticImports.unlisted.includes("apple"));
  f.put("vite.config.ts","export default {publicDir:false}");
  assert.ok(f.graph().unused.includes("public/icon.svg"));
});

test("動的なパスと明示した Node の読み込みを区別する",t=>{
  const f=fixture(t,{
    "package.json":'{"scripts":{"start":"node main.js"}}',
    "main.js":`import {resolve} from "node:path";
      import {existsSync,readFileSync} from "node:fs";
      const root=process.cwd(), file=resolve(root,"data","live.txt");
      readFileSync(file);
      const optional=resolve(root,"optional.txt");
      const data=existsSync(optional)?readFileSync(optional):"";
      function read(file){readFileSync(file)}
      const other=resolve(root,name);
      readFileSync(other);`,
    "data/live.txt":"", "data/dead.txt":""
  });
  const g=f.graph();
  assert.ok(g.unused.includes("data/dead.txt"));
  assert.ok(lines(g).includes(7));
  f.put("main.js",'import {readFileSync} from "node:fs";readFileSync("data/live.txt")');
  assert.deepEqual(f.graph().unused,["data/dead.txt"]);
});

test("条件付きステージングを根拠に全資材を保護しない",t=>{
  const f=fixture(t,{
    "vite.config.ts":`import {cpSync} from "node:fs";
      export default defineConfig(({mode})=>{
        const publicDir="build/assets";
        if(mode!=="test")cpSync("src/pwa",publicDir,{recursive:true});
        return {publicDir};
      })`,
    "index.html":'<link rel="manifest" href="/manifest.webmanifest">',
    "src/pwa/manifest.webmanifest":'{"icons":[{"src":"/used.png"}]}',
    "src/pwa/used.png":"", "src/pwa/dead.png":""
  });
  const g=f.graph();
  assert.ok(g.unused.includes("src/pwa/dead.png"));
});

test("定数行の相関を保って画像とコピー元を追跡する",t=>{
  const f=fixture(t,{
    "package.json":'{"scripts":{"seed":"node seed.mjs"}}',
    "seed.mjs":`import {readFileSync,copyFileSync} from "node:fs";
      function copy(file){copyFileSync(\`images/\${file}\`, "output");}
      [{id:"tree"},{id:"sea"}].map(item=>{
        const video=item.id==="sea";
        const name=item.id+(video?".mp4":".jpg");
        readFileSync(\`images/\${name}\`);
        return {thumb:copy(\`\${item.id}-thumb.jpg\`)};
      });
      copy(runtimeInput);`,
    "images/tree.jpg":"", "images/sea.mp4":"", "images/sea.jpg":"", "images/tree.mp4":"",
    "images/tree-thumb.jpg":"", "images/sea-thumb.jpg":"", "images/dead-thumb.jpg":""
  });
  const g=f.graph();
  assert.deepEqual(g.unused,["images/dead-thumb.jpg","images/sea.jpg","images/tree.mp4"]);
  edge(g,"seed.mjs","images/tree.jpg");
  edge(g,"seed.mjs","images/sea-thumb.jpg");
});

test("束縛のない読み込み関数を Node の組み込みと断定しない",t=>{
  const f=fixture(t,{
    "index.html":'<script src="main.js"></script>',
    "main.js":`[{id:"used"},{other:"absent"}].map(item=>readFileSync(\`img/\${item.id}.png\`));
      [{id:"skip"}].map(item=>{if(enabled)readFileSync(\`img/\${item.id}.png\`)});
      [{id:"skip"}].map(item=>{const readFileSync=mock; readFileSync(\`img/\${item.id}.png\`)});
      [{id:"skip"}].map(item=>{function nested(item){readFileSync(\`img/\${item.id}.png\`)}});
      [{id:runtime}].map(item=>readFileSync(\`img/\${item.id}.png\`));`,
    "img/used.png":"", "img/skip.png":""
  });
  const g=f.graph();
  assert.ok(g.unused.includes("img/skip.png"));
  assert.ok(!g.edges.some(([,to])=>to==="img/used.png"));
});

test("Worker と別ファイルにある同名クラスを分離する",t=>{
  const f=fixture(t,{
    "index.html":'<script src="/test.ts"></script>',
    "test.ts":`import {build} from "vite"; import "./other";
      const bundle=await build({build:{ssr:fileURLToPath(new URL("./worker.ts",import.meta.url))}});
      new Miniflare(convertV4MiniflareOptions({workers:[
        {modules:[{contents:bundle.output[0].code}],durableObjects:{
          DB:{className:"Store"},REMOTE:{className:"Remote",scriptName:"external"}}},
        {modules:[{contents:unknown.output[0].code}],durableObjects:{OTHER:{className:"Unused"}}}
      ]}));`,
    "worker.ts":"export class Store{} export class Unused{} export class Remote{}",
    "other.ts":"export class Store{}"
  });
  const g=f.graph();
  assert.ok(g.modules.issues.exports.some(x=>x.file==="other.ts" && x.name==="Store"));
  assert.ok(names(g,"exports").includes("Unused"));
  assert.ok(f.graph("--no-cloudflare").modules.issues.exports.some(x=>x.name==="Store"));
});

test("Actions のコマンドと引用文字列を区別する",t=>{
  const f=fixture(t,{
    "package.json":JSON.stringify({devDependencies:{typescript:"1",vite:"1",wrangler:"1",unused:"1"}}),
    ".github/workflows/ci.yml":`on: push
jobs:
  test:
    steps:
      - run: |
          # fake-tool && bogus
          for n in 1 2; do
            result=$(gh api /runs | jq -r '
              .items | select(.name == "abc") |
              .[0]')
            case "$result" in
              ok) pnpm exec tsc ;;
              *) echo 'bad | bogus' ;;
            esac
          done
          if [[ -f file || flag == true ]]; then
            MODE=test vite build && unknown-tool
          else
            echo "$(sha256sum file | cut -d' ' -f1)"
          fi
          "$RUNNER_TEMP/cli/node_modules/.bin/wrangler" deploy
          case "$mode" in build) pnpm exec missing-build ;; esac
          pnpm dlx some-remote
          pnpm exec jq`
  });
  const g=f.graph();
  assert.ok(g.staticImports.evidence.some(([,dep])=>dep==="vite"));
  assert.ok(!names(g,"binaries").includes("bogus"));
  assert.ok(f.graph("--no-actions").staticImports.unusedDependencyCandidates.devDependencies.includes("vite"));
});

test("子プロセスの別名・シャドーイングと解決した依存を区別する",t=>{
  const f=fixture(t,{
    "package.json":JSON.stringify({scripts:{build:"node build.mjs"},dependencies:{assets:"1",unused:"1"},devDependencies:{typescript:"1"}}),
    "build.mjs":`import {execFileSync as run} from "node:child_process";
      import {createRequire} from "node:module";
      createRequire(import.meta.url).resolve("assets/package.json");
      run("tsc",["--noEmit"]);
      run("missing",[]);
      run("sha256sum",["out"]);
      function sample(run){run("unused",[])}`
  });
  const g=f.graph();
  assert.ok(g.staticImports.evidence.some(([,pkg,via])=>pkg==="assets" && via==="createRequire.resolve"));
  assert.deepEqual(g.staticImports.unusedDependencyCandidates.dependencies,["unused"]);
  assert.ok(names(g,"binaries").includes("missing"));
  assert.ok(!names(g,"binaries").includes("unused"));
});

test("内部呼び出しと自己参照を外部消費と混同しない",t=>{
  const f=fixture(t,{
    "index.html":'<script src="/main.js"></script>', "main.js":'import "./lib.js";',
    "lib.js":`export function local(){}
      export function shadow(){}
      export function recursive(){recursive()}
      function test(shadow){shadow()}
      local();`
  });
  const g=f.graph();
  assert.deepEqual(names(g,"exports"),["local","recursive","shadow"]);
  const report=f.ci(1).findings;
  assert.deepEqual(report.find(x=>x.detail==="local")?.localUseLines,[5]);
  assert.ok(!report.find(x=>x.detail==="shadow")?.usedLocally);
});

test("動的 URL とモジュール相対 URL を区別する",t=>{
  const f=fixture(t,{
    "index.html":'<script src="src/main.js"></script>',
    "src/main.js":`new URL(request.url);
      const icon="./live.svg";
      new URL(icon,import.meta.url);
      new URL(name,import.meta.url);
      new URL(remote,base);
      function shadow(URL){new URL(input)}`,
    "src/live.svg":"", "src/spare.svg":""
  });
  const g=f.graph();
  assert.deepEqual(g.unused,["src/spare.svg"]);
  edge(g,"src/main.js","src/live.svg");
  assert.deepEqual(lines(g),[4,5]);
});

test("ヒアドキュメント本文を入口にしない",t=>{
  const script=[
    "cat <<-'DOC'","\tnode false.js","\tbogus | fake","\tDOC",
    "echo 'node false.js' # node false.js","node live.js && missing",
    "cat <<END","node false.js","END","pnpm exec vite"
  ].join("\n");
  const f=fixture(t,{"package.json":JSON.stringify({scripts:{check:script},devDependencies:{vite:"1",bogus:"1"}}),
    "false.js":"", "live.js":""});
  const g=f.graph();
  assert.deepEqual(g.unused,["false.js"]);
  assert.deepEqual(names(g,"binaries"),[]);
});

test("旧綴りと引用中の除外を有効な理由として使わない",t=>{
  const f=fixture(t,{
    "index.html":"", "asset.png":"",
    ".unused-check-ignore":"asset.png\n./asset.png\n[broken\n",
    "quoted.js":'const s="// unused-check:keep example";',
    "late.sh":"echo hi\n# unused-check:ignore-file too late",
    "manual.sh":"#!/bin/sh\n# unused-check:ignore-file operator\necho hi",
    "old.js":"// unused-check:ignore old spelling\nexport {};",
    "late.css":"p{} /* unused-check:ignore-file too late */",
    "late.html":"<main><!-- unused-check:ignore-file too late --></main>"
  });
  const g=f.graph();
  assert.ok(g.unused.includes("quoted.js") && g.unused.includes("old.js"));
  assert.ok(g.diagnostics.some(x=>x.includes("[broken")));
});

test("workspace の公開範囲と明示遮断を区別する",t=>{
  const f=fixture(t,{
    "package.json":'{"dependencies":{"ui":"workspace:*"}}',
    "pnpm-workspace.yaml":"packages:\n  - packages/*\n",
    "index.html":'<script src="app.ts"></script>',
    "app.ts":'import "ui/blocked"; import "ui/card";',
    "packages/ui/package.json":JSON.stringify({name:"ui",exports:{".":"./index.ts","./*":"./src/*.ts","./blocked":null,"./card":"./card.ts"}}),
    "packages/ui/index.ts":'import {Color} from "./private"; export const shade=Color.Red;',
    "packages/ui/private.ts":"export enum Color{Red,Blue} export const stray=1;",
    "packages/ui/card.ts":"", "packages/ui/src/card.ts":"", "packages/ui/src/blocked.ts":""
  });
  const g=f.graph();
  assert.deepEqual(g.unused,["packages/ui/src/blocked.ts","packages/ui/src/card.ts"]);
  assert.deepEqual(names(g,"enumMembers"),["Blue"]);
  assert.deepEqual(names(g,"exports"),["shade","stray"]);
});

test("固定 import を追跡し可変の参照は保留する",t=>{
  const f=fixture(t,{
    "package.json":JSON.stringify({scripts:{start:"node app.js"},dependencies:{lib:"1",dead:"1"}}),
    "app.js":`const path="./used.js", target=path, pkg="lib";
      import(target); import(pkg);
      let maybe="./orphan.js"; import(maybe);
      const generated="./generated.js"; import(generated);
      const asset="/generated.mjs"; import(/* @vite-ignore */ asset);`,
    "used.js":"export const used=1;", "orphan.js":""
  });
  const g=f.graph();
  assert.deepEqual(g.unused,["orphan.js"]);
  edge(g,"app.js","used.js");
  assert.deepEqual(g.staticImports.unresolved,[]);
  assert.deepEqual(g.staticImports.unusedDependencyCandidates.dependencies,["dead","lib"]);
});

test("到達した HTML・CSS・Worker のアイコンに限り追跡する",t=>{
  const f=fixture(t,{
    "public/pwa/site.json":JSON.stringify({icons:[{src:"main.png"}],shortcuts:[{icons:[{src:"/shortcut.svg"}]}]}),
    "index.html":'<link rel="manifest" href="/pwa/site.json"><link rel="icon" href="/favicon.ico?v=1"><link rel="apple-touch-icon" href="/touch.png"><script type="module" src="/src/main.ts"></script>',
    "src/main.ts":'import "./ui.css"; import badge from "./badge.svg?url"; console.log(badge);',
    "src/ui.css":'a { mask: url("/mask.svg#icon") }',
    "wrangler.jsonc":'{"main":"worker.js"}',
    "worker.js":'import {readFileSync} from "node:fs"; const icon=readFileSync("art/worker.ico");',
    "public/favicon.ico":"","public/touch.png":"","public/pwa/main.png":"","public/shortcut.svg":"",
    "src/badge.svg":"","public/mask.svg":"","art/worker.ico":"",
    "main.png":"","public/icon-512.png":"","public/apple-touch-icon.png":"","public/unused.ico":"",
    "src/old.svg":"","public/old.webmanifest":'{"icons":[{"src":"/icon-512.png"}]}'
  });
  const g=f.graph();
  for(const file of ["main.png","public/apple-touch-icon.png","public/icon-512.png","public/old.webmanifest","public/unused.ico","src/old.svg"])assert.ok(g.unused.includes(file));
  edge(g,"index.html","public/pwa/site.json");
  edge(g,"worker.js","art/worker.ico");
  edge(g,"src/ui.css","public/mask.svg");
  edge(g,"src/main.ts","src/badge.svg");
});

test("リテラルの組を対応付け、不完全な行は動的として扱う",t=>{
  const f=fixture(t,{
    "package.json":'{"scripts":{"build":"node build.ts"}}',
    "build.ts":'import {readFileSync} from "node:fs";\n'+
      'for(const [name,ext] of [["a","png"],["b","ico"]] as const) readFileSync(`icons/${name}.${ext}`);\n'+
      'for(const name of ["c",runtime]) readFileSync(`icons/${name}.svg`);\n'+
      'for(const name of ["d"]) { const name=runtime; readFileSync(`icons/${name}.svg`); }',
    "icons/a.png":"","icons/b.ico":"","icons/a.ico":"","icons/b.png":"","icons/c.svg":"","icons/d.svg":""
  });
  const g=f.graph();
  edge(g,"build.ts","icons/a.png");
  edge(g,"build.ts","icons/b.ico");
  for(const file of ["icons/a.ico","icons/b.png","icons/d.svg"])assert.ok(g.unused.includes(file));
  assert.ok(lines(g).includes(3));
});

test("生成ファイルへの動的 import を解決済みにしない",t=>{
  const f=fixture(t,{
    "package.json":'{"scripts":{"build":"node build.js","test":"node check.js"}}',
    "build.js":'import {writeFileSync} from "node:fs"; writeFileSync(".worker/index.mjs",body);',
    "dead.js":'import {writeFileSync} from "node:fs"; writeFileSync(".worker/index.mjs",body);',
    "check.js":'import(new URL("./.worker/index.mjs",import.meta.url).href); import(new URL("./other.mjs",import.meta.url).href);'
  });
  const g=f.graph();
  assert.deepEqual(g.unused,["dead.js"]);
  assert.deepEqual(g.unresolved.map(([, ,reason])=>reason),["dynamic import","dynamic import"]);
});

test("算術展開中の変数をコマンド扱いしない",t=>{
  const f=fixture(t,{"package.json":JSON.stringify({scripts:{run:'N=$((value | (bits & 2) + $(node count.js))) && node live.js'}}),"count.js":"","live.js":"","value":"","bits":""});
  const g=f.graph();
  assert.ok(g.unused.includes("bits") && g.unused.includes("value"));
  assert.deepEqual(names(g,"binaries"),[]);
});

test("JSX の動的な画像参照と明示除外を分ける",t=>{
  const f=fixture(t,{
    "index.html":'<script src="/app.tsx"></script>',
    "app.tsx":'import "./ignored"; const a=<img src={icon}/>; const url="/used.svg"; const b=<img src={url}/>;',
    "ignored.tsx":'// unused-check:ignore-file managed by platform\nconst b=<img src={other}/>;',
    ".unused-check-ignore":"public/manual.ico\n","public/manual.ico":"","public/unknown.svg":"","public/used.svg":""
  });
  const g=f.graph();
  assert.deepEqual(g.unused,["public/unknown.svg"]);
  edge(g,"app.tsx","public/used.svg");
  assert.deepEqual(lines(g),[1]);
});

test("ブラウザの暗黙アイコンは HTML と公開ルートが必要",t=>{
  const icons={"public/favicon.ico":"","public/apple-touch-icon.png":"","private/favicon.ico":"",
    "public/old.png":"","public/archive/apple-touch-icon.png":""};
  const vite={"package.json":'{"scripts":{"build":"vite build"}}'};
  const f=fixture(t,{...icons,...vite,"index.html":'<a href="/page.html">page</a>',"page.html":"hello"});
  const g=f.graph();
  assert.deepEqual(g.unused,["private/favicon.ico","public/archive/apple-touch-icon.png","public/old.png"]);
  const unavailable:Record<string,string>[]=[{"index.html":""},{...vite,"orphan.html":""},{...vite,"index.html":"","vite.config.js":"export default {publicDir:false}"},
    {...vite,"index.html":"","vite.config.js":"export default {publicDir:runtime}"}];
  for(const files of unavailable)assert.ok(fixture(t,{...icons,...files}).graph().unused.includes("public/favicon.ico"));
  const ignored=fixture(t,{...icons,...vite,"orphan.html":"",".unused-check-ignore":"orphan.html # manual"});
  assert.ok(ignored.ci(1).findings.some(x=>x.file==="public/favicon.ico"));
});

test("独自公開ルートでページ別の明示アイコンを尊重する",t=>{
  const files={"vite.config.ts":'export default {publicDir:"static"}',
    "index.html":'<link rel="SHORTCUT Icon" href="/brand.svg"><a href="other.html">more</a>',
    "other.html":'<link rel="apple-touch-icon" href="/brand.png">',
    "static/brand.png":"","static/brand.svg":"","static/apple-touch-icon.png":"","static/favicon.ico":"",
    "public/favicon.ico":"","static/favicon-old.ico":""};
  const f=fixture(t,files);
  const g=f.graph();
  assert.deepEqual(g.unused,["public/favicon.ico","static/favicon-old.ico"]);
  f.put("other.html",'<link rel="icon" href="/brand.svg">');
  assert.ok(f.graph().unused.includes("static/favicon.ico"));
});

test("配列展開を含むビルドは出力先だけで全資材を使用済みにしない",t=>{
  const files={"package.json":'{"scripts":{"build":"vite build && node pack.js"}}',
    "vite.config.js":'export default {build:{outDir:"site"}}',
    "pack.js":'import {readFileSync} from "node:fs"; const root="site";\n'+
      'for(const path of ["/index.html","/live.png",...more]) readFileSync(root+path);\n'+
      'const p=`${root}/assets/${name}`;readFileSync(p);\n'+
      'readFileSync(`site-old/${name}`);readFileSync(`dist/${name}`);readFileSync(`site/../src/${name}`);',
    "site/live.png":"","site/unused.png":""};
  const f=fixture(t,files);
  const g=f.graph();
  assert.ok(g.unused.includes("site/unused.png"));
  for(const command of ["node pack.js","vite build --outDir elsewhere && node pack.js"]){
    f.put("package.json",JSON.stringify({scripts:{build:command}}));
    const other=f.graph();
    assert.ok(other.unused.includes("site/unused.png"));
    assert.ok(lines(other).includes(2));
  }
});

test("列挙したファイルの読み込みに行情報を残す",t=>{
  const f=fixture(t,{"package.json":'{"scripts":{"build":"vite build && node build.js"}}',
    "build.js":'import {readdirSync,readFileSync} from "node:fs";\n'+
      'const files=readdirSync("dist",{withFileTypes:true}).filter(f=>f.isFile());\n'+
      'files.map(f=>{const p=`${f.parentPath}/${f.name}`;readFileSync(p);readFileSync(`${f.parentPath}/${other.name}`)});\n'+
      'readdirSync("src",{withFileTypes:true}).map(f=>readFileSync(`${f.parentPath}/${f.name}`));\n'+
      'readdirSync("dist").map(f=>readFileSync(`${f.parentPath}/${f.name}`));'});
  const g=f.graph();
  assert.deepEqual(lines(g),[3,3,4,5]);
});

test("生成処理が未到達の出力や無関係な拡張子を保護しない",t=>{
  const f=fixture(t,{
    "package.json":'{"scripts":{"build":"node writer.js && node check.js"}}',
    "writer.js":'import {appendFileSync} from "node:fs"; const base=`art/${id}`;\n'+
      'appendFileSync(`${base}.trace`,"ok");\nappendFileSync(`art/old/${id}.trace`,"");\n'+
      'appendFileSync(`art/${id}.log`,""); { function writeFileSync(){} writeFileSync(`art/${id}.trace`,""); }',
    "dead.js":'import {writeFileSync} from "node:fs"; writeFileSync(`art/${id}.trace`,"");',
    "check.js":'import {readFileSync} from "node:fs"; readFileSync(`art/${id}.png.trace`);',
    "art/old.png.trace":""
  });
  const g=f.graph();
  assert.deepEqual(g.unused,["art/old.png.trace","dead.js"]);
  assert.deepEqual(lines(g),[1]);
});

test("条件付きの読み込みはシャドーイングを含め未確定のまま残す",t=>{
  const f=fixture(t,{"package.json":'{"scripts":{"test":"node check.js"}}',
    "check.js":'import {readFileSync,existsSync} from "node:fs"; const path=choose?one:two;\n'+
      'if(existsSync(path)) readFileSync(path); else readFileSync(path);\n'+
      'existsSync(`${path}.meta`) ? readFileSync(`${path}.meta`) : "";\n'+
      'if(existsSync(path)){const path=other; readFileSync(path);}\n'+
      'if(existsSync(`${path}.log`)) readFileSync(`${path}.meta`);\n'+
      'if(existsSync(path)) later(()=>readFileSync(path));\n'+
      '{const existsSync=custom; if(existsSync(path)) readFileSync(path);}'});
  const g=f.graph();
  assert.deepEqual([...new Set(lines(g))],[2,3,4,5,6,7]);
});

test("一時ファイルと除外された入力を分ける",t=>{
  const f=fixture(t,{"package.json":'{"scripts":{"test":"node check.js"}}',
    "check.js":'import {mkdtempSync,readFileSync} from "node:fs"; import {join} from "node:path";\n'+
      'function setup(){const dir=join(mkdtempSync(prefix),"out");return {dir};}\n'+
      'const state=setup(); const {dir}=state; readFileSync(join(dir,"entry.js"));\n'+
      'readFileSync(join(process.env.RUNNER_TEMP,name));\n'+
      'function fake(process){readFileSync(join(process.env.RUNNER_TEMP,name));}\n'+
      'function other(){const mkdtempSync=custom;readFileSync(join(mkdtempSync(prefix),name));}',
    "manual.js":'// unused-check:ignore-file private fixture\nimport {readFileSync} from "node:fs";readFileSync(dynamic);'});
  const g=f.graph();
  assert.deepEqual(lines(g),[3,4,5,6]);
  assert.deepEqual(g.suppressed,[["manual.js",2,"dynamic readFileSync"]]);
});

test("Playwright の出力参照を静的ファイルに決めつけない",t=>{
  const f=fixture(t,{"package.json":'{"scripts":{"test":"node check.js"}}',
    "check.js":'import {readFileSync} from "node:fs";import {test} from "@playwright/test";\n'+
      'test("x",async({page},info)=>{const event=page.waitForEvent("download"); const file=await event;\n'+
      'readFileSync(await file.path());readFileSync(info.outputPath("out.json"));\n'+
      'const other=await page.waitForEvent("close");readFileSync(await other.path());});\n'+
      'custom("x",({},info)=>readFileSync(info.outputPath("out.json")));'});
  const g=f.graph();
  assert.deepEqual(lines(g),[3,3,4,5]);
});

test("Actions の入力候補を環境値の取得なしに記録する",t=>{
  const f=fixture(t,{"package.json":'{"scripts":{"start":"node main.js"}}',
    "main.js":'import {join} from "node:path";import {readFileSync} from "node:fs";\n'+
      'function config(dir){readFileSync(join(dir,"file.json"));}\n'+
      'function build(env){const {RUNNER_TEMP: temp}=env; const dir=join(temp,"build");config(dir);}\n'+
      'function other(env){const config=custom; config(join(env.RUNNER_TEMP,"other"));}\n'+
      'const {GITHUB_EVENT_PATH:event}=process.env; readFileSync(event);\n'+
      'function shadow(process){readFileSync(process.env.GITHUB_EVENT_PATH); }\nreadFileSync(join(process.env.RUNNER_TEMP,"file"));'});
  const g=f.graph();
  assert.deepEqual(lines(g),[2,5,6,7]);
  assert.deepEqual(f.graph("--no-actions").unresolved,g.unresolved);
});

test("catalog とサブパスは宣言した workspace に限定する",t=>{
  const f=fixture(t,{
    "package.json":'{"scripts":{"start":"node index.js"},"imports":{"#a":"./root.js","#skip/*":"./*.js"}}',
    "index.js":'import "#a";',"root.js":"",
    "pnpm-workspace.yaml":"packages: ['packages/*', '!packages/excluded']\ncatalogs:\n  default:\n    dep: '1'\n  other:\n    dep: '2'\n",
    "packages/a/package.json":'{"dependencies":{"dep":"catalog:"},"imports":{"#a":"./unused.js"}}',
    "packages/a/dead.js":'import "#a";',"packages/a/unused.js":"",
    "packages/excluded/package.json":'{"dependencies":{"dep":"catalog:other"}}'
  });
  const g=f.graph();
  assert.deepEqual(g.staticImports.subpaths,["#skip/*"]);
  assert.deepEqual(g.workspaceImports["packages/a/package.json"].subpaths,["#a"]);
  assert.deepEqual(g.catalogs.catalog,["other/dep"]);
});

test("名前空間の同名変数と動的キーを区別する",t=>{
  const f=fixture(t,{"index.html":'<script src="/main.ts"></script>',
    "main.ts":'import * as ns from "./lib"; import {live} from "./lib"; consume(ns); function f(ns:any){return ns.hidden;} live();',
    "lib.ts":"export const hidden=1;export function live(){} export type Spare=number;"});
  const g=f.graph();
  assert.deepEqual(names(g,"nsExports"),["hidden"]);
  assert.deepEqual(names(g,"nsTypes"),["Spare"]);
  f.put("main.ts",'import * as ns from "./lib"; consume(ns); consume(ns[key]);');
  assert.deepEqual(names(f.graph(),"nsExports"),[]);
});

test("オーバーロード・型の再公開で循環や重複を作らない",t=>{
  const f=fixture(t,{"index.html":'<script src="/main.ts"></script>',
    "main.ts":'import "./a";import "./b";import "./c";',
    "a.ts":'export {type T} from "./b"; require.resolve("./c"); export function f(x:string):string; export function f(x:any){return x;}',
    "b.ts":'import "./a"; export type T=number;',
    "c.ts":'import "./a";'});
  const g=f.graph();
  assert.deepEqual(g.modules.cycles,[]);
  assert.deepEqual(names(g,"duplicates"),[]);
  f.put("a.ts",'import {type T, live} from "./b";console.log(live);');
  f.put("b.ts",'import "./a";export type T=number;export const live=1;');
  assert.deepEqual(f.graph().modules.cycles,[["a.ts","b.ts"]]);
});

test("動的なビルドの参照と名前の似たファイルを区別する",t=>{
  const f=fixture(t,{
    "package.json":'{"scripts":{"build":"vite build && node pack.js"}}',
    "pack.js":'import {readFileSync} from "node:fs"; process.chdir("build");\n'+
      'const read=(path)=>readFileSync(path);read("worker.js");read(runtime);\n'+
      '{const read=custom;read("fake.js");}\n'+
      'readFileSync(`dist${path==="/" ? "/index.html" : path}`);\n'+
      'readFileSync(`dist${path==="/" ? "/../outside.html" : path}`);',
    "worker.js":"","fake.js":"","outside.html":""});
  const g=f.graph();
  assert.deepEqual(g.unused,["fake.js","outside.html","worker.js"]);
  assert.deepEqual(lines(g),[2,4,5]);
});

test("Vite の独自ルート以外の暗黙アイコンは使用済みにしない",t=>{
  const f=fixture(t,{"vite.config.ts":'export default {root:"web",publicDir:"static"}',
    "web/index.html":'<link rel="icon" href="/brand.png">',"web/static/brand.png":"",
    "web/static/apple-touch-icon.png":"","web/static/favicon.ico":"","public/favicon.ico":"","web/static/spare.png":""});
  const g=f.graph();
  assert.deepEqual(g.unused,["public/favicon.ico","web/static/favicon.ico","web/static/spare.png"]);
});

test("CSS から参照する SVG 内の画像と別 SVG の断片を追跡し、SVG を HTML 入口にしない",t=>{
  const f=fixture(t,{
    "package.json":'{"scripts":{"build":"vite build"}}',
    "index.html":'<script type="module" src="/src/start.ts"></script>',
    "src/start.ts":'import "./style.css";',
    "src/style.css":'.hero { background:url(./sprite.svg#mark); }',
    "src/sprite.svg":'<svg xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="./used.svg#dot"/><image href="./live.png"/><path fill="url(./paint.svg#blue)"/></svg>',
    "src/used.svg":"<svg/>","src/live.png":"png","src/paint.svg":"<svg/>",
    "src/spare.svg":'<svg><image href="./spare.png"/></svg>',"src/spare.png":"png"
  });
  const g=f.graph();
  assert.deepEqual(g.unused,["src/spare.png","src/spare.svg"]);
});

test("SVG の style 内の @import は表示方法に依存する参照として扱う",t=>{
  for(const spec of ['"./palette.css"','url("./palette.css")']){
    const f=fixture(t,{
      "index.html":'<script type="module" src="/src/main.ts"></script>',
      "src/main.ts":'import "./assets/theme.svg";',
      "src/assets/theme.svg":'<svg xmlns="http://www.w3.org/2000/svg"><style>/* @import "./spare.css"; */ @import '+spec+';</style></svg>',
      "src/assets/palette.css":".palette { color: red; }","src/assets/spare.css":".spare { color: blue; }"
    });
    const g=f.graph();
    assert.deepEqual(g.unused,["src/assets/spare.css"]);
    edge(g,"src/assets/theme.svg","src/assets/palette.css");
  }
});

test("npm の優先 lock と CLI の提供元を実行位置から判定する",t=>{
  const devDependencies={"@demo/tools":"1.0.0","@other/probe":"1.0.0","@ttokutake/unused-check":"1.0.0"};
  const lock=JSON.stringify({lockfileVersion:3,packages:{"":{devDependencies},
    "node_modules/@demo/tools":{version:"1.0.0",bin:{probe:"index.js"}}}});
  const f=fixture(t,{"package.json":JSON.stringify({devDependencies,scripts:{check:"pnpm exec unused-check --files && probe"}}),
    "package-lock.json":"{}","npm-shrinkwrap.json":lock,"nested/package-lock.json":lock});
  const g=f.graph();
  assert.deepEqual(g.unused,["nested/package-lock.json","package-lock.json"]);
  assert.deepEqual(g.staticImports.unusedDependencyCandidates.devDependencies,["@other/probe"]);
  assert.deepEqual(names(g,"binaries"),[]);
});
