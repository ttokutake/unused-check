import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync,mkdirSync,writeFileSync,symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname,join } from "node:path";
import { analyze } from "../src/graph.mjs";

function fixture(files) {
  const root=mkdtempSync(join(tmpdir(),"usage-fixture-"));
  for(const [name,content] of Object.entries(files)){
    const path=join(root,name);
    mkdirSync(dirname(path),{recursive:true});writeFileSync(path,content);
  }
  return {root, tracked:Object.keys(files)};
}
test("not every public asset is a root; HTML/TS/CSS graph follows real references",()=>{
  const f=fixture({
    "package.json":"{}",
    "index.html":'<script type="module" src="/src/main.ts"></script><link rel="icon" href="/favicon.ico"><link rel="manifest" href="/app.webmanifest">',
    "src/main.ts":'import "./root.css";',
    "src/root.css":'@import "./nested.css"; body { background: url("./bg.png?x=1"); }',
    "src/nested.css":'@font-face {src:url("../public/fonts/a.woff2")}',
    "src/bg.png":"image","public/favicon.ico":"icon","public/fonts/a.woff2":"font",
    "public/app.webmanifest":'{"icons":[{"src":"/pwa.png"}]}',"public/pwa.png":"pwa",
    "public/old.png":"old","src/unused.css":'@import "./loop.css";',"src/loop.css":'@import "./unused.css";'
  });
  const r=analyze(f.root,{tracked:f.tracked});
  assert.equal(r.unresolved.length,0);
  assert.deepEqual(r.candidates,["public/old.png","src/loop.css","src/unused.css"]);
  assert.deepEqual(r.used["src/bg.png"].map(x=>x.file),["index.html","src/main.ts","src/root.css","src/bg.png"]);
  assert.ok(r.used["public/fonts/a.woff2"]);assert.ok(r.used["public/pwa.png"]);
});
test("GitHub Actions workflow and Cloudflare adapters independent; workflow_call requires reachable caller",()=>{
  const f=fixture({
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
  const r=analyze(f.root,{tracked:f.tracked});
  assert.ok(r.used["scripts/test.sh"]);assert.ok(r.used["scripts/action.mjs"]);assert.ok(r.used["scripts/reuse.mjs"]);
  assert.ok(r.used["server/api.ts"]);assert.ok(r.used["scripts/manual.sh"]);
  assert.ok(r.candidates.includes("scripts/dead.mjs"));assert.ok(r.candidates.includes("public/stale.svg"));
  const disabled=analyze(f.root,{tracked:f.tracked,githubActions:false,cloudflare:false});
  assert.ok(!disabled.used["scripts/test.sh"]);assert.ok(!disabled.used["server/worker.ts"]);assert.ok(disabled.used["scripts/manual.sh"]);
});
test("static Vite glob and srcset, block unused verdict on unknown dynamic local reference",()=>{
  const f=fixture({"index.html":'<script type="module" src="/src/main.ts"></script><img srcset="/1x.png 1x, /2x.png 2x">',
    "src/main.ts":'const images = import.meta.glob("./images/*.png"); const src = fetch("/api");',
    "src/images/one.png":"1","src/images/two.png":"2","public/1x.png":"1","public/2x.png":"2","public/old.png":"old"});
  let r=analyze(f.root,{tracked:f.tracked});assert.ok(r.used["src/images/one.png"]);assert.ok(r.used["public/2x.png"]);assert.deepEqual(r.candidates,["public/old.png"]);
  writeFileSync(join(f.root,"src/main.ts"),'const url=someExpression; new URL(url, import.meta.url);');
  r=analyze(f.root,{tracked:f.tracked});assert.equal(r.candidates.length,0);assert.ok(r.uncertain.includes("public/old.png"));assert.ok(r.unresolved.some(x=>x.reason==="dynamic URL"));
});
test("manual asset exception requires reason; symlinks and missing files are not followed",(t)=>{
  const f=fixture({"index.html":"<html/>","public/manual.svg":"<svg/>","public/other.svg":"<svg/>"});
  const external=fixture({"external.png":"synthetic outside file"});
  let linked=true;
  try{symlinkSync(join(external.root,"external.png"),join(f.root,"public/link.png"),"file");}catch(error){if(process.platform!=="win32"||!["EPERM","EACCES"].includes(error.code))throw error;linked=false;t.diagnostic("Symbolic-link creation unavailable on this Windows runner.");}
  const r=analyze(f.root,{tracked:[...f.tracked,"public/link.png"],keep:{"public/manual.svg":"Linked from an external service","public/other.svg":"","absent.png":"bad"}});
  assert.ok(r.used["public/manual.svg"]);assert.equal(r.diagnostics.length,2);assert.equal(r.candidates.length,0);assert.ok(r.unresolved.some(x=>x.file==="public/link.png"));
  if(linked)assert.ok(r.unresolved.some(x=>x.reason==="symlink or path outside repository"));
});
test("unused CSS importing images must not mark them used",()=>{
  const f=fixture({"index.html":"<html/>","src/dead.css":'body{background:url("dead.png")}',"src/dead.png":"dead"});
  assert.deepEqual(analyze(f.root,{tracked:f.tracked}).candidates,["src/dead.css","src/dead.png"]);
});
test("independent source import analysis reports imported package candidates and runtime cycles",async()=>{
  const { analyzeImports }=await import("../src/js-analysis.mjs");
  const f=fixture({
    "package.json":'{"name":"fixture","dependencies":{"known":"1.0.0"}}',
    "index.html":'<script type="module" src="/src/a.ts"></script>',
    "src/a.ts":'import "./b"; import "known"; import "missing/pkg"; import "./missing"; import "node:fs";',
    "src/b.ts":'import "./a";',
    "src/c.ts":'import "not-reachable";',
  });
  const g=analyze(f.root,{tracked:f.tracked});const r=analyzeImports(f.root,g);
  assert.ok(r.observedDependencies.known);assert.equal(r.unlistedImportCandidates[0].dependency,"missing");
  assert.equal(r.unresolvedImportCandidates[0].specifier,"./missing");
  assert.deepEqual(r.runtimeCycles,[["src/a.ts","src/b.ts"]]);
  assert.ok(!r.observedDependencies["not-reachable"]);
});
test("scoped Vitest does not hide unused scripts; permissioned CI command is a real root",()=>{
  const f=fixture({
    "package.json":'{"scripts":{"test":"vitest run src"}}',
    "index.html":"<html/>",
    "src/core.test.ts":"export {}",
    "infra/access/audit.test.mjs":"export {}",
    "infra/access/obsolete.test.mjs":"export {}",
    ".github/workflows/ci.yml":'on: [push]\njobs:\n  verify:\n    steps:\n      - run: node --permission --allow-fs-read="$PWD/infra/access" infra/access/audit.test.mjs\n'
  });
  const r=analyze(f.root,{tracked:f.tracked});
  assert.ok(r.used["src/core.test.ts"]);
  assert.equal(r.used["infra/access/audit.test.mjs"][0].file,".github/workflows/ci.yml");
  assert.ok(r.candidates.includes("infra/access/obsolete.test.mjs"));
});
test("Vitest unscoped run and coverage flags include tests; multiple filters do not lose server tests",()=>{
  const f=fixture({"package.json":'{"scripts":{"test":"vitest run","coverage":"vitest run --coverage"}}',"src/a.test.ts":"export {}","server/b.test.ts":"export {}"});
  let r=analyze(f.root,{tracked:f.tracked});
  assert.ok(r.used["src/a.test.ts"]);assert.ok(r.used["server/b.test.ts"]);
  writeFileSync(join(f.root,"package.json"),'{"scripts":{"test":"vitest run src server","coverage":"vitest run src server --coverage"}}');
  r=analyze(f.root,{tracked:f.tracked});assert.ok(r.used["src/a.test.ts"]);assert.ok(r.used["server/b.test.ts"]);
});
test("dynamic references do not hide suspects; ignore file and comments suppress only explicit files",()=>{
  const f=fixture({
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
    ".unused-check-ignore":"# External integration assets\npublic/externally-linked/*.svg\n"
  });
  const r=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(r.unusedSuspects,["public/dynamic.png","src/ordinary.ts"]);
  assert.deepEqual(r.uncertain,r.unusedSuspects);
  assert.deepEqual(Object.keys(r.ignored).sort(),["public/externally-linked/a.svg","public/externally-linked/b.svg","src/ignored.css","src/manual.ts"]);
  assert.ok(r.used["src/manual.png"]);
  assert.equal(r.diagnostics.length,0);
});
test("ignore patterns are repository-relative and stale patterns are reported",()=>{
  const f=fixture({"index.html":"<html/>","public/a.png":"a",".unused-check-ignore":"../outside\n/missing\n!public/a.png\npublic/gone.png\n"});
  const r=analyze(f.root,{tracked:f.tracked});
  assert.equal(r.diagnostics.length,4);
  assert.deepEqual(r.unusedSuspects,["public/a.png"]);
});
test("file ignore suppresses its own unknown reference without hiding separate suspect",()=>{
  const f=fixture({"index.html":'<script type="module" src="/src/main.ts"></script>',"src/main.ts":"// unused-check:ignore-file externally determined path\nnew URL(variable,import.meta.url);","public/stale.png":"stale"});
  const r=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(r.unusedSuspects,["public/stale.png"]);
  assert.equal(r.unresolved.length,0);
  assert.equal(r.suppressedUnknown.length,1);
});
test("CLI strict mode reports unreferenced suspects despite dynamic expressions and accepts explicit ignore",async()=>{
  const {execFileSync,spawnSync}=await import("node:child_process");
  const {fileURLToPath}=await import("node:url");
  const f=fixture({"index.html":'<script type="module" src="/src/main.ts"></script>',"src/main.ts":"new URL(variable,import.meta.url);","public/possible.png":"possible",".unused-check-ignore":"# external assets\n"});
  execFileSync("git",["init","-q",f.root]);execFileSync("git",["-C",f.root,"add","."]);
  const cli=fileURLToPath(new URL("../src/cli.mjs",import.meta.url));
  const run=(...args)=>spawnSync(process.execPath,[cli,...args],{cwd:f.root,encoding:"utf8"});
  let r=run("--strict-assets");
  assert.equal(r.status,1);assert.deepEqual(JSON.parse(r.stdout).assets.unusedSuspects,["public/possible.png"]);
  writeFileSync(join(f.root,".unused-check-ignore"),"public/possible.png\n");
  r=run("--strict-assets");assert.equal(r.status,0);assert.ok(JSON.parse(r.stdout).assets.ignored["public/possible.png"]);
  assert.equal(run("--strict-dynamic").status,1);
  writeFileSync(join(f.root,"src/main.ts"),"new URL(request.url);");
  r=run("--strict-dynamic");
  assert.equal(r.status,0);
  assert.equal(JSON.parse(r.stdout).assets.runtimeUrls[0].expression,"request.url");
});
test("independent export/type checks follow aliases and barrel re-exports",async()=>{
  const {analyzeExports}=await import("../src/export-analysis.mjs");
  const f=fixture({
    "index.html":'<script type="module" src="/src/main.ts"></script>',
    "src/main.ts":'import {live, UsedType} from "./barrel"; import other from "./module"; console.log(live,other);',
    "src/barrel.ts":'export {keep as live, type UsedType, type DeadType} from "./module"; export * from "./extra";',
    "src/module.ts":'export const keep=1; export const orphan=2; export default function(){return 3}; export interface UsedType{x:number}; export type DeadType=number;',
    "src/extra.ts":'export const extra=1;',
  });
  const r=analyzeExports(f.root,analyze(f.root,{tracked:f.tracked}));
  assert.ok(r.unusedExports.some(x=>x.name==="orphan"));
  assert.ok(r.unusedExports.some(x=>x.name==="extra"));
  assert.ok(r.unusedTypes.some(x=>x.name==="DeadType"));
  assert.ok(!r.unusedExports.some(x=>x.name==="keep"||x.name==="live"||x.name==="default"));
  assert.ok(!r.unusedTypes.some(x=>x.name==="UsedType"));
});
test("unknown namespace consumption preserves exports, alias duplication reported",async()=>{
  const {analyzeExports}=await import("../src/export-analysis.mjs");
  const f=fixture({"index.html":'<script type="module" src="/src/main.ts"></script>',
    "src/main.ts":'import * as ns from "./module"; console.log(ns[key]);',
    "src/module.ts":'export const live=1; export {live as other}; export type Foo=number;'});
  const r=analyzeExports(f.root,analyze(f.root,{tracked:f.tracked}));
  assert.equal(r.unusedExports.length,0);assert.equal(r.unusedTypes.length,0);
  assert.deepEqual(r.sameSymbolAliases[0].names,["live","other"]);
});
test("dependency checker distinguishes imports, tool commands, coverage, ambient types and unused dependencies",async()=>{
  const {analyzeDependencies}=await import("../src/dependency-analysis.mjs");
  const {analyzeImports}=await import("../src/js-analysis.mjs");
  const f=fixture({
    "package.json":JSON.stringify({name:"test",scripts:{test:"vitest run --coverage",build:"vite build && tsc --noEmit"},dependencies:{lodash:"1",unused:"1"},devDependencies:{vitest:"1",vite:"1",typescript:"1","@types/node":"1","@vitest/coverage-v8":"1",unusedDev:"1"}}),
    "index.html":'<script type="module" src="/src/main.ts"></script>',
    "src/main.ts":'import "lodash"; import "missing";',
    "tsconfig.json":'{"compilerOptions":{"types":["node"]}}'
  });
  const g=analyze(f.root,{tracked:f.tracked}),r=analyzeDependencies(f.root,g,analyzeImports(f.root,g));
  assert.deepEqual(r.unusedDependencyCandidates.map(x=>x.name).sort(),["unused","unusedDev"]);
  assert.ok(r.unlistedDependencies.some(x=>x.name==="missing"));
  assert.ok(r.usedDependencies.some(x=>x.name==="typescript"));
  assert.ok(r.usedDependencies.some(x=>x.name==="@types/node"));
  assert.ok(r.usedDependencies.some(x=>x.name==="@vitest/coverage-v8"));
});
test("pnpm named/default catalogs and workspace declarations are validated",async()=>{
  const {analyzeDependencies}=await import("../src/dependency-analysis.mjs");
  const f=fixture({
    "package.json":JSON.stringify({name:"root",dependencies:{a:"catalog:",b:"catalog:build",c:"catalog:",child:"workspace:*",missing:"workspace:*"}}),
    "pnpm-workspace.yaml":"packages:\n  - packages/*\ncatalog:\n  a: 1.0.0\ncatalogs:\n  build:\n    b: 2.0.0\n",
    "packages/child/package.json":'{"name":"child"}'
  });
  const g=analyze(f.root,{tracked:f.tracked}),r=analyzeDependencies(f.root,g,{observedDependencies:{}});
  assert.deepEqual(r.catalogIssues.map(x=>x.name).sort(),["c","missing"]);
  assert.ok(r.workspaceMembers.some(x=>x.name==="child"));
});
test("package resolvers and framework runtime specifiers are not false unlisted dependencies",async()=>{
  const {analyzeImports}=await import("../src/js-analysis.mjs");
  const {analyzeDependencies}=await import("../src/dependency-analysis.mjs");
  const f=fixture({
    "package.json":JSON.stringify({name:"fixture",dependencies:{"pdfjs-dist":"1",react:"1"},devDependencies:{"@types/react":"1",wrangler:"1"}}),
    "index.html":'<script type="module" src="/src/main.ts"></script>',
    "src/main.ts":'import {createRequire} from "node:module"; import "react"; import "cloudflare:workers"; createRequire(import.meta.url).resolve("pdfjs-dist/package.json");',
    ".github/workflows/ci.yml":'on: push\njobs:\n  build:\n    steps:\n      - run: >-\n          "./node_modules/.bin/wrangler" deploy\n'
  });
  const g=analyze(f.root,{tracked:f.tracked}),i=analyzeImports(f.root,g),d=analyzeDependencies(f.root,g,i);
  assert.ok(i.observedDependencies["pdfjs-dist"]);assert.ok(!i.observedDependencies["cloudflare:workers"]);
  assert.deepEqual(d.unusedDependencyCandidates,[]);
});
test("all tracked file extensions are candidates; manual documented commands and tsconfig declarations retain evidence",()=>{
  const f=fixture({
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
  const g=analyze(f.root,{tracked:f.tracked});
  assert.ok(g.used["scripts/manual.test.mjs"]);assert.ok(g.used["scripts/prepare.py"]);assert.ok(g.used["tests/model.qnt"]);
  assert.ok(g.used["server/tsconfig.json"]);assert.ok(g.used["server/api.d.ts"]);assert.ok(g.used[".gitattributes"]);
  assert.deepEqual(g.unusedSuspects,["public/artifact.unknown","server/dead.ts"]);
});
test("dynamic template path evidence is attached without suppressing possible unused assets",()=>{
  const f=fixture({"package.json":'{"scripts":{"seed":"node scripts/seed.mjs"}}',
    "scripts/seed.mjs":'readFileSync(`tests/fixtures/${name}.jpg`);',
    "tests/fixtures/a.jpg":"image","public/unrelated.png":"image"});
  const r=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(r.unusedSuspects,["public/unrelated.png","tests/fixtures/a.jpg"]);
  assert.ok(r.possibleDynamicReferences["tests/fixtures/a.jpg"].some(x=>x.file==="scripts/seed.mjs"));
  assert.ok(!r.possibleDynamicReferences["public/unrelated.png"]);
});
test("tool configuration default export is consumed; dynamic runtime class names remain visible with evidence",async()=>{
  const {analyzeExports}=await import("../src/export-analysis.mjs");
  const f=fixture({
    "package.json":'{"scripts":{"test":"playwright test"}}',
    "playwright.config.ts":"export default {}; export const spare=1;",
    "e2e/example.spec.ts":'import "./worker"; const binding={className:"Ledger"};',
    "e2e/worker.ts":"export class Ledger {}"
  });
  const r=analyzeExports(f.root,analyze(f.root,{tracked:f.tracked}));
  assert.ok(!r.unusedExports.some(x=>x.name==="default"));assert.ok(r.unusedExports.some(x=>x.name==="spare"));
  assert.ok(r.unusedExports.find(x=>x.name==="Ledger")?.possibleRuntimeConsumers?.length);
});
test("namespace property and type member accesses do not hide unused exports",async()=>{
  const {analyzeExports}=await import("../src/export-analysis.mjs");
  const f=fixture({"index.html":'<script type="module" src="/src/main.ts"></script>',
    "src/main.ts":'import * as lib from "./lib"; const value: lib.Foo=lib.live; console.log(lib["other"],value);',
    "src/lib.ts":"export const live=1; export const other=2; export const dead=3; export type Foo=number; export type Unused=number;"});
  const r=analyzeExports(f.root,analyze(f.root,{tracked:f.tracked}));
  assert.deepEqual(r.unusedExports.map(x=>x.name),["dead"]);
  assert.deepEqual(r.unusedTypes.map(x=>x.name),["Unused"]);
});
test("pnpm workspace entry exports, subpaths and tsconfig aliases resolve to local tracked files",async()=>{
  const {analyzeImports}=await import("../src/js-analysis.mjs");
  const f=fixture({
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
  const g=analyze(f.root,{tracked:f.tracked}),i=analyzeImports(f.root,g);
  assert.ok(g.used["src/util.ts"]);assert.ok(g.used["packages/ui/src/widget.ts"]);
  assert.ok(g.unusedSuspects.includes("packages/ui/src/dead.ts"));
  assert.deepEqual(i.unlistedImportCandidates,[]);
});
test("local workspace imports count declared dependency consumption and package-level external dependencies",async()=>{
  const {analyzeImports}=await import("../src/js-analysis.mjs"),{analyzeDependencies}=await import("../src/dependency-analysis.mjs");
  const f=fixture({
    "package.json":'{"name":"root","dependencies":{"child":"workspace:*"}}',
    "pnpm-workspace.yaml":"packages:\n  - packages/*\n",
    "index.html":'<script type="module" src="/src/main.ts"></script>',
    "src/main.ts":'import {x} from "child";',
    "packages/child/package.json":'{"name":"child","main":"./src/main.ts","dependencies":{"external":"1"}}',
    "packages/child/src/main.ts":'import "external"; export const x=1;',
  });
  const g=analyze(f.root,{tracked:f.tracked}),i=analyzeImports(f.root,g),d=analyzeDependencies(f.root,g,i);
  assert.deepEqual(i.unlistedImportCandidates,[]);assert.deepEqual(d.unusedDependencyCandidates,[]);
  assert.ok(d.usedDependencies.some(x=>x.name==="child"));
});
test("semantic enum and namespace members detect unused members across imported aliases",async()=>{
  const {analyzeMembers}=await import("../src/member-analysis.mjs");
  const f=fixture({
    "index.html":'<script type="module" src="/src/main.ts"></script>',
    "src/main.ts":'import {Colors as C, Helpers} from "./lib"; console.log(C.Red,Helpers.used());',
    "src/lib.ts":'export enum Colors {Red,Blue} export namespace Helpers {export function used(){return 1;} export function dead(){return 2;}}'
  });
  const g=analyze(f.root,{tracked:f.tracked}),r=analyzeMembers(f.root,g);
  assert.deepEqual(r.enumMembers.map(x=>x.name),["Blue"]);
  assert.deepEqual(r.namespaceMembers.map(x=>x.name),["dead"]);
});
test("dynamic enum value use preserves all members instead of claiming unused",async()=>{
  const {analyzeMembers}=await import("../src/member-analysis.mjs");
  const f=fixture({"index.html":'<script type="module" src="/src/main.ts"></script>',
    "src/main.ts":'import {Colors} from "./lib"; Object.values(Colors);',
    "src/lib.ts":"export enum Colors {Red,Blue}"});
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(analyzeMembers(f.root,g).enumMembers,[]);
});

test("import.meta.resolve counts a package as used without importing its entry",async()=>{
  const {analyzeImports}=await import("../src/js-analysis.mjs");
  const {analyzeDependencies}=await import("../src/dependency-analysis.mjs");
  const f=fixture({"package.json":'{"scripts":{"compare":"node compare.mjs"},"devDependencies":{"knip":"1"}}',"compare.mjs":'console.log(import.meta.resolve("knip"));'});
  const g=analyze(f.root,{tracked:f.tracked}),i=analyzeImports(f.root,g),d=analyzeDependencies(f.root,g,i);
  assert.ok(i.observedDependencies.knip);assert.deepEqual(d.unusedDependencyCandidates,[]);
});
test("package manager install commands are not binaries, explicit exec still is",async()=>{
  const {analyzeDependencies}=await import("../src/dependency-analysis.mjs");
  const f=fixture({
    "package.json":JSON.stringify({scripts:{setup:"pnpm install --frozen-lockfile && npm install && pnpm exec install"}})
  });
  const g=analyze(f.root,{tracked:f.tracked});
  const result=analyzeDependencies(f.root,g,{observedDependencies:{}});
  assert.deepEqual(result.unlistedBinaryCandidates.map(x=>x.binary),["install"]);
});
test("Vite aliases resolve imports, CSS and globs, with publicDir instead of the default",async()=>{
  const {analyzeImports}=await import("../src/js-analysis.mjs");
  const f=fixture({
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
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unusedSuspects,["images/dead.svg","public/icon.svg","static/extra.svg"]);
  assert.deepEqual(g.localModules["src/main.ts"]["@/lib"],["src/lib.ts"]);
  assert.match(g.used["images/a.png"].at(-1).why,/Vite alias/);
  assert.deepEqual(analyzeImports(f.root,g).unlistedImportCandidates,[]);
});
test("Vite callback config, explicit override and disabled publicDir respect alias boundaries",async()=>{
  const f=fixture({
    "vite.config.ts":`export default defineConfig(()=>{const publicDir=false;
      return {publicDir,resolve:{alias:[{find:"app",replacement:"./src"}]}}})`,
    "index.html":'<script src="/main.ts"></script><img src="/icon.svg">',
    "main.ts":'import "app/live"; import "apple/dead"; import "app/missing"',
    "src/live.ts":"", "src/le/dead.ts":"", "public/icon.svg":"", "public/_headers":""
  });
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unusedSuspects,["public/_headers","public/icon.svg","src/le/dead.ts"]);
  assert.equal(g.unresolved[0].target,"src/missing");
  const {analyzeImports}=await import("../src/js-analysis.mjs");
  const modules=analyzeImports(f.root,g);
  assert.deepEqual(modules.unresolvedImportCandidates.map(x=>x.specifier),["app/missing"]);
  assert.deepEqual(modules.unlistedImportCandidates.map(x=>x.dependency),["apple"]);
  assert.ok(analyze(f.root,{tracked:f.tracked,publicDir:"public"}).used["public/icon.svg"]);
});
test("read paths distinguish concrete, guarded, shadowed and unresolved references",()=>{
  const f=fixture({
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
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unusedSuspects,["data/dead.txt"]);
  assert.equal(g.resolvedReads[0].target,"data/live.txt");
  assert.equal(g.optionalReads[0].target,"optional.txt");
  assert.deepEqual(g.unresolved.map(u=>u.line),[7,9]);
  assert.equal(g.unresolved[1].initializer,"resolve(root,name)");
  assert.equal(g.unresolved[0].trace.at(-1).file,"main.js");
});
test("staging a Vite publicDir only retains referenced assets and their source trace",()=>{
  const f=fixture({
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
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unusedSuspects,["src/pwa/dead.png"]);
  assert.match(g.used["src/pwa/used.png"].at(-1).why,/vite.config.ts:4 copy/);
});

test("literal map inputs retain correlated filenames and one-hop copies only",()=>{
  const f=fixture({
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
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unusedSuspects,["images/dead-thumb.jpg","images/sea.jpg","images/tree.mp4"]);
  assert.equal(g.resolvedReads.length,4);
  assert.equal(g.resolvedReads.find(r=>r.target==="images/sea-thumb.jpg").viaLine,7);
  assert.deepEqual(g.unresolved.map(r=>r.line),[2]);
  assert.ok(g.possibleDynamicReferences["images/dead-thumb.jpg"]);
});

test("incomplete map rows, shadowed bindings and conditional reads remain uncertain",()=>{
  const f=fixture({
    "index.html":'<script src="main.js"></script>',
    "main.js":`[{id:"used"},{other:"absent"}].map(item=>readFileSync(\`img/\${item.id}.png\`));
      [{id:"skip"}].map(item=>{if(enabled)readFileSync(\`img/\${item.id}.png\`)});
      [{id:"skip"}].map(item=>{const readFileSync=mock; readFileSync(\`img/\${item.id}.png\`)});
      [{id:"skip"}].map(item=>{function nested(item){readFileSync(\`img/\${item.id}.png\`)}});
      [{id:runtime}].map(item=>readFileSync(\`img/\${item.id}.png\`));`,
    "img/used.png":"", "img/skip.png":""
  });
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unusedSuspects,["img/skip.png"]);
  assert.deepEqual(g.unresolved.map(r=>r.line),[1,2,3,4,5]);
});

test("Miniflare class consumers require the same worker and a matching Vite bundle",async()=>{
  const {analyzeExports}=await import("../src/export-analysis.mjs");
  const f=fixture({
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
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.runtimeBindings,[{file:"test.ts",line:3,entry:"worker.ts",name:"Store",binding:"DB"}]);
  const unused=graph=>analyzeExports(f.root,graph).unusedExports.map(x=>x.file+":"+x.name).sort();
  assert.deepEqual(unused(g),["other.ts:Store","worker.ts:Remote","worker.ts:Unused"]);
  const disabled=analyze(f.root,{tracked:f.tracked,cloudflare:false});
  assert.deepEqual(disabled.runtimeBindings,[]);
  assert.ok(unused(disabled).includes("worker.ts:Store"));
});

test("workflow commands distinguish shell syntax, platform tools and package binaries",async()=>{
  const {analyzeDependencies}=await import("../src/dependency-analysis.mjs");
  const f=fixture({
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
  const check=githubActions=>analyzeDependencies(f.root,analyze(f.root,{tracked:f.tracked,githubActions}),{observedDependencies:{}});
  const r=check(true);
  assert.deepEqual(r.usedDependencies.map(x=>x.name),["typescript","vite"]);
  assert.deepEqual(r.unusedDependencyCandidates.map(x=>x.name),["wrangler","unused"]);
  assert.deepEqual(r.externalBinaries.map(x=>x.binary),["gh","jq","sha256sum","cut","wrangler"]);
  assert.deepEqual(r.unlistedBinaryCandidates.map(x=>x.binary),["unknown-tool","missing-build","jq"]);
  assert.deepEqual(check(false).usedDependencies,[]);
});

test("child processes respect import aliases and shadowing, and resolution retains subpaths",async()=>{
  const {analyzeImports}=await import("../src/js-analysis.mjs");
  const {analyzeDependencies}=await import("../src/dependency-analysis.mjs");
  const f=fixture({
    "package.json":JSON.stringify({scripts:{build:"node build.mjs"},dependencies:{assets:"1",unused:"1"},devDependencies:{typescript:"1"}}),
    "build.mjs":`import {execFileSync as run} from "node:child_process";
      import {createRequire} from "node:module";
      createRequire(import.meta.url).resolve("assets/package.json");
      run("tsc",["--noEmit"]);
      run("missing",[]);
      run("sha256sum",["out"]);
      function sample(run){run("unused",[])}`
  });
  const g=analyze(f.root,{tracked:f.tracked}),r=analyzeDependencies(f.root,g,analyzeImports(f.root,g));
  assert.deepEqual(r.unusedDependencyCandidates.map(x=>x.name),["unused"]);
  assert.deepEqual(r.unlistedBinaryCandidates.map(x=>x.binary),["missing"]);
  assert.equal(r.externalBinaries[0].binary,"sha256sum");
  assert.equal(r.usedDependencies.find(x=>x.name==="typescript").refs[0].line,4);
  const [proof]=r.usedDependencies.find(x=>x.name==="assets").refs;
  assert.equal(proof.specifier,"assets/package.json");
  assert.equal(proof.reason,"module resolution");
});

test("unused export evidence distinguishes local calls from shadowed names and recursion",async()=>{
  const {analyzeExports}=await import("../src/export-analysis.mjs");
  const f=fixture({
    "index.html":'<script src="/main.js"></script>', "main.js":'import "./lib.js";',
    "lib.js":`export function local(){}
      export function shadow(){}
      export function recursive(){recursive()}
      function test(shadow){shadow()}
      local();`
  });
  const r=analyzeExports(f.root,analyze(f.root,{tracked:f.tracked}));
  assert.deepEqual(r.unusedExports.map(x=>[x.name,x.localCallLines]),[
    ["local",[5]],["shadow",undefined],["recursive",undefined]
  ]);
});

test("URL parsing stays visible without competing with module-relative assets",()=>{
  const f=fixture({
    "index.html":'<script src="src/main.js"></script>',
    "src/main.js":`new URL(request.url);
      const icon="./live.svg";
      new URL(icon,import.meta.url);
      new URL(name,import.meta.url);
      new URL(remote,base);
      function shadow(URL){new URL(input)}`,
    "src/live.svg":"", "src/spare.svg":""
  });
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unusedSuspects,["src/spare.svg"]);
  assert.deepEqual(g.runtimeUrls.map(x=>x.line),[1]);
  assert.deepEqual(g.unresolved.map(x=>x.line),[4,5,6]);
  assert.equal(g.runtimeUrls[0].trace.at(-1).file,"src/main.js");
});

test("heredoc bodies, comments and quoted commands do not consume scripts or binaries",async()=>{
  const {analyzeDependencies}=await import("../src/dependency-analysis.mjs");
  const script=[
    "cat <<-'DOC'","\tnode false.js","\tbogus | fake","\tDOC",
    "echo 'node false.js' # node false.js","node live.js && missing",
    "cat <<END","node false.js","END","pnpm exec vite"
  ].join("\n");
  const f=fixture({"package.json":JSON.stringify({scripts:{check:script},devDependencies:{vite:"1",bogus:"1"}}),
    "false.js":"", "live.js":""});
  const g=analyze(f.root,{tracked:f.tracked});
  const d=analyzeDependencies(f.root,g,{observedDependencies:{}});
  assert.deepEqual(g.unusedSuspects,["false.js"]);
  assert.deepEqual(d.unlistedBinaryCandidates.map(x=>x.binary),["missing"]);
  assert.deepEqual(d.unusedDependencyCandidates.map(x=>x.name),["bogus"]);
});

test("ignore directives require real leading comments and report duplicate or obsolete rules",()=>{
  const f=fixture({
    "index.html":"", "asset.png":"",
    ".unused-check-ignore":"asset.png\n./asset.png\n[broken\n",
    "quoted.js":'const s="// unused-check:keep example";',
    "late.sh":"echo hi\n# unused-check:ignore-file too late",
    "manual.sh":"#!/bin/sh\n# unused-check:ignore-file operator\necho hi",
    "old.js":"// unused-check:ignore old spelling\nexport {};",
    "late.css":"p{} /* unused-check:ignore-file too late */",
    "late.html":"<main><!-- unused-check:ignore-file too late --></main>"
  });
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unusedSuspects,["late.css","late.html","late.sh","quoted.js"]);
  assert.deepEqual(Object.keys(g.ignored).sort(),["asset.png","manual.sh","old.js"]);
  assert.ok(g.diagnostics.some(x=>x.line===2 && /duplicate/.test(x.reason)));
  assert.ok(g.diagnostics.some(x=>x.line===3 && /invalid/.test(x.reason)));
  assert.ok(g.diagnostics.some(x=>x.file==="old.js" && /ignore-file/.test(x.reason)));
});

test("workspace export patterns respect exact blocks and do not exempt transitive members",async()=>{
  const {analyzeMembers}=await import("../src/member-analysis.mjs");
  const {analyzeExports}=await import("../src/export-analysis.mjs");
  const {analyzeImports}=await import("../src/js-analysis.mjs");
  const {analyzeDependencies}=await import("../src/dependency-analysis.mjs");
  const f=fixture({
    "package.json":'{"dependencies":{"ui":"workspace:*"}}',
    "pnpm-workspace.yaml":"packages:\n  - packages/*\n",
    "index.html":'<script src="app.ts"></script>',
    "app.ts":'import "ui/blocked"; import "ui/card";',
    "packages/ui/package.json":JSON.stringify({name:"ui",exports:{".":"./index.ts","./*":"./src/*.ts","./blocked":null,"./card":"./card.ts"}}),
    "packages/ui/index.ts":'import {Color} from "./private"; export const shade=Color.Red;',
    "packages/ui/private.ts":"export enum Color{Red,Blue} export const stray=1;",
    "packages/ui/card.ts":"", "packages/ui/src/card.ts":"", "packages/ui/src/blocked.ts":""
  });
  const g=analyze(f.root,{tracked:f.tracked});
  const imports=analyzeImports(f.root,g);
  assert.deepEqual(g.unusedSuspects,["packages/ui/src/blocked.ts","packages/ui/src/card.ts"]);
  assert.deepEqual(imports.unresolvedImportCandidates.map(x=>x.specifier),["ui/blocked"]);
  assert.deepEqual(analyzeMembers(f.root,g).enumMembers.map(x=>x.name),["Blue"]);
  assert.ok(analyzeExports(f.root,g).unusedExports.some(x=>x.name==="stray"));
  assert.deepEqual(analyzeDependencies(f.root,g,imports).unusedDependencyCandidates,[]);
});

test("constant imports cross the module and dependency graphs without guessing mutable paths",async()=>{
  const {analyzeImports}=await import("../src/js-analysis.mjs");
  const {analyzeDependencies}=await import("../src/dependency-analysis.mjs");
  const {analyzeExports}=await import("../src/export-analysis.mjs");
  const f=fixture({
    "package.json":JSON.stringify({scripts:{start:"node app.js"},dependencies:{lib:"1",dead:"1"}}),
    "app.js":`const path="./used.js", target=path, pkg="lib";
      import(target); import(pkg);
      let maybe="./orphan.js"; import(maybe);
      const generated="./generated.js"; import(generated);
      const asset="/generated.mjs"; import(/* @vite-ignore */ asset);`,
    "used.js":"export const used=1;", "orphan.js":""
  });
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unusedSuspects,["orphan.js"]);
  assert.deepEqual(g.unresolved.map(x=>x.reason),["dynamic import","untracked module target","untracked module target"]);
  assert.equal(g.unresolved.at(-1).target,"/generated.mjs");
  const i=analyzeImports(f.root,g);
  assert.deepEqual(i.unresolvedImportCandidates.map(x=>x.specifier),["./generated.js"]);
  assert.deepEqual(analyzeDependencies(f.root,g,i).unusedDependencyCandidates.map(x=>x.name),["dead"]);
  assert.deepEqual(analyzeExports(f.root,g).unusedExports,[]);
});

test("icons need a reachable HTML, manifest, CSS, Vite or Worker reference",()=>{
  const f=fixture({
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
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unresolved,[]);
  assert.deepEqual(g.candidates,["main.png","public/apple-touch-icon.png","public/icon-512.png","public/old.webmanifest","public/unused.ico","src/old.svg"]);
  assert.deepEqual(g.used["public/shortcut.svg"].map(x=>x.file),["index.html","public/pwa/site.json","public/shortcut.svg"]);
  assert.match(g.used["art/worker.ico"].at(-1).why,/readFileSync/);
});

test("literal loop reads preserve tuple pairs and warn on incomplete rows",()=>{
  const f=fixture({
    "package.json":'{"scripts":{"build":"node build.ts"}}',
    "build.ts":'import {readFileSync} from "node:fs";\n'+
      'for(const [name,ext] of [["a","png"],["b","ico"]] as const) readFileSync(`icons/${name}.${ext}`);\n'+
      'for(const name of ["c",runtime]) readFileSync(`icons/${name}.svg`);\n'+
      'for(const name of ["d"]) { const name=runtime; readFileSync(`icons/${name}.svg`); }',
    "icons/a.png":"","icons/b.ico":"","icons/a.ico":"","icons/b.png":"","icons/c.svg":"","icons/d.svg":""
  });
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.resolvedReads.map(x=>[x.target,x.loopLine]),[["icons/a.png",2],["icons/b.ico",2],["icons/c.svg",3]]);
  assert.deepEqual(g.unresolved.map(x=>x.line),[3,4]);
  assert.deepEqual(g.unusedSuspects,["icons/a.ico","icons/b.png","icons/d.svg"]);
});

test("generated Worker hints require a reachable exact output and preserve uncertainty",()=>{
  const f=fixture({
    "package.json":'{"scripts":{"build":"node build.js","test":"node check.js"}}',
    "build.js":'import {writeFileSync} from "node:fs"; writeFileSync(".worker/index.mjs",body);',
    "dead.js":'import {writeFileSync} from "node:fs"; writeFileSync(".worker/index.mjs",body);',
    "check.js":'import(new URL("./.worker/index.mjs",import.meta.url).href); import(new URL("./other.mjs",import.meta.url).href);'
  });
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unresolved.map(x=>x.possibleGenerators),[[{file:"build.js",line:1,target:".worker/index.mjs"}],undefined]);
});

test("arithmetic expansions keep nested commands and never run variable names",async()=>{
  const {shellCommands}=await import("../src/shell.mjs");
  assert.deepEqual(shellCommands('N=$((value | (bits & 2) + $(node count.js))) && node live.js'),
    [["node","count.js"],["node","live.js"]]);
});

test("dynamic JSX icons warn and explicit exceptions stay scoped",()=>{
  const f=fixture({
    "index.html":'<script src="/app.tsx"></script>',
    "app.tsx":'import "./ignored"; const a=<img src={icon}/>; const url="/used.svg"; const b=<img src={url}/>;',
    "ignored.tsx":'// unused-check:ignore-file managed by platform\nconst b=<img src={other}/>;',
    ".unused-check-ignore":"public/manual.ico\n","public/manual.ico":"","public/unknown.svg":"","public/used.svg":""
  });
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unusedSuspects,["public/unknown.svg"]);
  assert.deepEqual(g.suppressedUnknown.map(x=>x.file),["ignored.tsx"]);
  assert.deepEqual(g.unresolved.map(x=>[x.file,x.expression]),[["app.tsx","{icon}"]]);
});

test("browser fallback requires reachable HTML and a Vite public root",()=>{
  const icons={"public/favicon.ico":"","public/apple-touch-icon.png":"","private/favicon.ico":"",
    "public/old.png":"","public/archive/apple-touch-icon.png":""};
  const vite={"package.json":'{"scripts":{"build":"vite build"}}'};
  const check=files=>{const f=fixture({...icons,...files});return analyze(f.root,{tracked:f.tracked});};
  const g=check({...vite,"index.html":'<a href="/page.html">page</a>',"page.html":"hello"});
  assert.deepEqual(g.possibleBrowserFallbacks.map(x=>[x.file,x.url,x.trace.at(-1).file]),[
    ["public/favicon.ico","/favicon.ico","index.html"],
    ["public/apple-touch-icon.png","/apple-touch-icon.png","index.html"]]);
  assert.match(g.used["public/favicon.ico"].at(-1).why,/browser fallback/);
  assert.deepEqual(g.unusedSuspects,["private/favicon.ico","public/archive/apple-touch-icon.png","public/old.png"]);
  for(const files of [{"index.html":""},{...vite,"orphan.html":""},{...vite,"index.html":"","vite.config.js":"export default {publicDir:false}"},
    {...vite,"index.html":"","vite.config.js":"export default {publicDir:runtime}"},
    {...vite,"orphan.html":"",".unused-check-ignore":"orphan.html"}]){
    const no=check(files);
    assert.deepEqual(no.possibleBrowserFallbacks,[]);
    assert.ok(no.unusedSuspects.includes("public/favicon.ico"));
  }
});

test("fallback follows custom publicDir, per-page link types and explicit ignores",()=>{
  const files={"vite.config.ts":'export default {publicDir:"static"}',
    "index.html":'<link rel="SHORTCUT Icon" href="/brand.svg"><a href="other.html">more</a>',
    "other.html":'<link rel="apple-touch-icon" href="/brand.png">',
    "static/brand.png":"","static/brand.svg":"","static/apple-touch-icon.png":"","static/favicon.ico":"",
    "public/favicon.ico":"","static/favicon-old.ico":""};
  const f=fixture(files);
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.possibleBrowserFallbacks.map(x=>[x.html,x.url]),[["other.html","/favicon.ico"],["index.html","/apple-touch-icon.png"]]);
  assert.deepEqual(g.possibleBrowserFallbacks[0].trace.map(x=>x.file),["index.html","other.html"]);
  assert.deepEqual(g.unusedSuspects,["public/favicon.ico","static/favicon-old.ico"]);
  const one=fixture({...files,"other.html":'<link rel="icon" href="/brand.svg">',".unused-check-ignore":"static/apple-touch-icon.png"});
  const result=analyze(one.root,{tracked:one.tracked});
  assert.deepEqual(result.possibleBrowserFallbacks,[]);
  assert.ok(result.unusedSuspects.includes("static/favicon.ico"));
  assert.ok(result.ignored["static/apple-touch-icon.png"]);
});

test("Vite build evidence preserves partial loop reads and output boundaries",()=>{
  const files={"package.json":'{"scripts":{"build":"vite build && node pack.js"}}',
    "vite.config.js":'export default {build:{outDir:"site"}}',
    "pack.js":'import {readFileSync} from "node:fs"; const root="site";\n'+
      'for(const path of ["/index.html","/live.png",...more]) readFileSync(root+path);\n'+
      'const p=`${root}/assets/${name}`;readFileSync(p);\n'+
      'readFileSync(`site-old/${name}`);readFileSync(`dist/${name}`);readFileSync(`site/../src/${name}`);',
    "site/live.png":"","site/unused.png":""};
  const f=fixture(files);
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unusedSuspects,["site/unused.png"]);
  assert.equal(g.unresolved.length,5);
  assert.deepEqual(g.unresolved[0].possibleBuild.targets,["site/index.html"]);
  assert.equal(g.unresolved[1].possibleBuild.prefix,"site/assets/");
  assert.ok(g.unresolved.slice(2).every(x=>!x.possibleBuild));
  for(const command of ["node pack.js","vite build --outDir elsewhere && node pack.js"]){
    const other=fixture({...files,"package.json":JSON.stringify({scripts:{build:command}})});
    const r=analyze(other.root,{tracked:other.tracked});
    assert.ok(r.unresolved.length && r.unresolved.every(x=>!x.possibleBuild));
  }
});

test("directory reads require the same Node Dirent binding and output directory",()=>{
  const f=fixture({"package.json":'{"scripts":{"build":"vite build && node build.js"}}',
    "build.js":'import {readdirSync,readFileSync} from "node:fs";\n'+
      'const files=readdirSync("dist",{withFileTypes:true}).filter(f=>f.isFile());\n'+
      'files.map(f=>{const p=`${f.parentPath}/${f.name}`;readFileSync(p);readFileSync(`${f.parentPath}/${other.name}`)});\n'+
      'readdirSync("src",{withFileTypes:true}).map(f=>readFileSync(`${f.parentPath}/${f.name}`));\n'+
      'readdirSync("dist").map(f=>readFileSync(`${f.parentPath}/${f.name}`));'});
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unresolved.map(x=>x.possibleBuild?.via),["readdirSync",undefined,undefined,undefined]);
});

test("runtime writers need compatible directories and suffixes, Node bindings and reachability",()=>{
  const f=fixture({
    "package.json":'{"scripts":{"build":"node writer.js && node check.js"}}',
    "writer.js":'import {appendFileSync} from "node:fs"; const base=`art/${id}`;\n'+
      'appendFileSync(`${base}.trace`,"ok");\nappendFileSync(`art/old/${id}.trace`,"");\n'+
      'appendFileSync(`art/${id}.log`,""); { function writeFileSync(){} writeFileSync(`art/${id}.trace`,""); }',
    "dead.js":'import {writeFileSync} from "node:fs"; writeFileSync(`art/${id}.trace`,"");',
    "check.js":'import {readFileSync} from "node:fs"; readFileSync(`art/${id}.png.trace`);',
    "art/old.png.trace":""
  });
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unusedSuspects,["art/old.png.trace","dead.js"]);
  assert.equal(g.unresolved.length,1);
  assert.deepEqual(g.unresolved[0].possibleWriters,[{file:"writer.js",line:2,operation:"appendFileSync",
    shape:{prefix:"art/",suffix:".trace"}}]);
  assert.deepEqual(g.unresolved[0].possibleFiles,["art/old.png.trace"]);
});

test("runtime guards require the same const binding in the positive branch",()=>{
  const f=fixture({"package.json":'{"scripts":{"test":"node check.js"}}',
    "check.js":'import {readFileSync,existsSync} from "node:fs"; const path=choose?one:two;\n'+
      'if(existsSync(path)) readFileSync(path); else readFileSync(path);\n'+
      'existsSync(`${path}.meta`) ? readFileSync(`${path}.meta`) : "";\n'+
      'if(existsSync(path)){const path=other; readFileSync(path);}\n'+
      'if(existsSync(`${path}.log`)) readFileSync(`${path}.meta`);\n'+
      'if(existsSync(path)) later(()=>readFileSync(path));\n'+
      '{const existsSync=custom; if(existsSync(path)) readFileSync(path);}'});
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unresolved.map(x=>x.existsSyncLine),[2,undefined,3,undefined,undefined,undefined,undefined]);
});

test("temporary paths include local factory returns and keep ignored reads separate",()=>{
  const f=fixture({"package.json":'{"scripts":{"test":"node check.js"}}',
    "check.js":'import {mkdtempSync,readFileSync} from "node:fs"; import {join} from "node:path";\n'+
      'function setup(){const dir=join(mkdtempSync(prefix),"out");return {dir};}\n'+
      'const state=setup(); const {dir}=state; readFileSync(join(dir,"entry.js"));\n'+
      'readFileSync(join(process.env.RUNNER_TEMP,name));\n'+
      'function fake(process){readFileSync(join(process.env.RUNNER_TEMP,name));}\n'+
      'function other(){const mkdtempSync=custom;readFileSync(join(mkdtempSync(prefix),name));}',
    "manual.js":'// unused-check:ignore-file private fixture\nimport {readFileSync} from "node:fs";readFileSync(dynamic);'});
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unresolved.map(x=>x.runtimeOrigin),[{kind:"mkdtempSync",line:2},{kind:"RUNNER_TEMP",line:4},undefined,undefined]);
  assert.deepEqual(g.suppressedUnknown.map(x=>x.file),["manual.js"]);
});

