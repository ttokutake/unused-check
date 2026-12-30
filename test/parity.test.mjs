import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync,mkdirSync,writeFileSync,rmSync } from "node:fs";
import { dirname,join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
test("independent checker agrees with Knip for core unused file/export/dependency fixture",()=>{
  const root=mkdtempSync(join(tmpdir(),"repo-usage-parity-"));
  try{
    const files={
      "package.json":JSON.stringify({name:"parity-fixture",private:true,type:"module",dependencies:{"left-pad":"1.3.0","is-number":"7.0.0"},scripts:{start:"node src/main.js"}}),
      "knip.json":'{"entry":["src/main.js"],"project":["src/**/*.js"]}',
      "src/main.js":'import {live} from "./lib.js"; import "is-number"; console.log(live);',
      "src/lib.js":"export const live=1; export const dead=2;",
      "src/orphan.js":"export const orphan=0;"
    };
    for(const [p,value] of Object.entries(files)){const path=join(root,p);mkdirSync(dirname(path),{recursive:true});writeFileSync(path,value);}
    execFileSync("git",["init","-q",root]);execFileSync("git",["-C",root,"add","."]);
    const comparator=fileURLToPath(new URL("../scripts/compare-knip.mjs",import.meta.url));
    const {knip,ours}=JSON.parse(execFileSync(process.execPath,[comparator,root],{encoding:"utf8"}));
    const flatten=category=>knip.issues.flatMap(issue=>issue[category].map(x=>[issue.file,x.name].join(":"))).sort();
    assert.deepEqual(ours.assets.unusedSuspects.map(x=>x+":"+x).sort(),flatten("files"));
    assert.deepEqual(ours.exports.unusedExports.map(x=>[x.file,x.name].join(":")).sort(),flatten("exports"));
    assert.deepEqual(ours.dependencies.unusedDependencyCandidates.filter(x=>x.group==="dependencies").map(x=>[x.file,x.name].join(":")).sort(),flatten("dependencies"));
  }finally{rmSync(root,{recursive:true,force:true});}
});

test("Vite alias and equivalent Knip paths agree on live and orphan modules",()=>{
  const root=mkdtempSync(join(tmpdir(),"unused-check-vite-"));
  try {
    const files={
      "package.json":JSON.stringify({name:"alias-fixture",private:true,type:"module",scripts:{start:"node src/main.js"}}),
      "knip.json":JSON.stringify({entry:["src/main.js"],project:["src/**/*.js"],paths:{"@/*":["./src/*"]}}),
      "vite.config.js":'import path from "node:path"; export default {resolve:{alias:{"@":path.resolve("src")}},publicDir:"static"};',
      "src/main.js":'import {live} from "@/lib.js"; console.log(live);',
      "src/lib.js":"export const live=1; export const unused=2;",
      "src/orphan.js":"export const orphan=0;",
      "index.html":'<img src="/live.png">',
      "static/live.png":"", "static/orphan.png":""
    };
    for(const [name,value] of Object.entries(files)){
      const path=join(root,name);
      mkdirSync(dirname(path),{recursive:true});
      writeFileSync(path,value);
    }
    execFileSync("git",["init","-q",root]);
    execFileSync("git",["-C",root,"add","."]);
    const comparator=fileURLToPath(new URL("../scripts/compare-knip.mjs",import.meta.url));
    const {knip,ours}=JSON.parse(execFileSync(process.execPath,[comparator,root],{encoding:"utf8"}));
    assert.deepEqual(knip.issues.filter(i=>i.files.length).map(i=>i.file),["src/orphan.js"]);
    assert.deepEqual(ours.assets.unusedSuspects,["src/orphan.js","static/orphan.png"]);
    assert.deepEqual(knip.issues.flatMap(i=>i.exports.map(e=>e.name)),["unused"]);
    assert.deepEqual(ours.exports.unusedExports.map(e=>e.name),["unused"]);
  } finally {rmSync(root,{recursive:true,force:true});}
});
