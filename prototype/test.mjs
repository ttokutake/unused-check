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