test("Playwright paths require the test import and the matching callback parameters",()=>{
  const f=fixture({"package.json":'{"scripts":{"test":"node check.js"}}',
    "check.js":'import {readFileSync} from "node:fs";import {test} from "@playwright/test";\n'+
      'test("x",async({page},info)=>{const event=page.waitForEvent("download"); const file=await event;\n'+
      'readFileSync(await file.path());readFileSync(info.outputPath("out.json"));\n'+
      'const other=await page.waitForEvent("close");readFileSync(await other.path());});\n'+
      'custom("x",({},info)=>readFileSync(info.outputPath("out.json")));'});
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unresolved.map(x=>x.runtimeOrigin?.kind),["Playwright download","Playwright outputPath",undefined,undefined]);
});

test("runner input evidence follows direct callers without reading environment values",()=>{
  const f=fixture({"package.json":'{"scripts":{"start":"node main.js"}}',
    "main.js":'import {join} from "node:path";import {readFileSync} from "node:fs";\n'+
      'function config(dir){readFileSync(join(dir,"file.json"));}\n'+
      'function build(env){const {RUNNER_TEMP: temp}=env; const dir=join(temp,"build");config(dir);}\n'+
      'function other(env){const config=custom; config(join(env.RUNNER_TEMP,"other"));}\n'+
      'const {GITHUB_EVENT_PATH:event}=process.env; readFileSync(event);\n'+
      'function shadow(process){readFileSync(process.env.GITHUB_EVENT_PATH); }\nreadFileSync(join(process.env.RUNNER_TEMP,"file"));'});
  const g=analyze(f.root,{tracked:f.tracked});
  assert.equal(g.unresolved.length,4);
  assert.deepEqual(g.unresolved[0].possibleCallers,[{kind:"RUNNER_TEMP parameter",line:3,callLine:3}]);
  assert.deepEqual(g.unresolved[1].runtimeOrigin,{kind:"GITHUB_EVENT_PATH",line:5});
  assert.equal(g.unresolved[2].runtimeOrigin,undefined);
  const off=analyze(f.root,{tracked:f.tracked,githubActions:false});
  assert.equal(off.unresolved.length,4);
  assert.ok(off.unresolved.every(x=>!x.possibleCallers && !x.runtimeOrigin));
});

