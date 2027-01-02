// unused-check:keep 統合試験は Linux x64 glibc 上で動かす。異なる対象のバイナリは起動しない。
import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import {mkdtempSync,readFileSync,readdirSync,writeFileSync,rmSync,statSync} from "node:fs";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";

const dir=resolve(process.argv[2]);
const ids=["linux-x64-gnu","linux-arm64-gnu","linux-x64-musl","linux-arm64-musl",
  "darwin-x64","darwin-arm64","win32-x64","win32-arm64"];
const cli="@ttokutake/unused-check";
const names=ids.map(id=>cli+"-"+id);
const tar=id=>"file:"+join(dir,id+".tgz");
assert.deepEqual(readdirSync(dir).sort(),[...ids,"cli"].map(id=>id+".tgz").sort());
for(const id of [...ids,"cli"]){
  const file=join(dir,id+".tgz");
  const list=execFileSync("tar",["-tzf",file],{encoding:"utf8"}).trim().split("\n");
  const extra=id==="cli"?["README.md","launcher.cjs"]:["THIRD_PARTY_NOTICES",id.startsWith("win32")?"probe.exe":"probe"];
  assert.deepEqual(list.sort(),["LICENSE","package.json",...extra].map(n=>"package/"+n).sort());
  const get=name=>execFileSync("tar",["-xOf",file,"package/"+name],{maxBuffer:16*1024*1024});
  const pkg=JSON.parse(get("package.json"));
  assert.equal(pkg.name,id==="cli"?cli:cli+"-"+id);
  assert.equal(pkg.version,"0.1.0");
  assert.equal(pkg.license,"MIT");
  assert.ok(!pkg.private&&!pkg.scripts);
  assert.deepEqual(get("LICENSE").toString().replaceAll("\r\n","\n"),readFileSync("LICENSE","utf8"));
  if(id!=="cli"){
    const text=get("THIRD_PARTY_NOTICES").toString();
    assert.ok(text.includes("Rust Standard Library")&&text.includes("oxc_parser "));
    assert.equal(text.includes("musl 1.2.5\n"),id.endsWith("-musl"));
  }
}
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
    const pkg=JSON.parse(readFileSync(join(modules,cli,"package.json")));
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
      assert.deepEqual(JSON.parse(result.stdout).findings.map(f=>f.file),["check.js"]);
      writeFileSync(join(cwd,"index.html"),'<script type="module" src="./check.js"></script>');
      assert.equal(JSON.parse(execFileSync(command,["--files"],{cwd})).errors,0);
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
  assert.deepEqual(JSON.parse(orphan.stdout).findings.map(f=>f.file),["orphan.ts"]);
  console.log("pnpm check:files 終了 0 / 1");
}finally{rmSync(consumer,{recursive:true,force:true});}
