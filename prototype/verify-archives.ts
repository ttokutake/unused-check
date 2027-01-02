// unused-check:keep 統合試験は Linux x64 glibc 上で動かす。異なる対象のバイナリは起動しない。
import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdtempSync,readFileSync,readdirSync,writeFileSync,rmSync,statSync} from "node:fs";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";

import {targets as ids,cli} from "./distribution.ts";
import {inspect} from "./archive.ts";

const dir=resolve(process.argv[2]);
const names=ids.map(id=>cli+"-"+id);
const tar=(id:string)=>"file:"+join(dir,id+".tgz");
const files=[...ids,"cli"].map(id=>id+".tgz").sort();
assert.deepEqual(readdirSync(dir).sort(),files);
for(const id of [...ids,"cli"])inspect(dir,id);
const overrides=Object.fromEntries(ids.map((id,i)=>[names[i],tar(id)]));
for(const [index,id] of ids.entries()){
  const cwd=mkdtempSync(join(tmpdir(),"all-archives-"));
  try{
    const [os,cpu,abi]=id.split("-");
    const flags=index===0?[]:["--os="+os,"--cpu="+cpu];
    if(index&&abi)flags.push("--libc="+(abi==="gnu"?"glibc":"musl"));
    writeFileSync(join(cwd,"package.json"),JSON.stringify({private:true,overrides,dependencies:{[cli]:tar("cli")}}));
    execFileSync("npm",["install","--offline","--ignore-scripts","--no-audit","--no-fund","--cache",join(cwd,"cache"),...flags],{cwd});
    const modules=join(cwd,"node_modules");
    const pkg=JSON.parse(readFileSync(join(modules,cli,"package.json"),"utf8"));
    assert.equal(pkg.name,cli);
    assert.deepEqual(pkg.optionalDependencies,Object.fromEntries(names.map(n=>[n,pkg.version])));
    const selected=join(modules,names[index]);
    assert.deepEqual(readdirSync(join(modules,"@ttokutake")).sort(),["unused-check","unused-check-"+id]);
    const binary=join(selected,os==="win32"?"probe.exe":"probe");
    assert.ok(statSync(binary).size>0);
    assert.deepEqual(readFileSync(binary),execFileSync("tar",["-xOf",join(dir,id+".tgz"),"package/"+(os==="win32"?"probe.exe":"probe")],{maxBuffer:64*1024*1024}));
    if(index===0){
      const command=join(modules,".bin","unused-check");
      execFileSync("git",["init","-q"],{cwd});
      writeFileSync(join(cwd,"index.html"),"<html></html>");
      writeFileSync(join(cwd,"check.js"),"throw Error()");
      execFileSync("git",["add","index.html","check.js"],{cwd});
      const result=spawnSync(command,["--files"],{cwd});
      assert.equal(result.status,1);
      assert.deepEqual(JSON.parse(result.stdout.toString()).findings.map((f:{file:string})=>f.file),["check.js"]);
      writeFileSync(join(cwd,"index.html"),'<script type="module" src="./check.js"></script>');
      assert.equal(JSON.parse(execFileSync(command,["--files"],{cwd,encoding:"utf8"})).errors,0);
    }
    console.log(id,index===0?"実行確認":"npm の対象指定による選択確認");
  }finally{rmSync(cwd,{recursive:true,force:true});}
}

// 実際の導入入口も独立した空ディレクトリで確認。公開後の経過時間はローカルでは検証できない。
const consumer=mkdtempSync(join(tmpdir(),"pnpm-archives-"));
try{
  writeFileSync(join(consumer,"package.json"),JSON.stringify({
    private:true,devDependencies:{[cli]:tar("cli")},scripts:{"check:files":"unused-check --files"}
  }));
  writeFileSync(join(consumer,"pnpm-workspace.yaml"),[
    "minimumReleaseAge: 4320","minimumReleaseAgeStrict: true","minimumReleaseAgeIgnoreMissingTime: false",
    "overrides: "+JSON.stringify(overrides),""
  ].join("\n"));
  execFileSync("pnpm",["install","--offline","--ignore-scripts","--no-frozen-lockfile"],{cwd:consumer});
  execFileSync("git",["init","-q"],{cwd:consumer});
  writeFileSync(join(consumer,"index.html"),"<main></main>");
  execFileSync("git",["add","index.html","package.json","pnpm-lock.yaml","pnpm-workspace.yaml"],{cwd:consumer});
  const check=()=>spawnSync("pnpm",["--silent","check:files"],{cwd:consumer});
  const clean=check();
  assert.equal(clean.status,0,clean.stderr.toString());
  writeFileSync(join(consumer,"orphan.ts"),"export const unused=1");
  execFileSync("git",["add","orphan.ts"],{cwd:consumer});
  const orphan=check();
  assert.equal(orphan.status,1);
  assert.deepEqual(JSON.parse(orphan.stdout.toString()).findings.map((f:{file:string})=>f.file),["orphan.ts"]);
  console.log("pnpm check:files 終了 0 / 1");
}finally{rmSync(consumer,{recursive:true,force:true});}

// 全試験成功後にだけ、sha256sum -c と公開処理の双方で読める形式で記録する。
const sums=files.map(file=>createHash("sha256").update(readFileSync(join(dir,file))).digest("hex")+"  "+file+"\n").join("");
writeFileSync(join(dir,"SHA256SUMS"),sums,{flag:"wx"});
process.stdout.write(sums);