test("catalog usage and exact subpaths are scoped to the declaring workspace",async()=>{
  const {analyzeDependencies}=await import("../src/dependency-analysis.mjs");
  const f=fixture({
    "package.json":'{"scripts":{"start":"node index.js"},"imports":{"#a":"./root.js","#skip/*":"./*.js"}}',
    "index.js":'import "#a";',"root.js":"",
    "pnpm-workspace.yaml":"packages: ['packages/*', '!packages/excluded']\ncatalogs:\n  default:\n    dep: '1'\n  other:\n    dep: '2'\n",
    "packages/a/package.json":'{"dependencies":{"dep":"catalog:"},"imports":{"#a":"./unused.js"}}',
    "packages/a/dead.js":'import "#a";',"packages/a/unused.js":"",
    "packages/excluded/package.json":'{"dependencies":{"dep":"catalog:other"}}'
  });
  const graph=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(graph.unusedSubpaths,[{file:"package.json",name:"#skip/*",target:"./*.js"},{file:"packages/a/package.json",name:"#a",target:"./unused.js"}]);
  const report=analyzeDependencies(f.root,graph,{observedDependencies:{}});
  assert.deepEqual(report.catalogIssues,[]);
  assert.deepEqual(report.unusedCatalogEntries,[{file:"pnpm-workspace.yaml",namespace:"other",name:"dep"}]);
});

test("namespace findings respect shadowing, named consumers and dynamic keys",async()=>{
  const {analyzeExports}=await import("../src/export-analysis.mjs");
  const f=fixture({"index.html":'<script src="/main.ts"></script>',
    "main.ts":'import * as ns from "./lib"; import {live} from "./lib"; consume(ns); function f(ns:any){return ns.hidden;} live();',
    "lib.ts":"export const hidden=1;export function live(){} export type Spare=number;"});
  const result=analyzeExports(f.root,analyze(f.root,{tracked:f.tracked}));
  assert.deepEqual(result.nsExports.map(x=>x.name),["hidden"]);
  assert.deepEqual(result.nsTypes.map(x=>x.name),["Spare"]);
  writeFileSync(join(f.root,"main.ts"),'import * as ns from "./lib"; consume(ns); consume(ns[key]);');
  const dynamic=analyzeExports(f.root,analyze(f.root,{tracked:f.tracked}));
  assert.deepEqual(dynamic.nsExports,[]);
  assert.deepEqual(dynamic.nsTypes,[]);
});

test("overloads, resolution calls and type re-exports do not invent duplicates or cycles",async()=>{
  const {analyzeExports}=await import("../src/export-analysis.mjs");
  const {analyzeImports}=await import("../src/js-analysis.mjs");
  const f=fixture({"index.html":'<script src="/main.ts"></script>',
    "main.ts":'import "./a";import "./b";import "./c";',
    "a.ts":'export {type T} from "./b"; require.resolve("./c"); export function f(x:string):string; export function f(x:any){return x;}',
    "b.ts":'import "./a"; export type T=number;',
    "c.ts":'import "./a";'});
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(analyzeImports(f.root,g).runtimeCycles,[]);
  assert.deepEqual(analyzeExports(f.root,g).duplicateExports,[]);
  writeFileSync(join(f.root,"a.ts"),'import {type T, live} from "./b";console.log(live);');
  writeFileSync(join(f.root,"b.ts"),'import "./a";export type T=number;export const live=1;');
  assert.deepEqual(analyzeImports(f.root,analyze(f.root,{tracked:f.tracked})).runtimeCycles,[["a.ts","b.ts"]]);
});

test("dynamic reads report literal build arms and helper arguments without consuming tracked lookalikes",()=>{
  const f=fixture({
    "package.json":'{"scripts":{"build":"vite build && node pack.js"}}',
    "pack.js":'import {readFileSync} from "node:fs"; process.chdir("build");\n'+
      'const read=(path)=>readFileSync(path);read("worker.js");read(runtime);\n'+
      '{const read=custom;read("fake.js");}\n'+
      'readFileSync(`dist${path==="/" ? "/index.html" : path}`);\n'+
      'readFileSync(`dist${path==="/" ? "/../outside.html" : path}`);',
    "worker.js":"","fake.js":"","outside.html":""});
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.unusedSuspects,["fake.js","outside.html","worker.js"]);
  assert.equal(g.unresolved.length,3);
  assert.deepEqual(g.unresolved[0].possibleArguments,[{line:2,argument:"worker.js"}]);
  assert.deepEqual(g.unresolved[1].possibleBuild.targets,["dist/index.html"]);
  assert.equal(g.unresolved[2].possibleBuild,undefined);
});

test("Vite の独自ルート以外の暗黙アイコンは使用済みにしない",()=>{
  const f=fixture({"vite.config.ts":'export default {root:"web",publicDir:"static"}',
    "web/index.html":'<link rel="icon" href="/brand.png">',"web/static/brand.png":"",
    "web/static/apple-touch-icon.png":"","web/static/favicon.ico":"","public/favicon.ico":"","web/static/spare.png":""});
  const r=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(r.unusedSuspects,["public/favicon.ico","web/static/favicon.ico","web/static/spare.png"]);
  assert.match(r.used["web/static/apple-touch-icon.png"].at(-1).why,/browser fallback/);
});

test("CSS から参照する SVG 内の画像と別 SVG の断片を追跡し、SVG を HTML 入口にしない",()=>{
  const f=fixture({
    "package.json":'{"scripts":{"build":"vite build"}}',
    "index.html":'<script type="module" src="/src/start.ts"></script>',
    "src/start.ts":'import "./style.css";',
    "src/style.css":'.hero { background:url(./sprite.svg#mark); }',
    "src/sprite.svg":'<svg xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="./used.svg#dot"/><image href="./live.png"/><path fill="url(./paint.svg#blue)"/></svg>',
    "src/used.svg":"<svg/>","src/live.png":"png","src/paint.svg":"<svg/>",
    "src/spare.svg":'<svg><image href="./spare.png"/></svg>',"src/spare.png":"png"
  });
  const r=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(r.candidates,["src/spare.png","src/spare.svg"]);
  for(const name of ["used.svg","live.png","paint.svg"])
    assert.deepEqual(r.used["src/"+name].map(x=>x.file),["index.html","src/start.ts","src/style.css","src/sprite.svg","src/"+name]);
});

test("SVG の style 内の @import は表示方法に依存する参照として扱う",()=>{
  for(const spec of ['"./palette.css"','url("./palette.css")']){
    const f=fixture({
      "index.html":'<script type="module" src="/src/main.ts"></script>',
      "src/main.ts":'import "./assets/theme.svg";',
      "src/assets/theme.svg":'<svg xmlns="http://www.w3.org/2000/svg"><style>/* @import "./spare.css"; */ @import '+spec+';</style></svg>',
      "src/assets/palette.css":".palette { color: red; }","src/assets/spare.css":".spare { color: blue; }"
    });
    const r=analyze(f.root,{tracked:f.tracked});
    assert.deepEqual(r.candidates,["src/assets/spare.css"]);
    assert.match(r.used["src/assets/palette.css"].at(-1).why,/SVG display-dependent/);
  }
});

test("npm の優先 lock と CLI の提供元を実行位置から判定する",async()=>{
  const {analyzeDependencies}=await import("../src/dependency-analysis.mjs");
  const devDependencies={"@demo/tools":"1.0.0","@other/probe":"1.0.0","@ttokutake/unused-check":"1.0.0"};
  const lock=JSON.stringify({lockfileVersion:3,packages:{"":{devDependencies},
    "node_modules/@demo/tools":{version:"1.0.0",bin:{probe:"index.js"}}}});
  const f=fixture({"package.json":JSON.stringify({devDependencies,scripts:{check:"pnpm exec unused-check --files && probe"}}),
    "package-lock.json":"{}","npm-shrinkwrap.json":lock,"nested/package-lock.json":lock});
  const g=analyze(f.root,{tracked:f.tracked});
  assert.deepEqual(g.candidates.sort(),["nested/package-lock.json","package-lock.json"]);
  const result=analyzeDependencies(f.root,g,{observedDependencies:{}});
  assert.deepEqual(result.unusedDependencyCandidates.map(x=>x.name),["@other/probe"]);
  assert.deepEqual(result.unlistedBinaryCandidates,[]);
});
