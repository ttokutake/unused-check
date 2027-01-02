import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {existsSync,mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {targets} from "../prototype/distribution.ts";
import {selectDumpbin} from "../scripts/check-dll.ts";

test("dumpbin は実行可能なホストを優先し、同じ CPU では新しい版を選ぶ",()=>{
  const path=(version:string,cpu:"x64"|"ARM64")=>"C:\\Program Files\\Microsoft Visual Studio\\VC\\Tools\\MSVC\\"+
    version+"\\bin\\Host"+cpu+"\\"+cpu+"\\dumpbin.exe";
  const old=path("14.9","x64"),current=path("14.10","x64"),arm=path("14.9","ARM64");
  const paths=[arm,current,old,""].join("\r\n");
  assert.equal(selectDumpbin(paths,"x64"),current);
  assert.equal(selectDumpbin(paths,"arm64"),arm);
  assert.equal(selectDumpbin(current,"arm64"),current);
  assert.throws(()=>selectDumpbin(arm,"x64"),/dumpbin/);
  assert.throws(()=>selectDumpbin("bin\\Hostx64\\x64\\dumpbin.exe","x64"),/dumpbin/);
  assert.throws(()=>selectDumpbin("","x64"),/dumpbin/);
});

test("アーカイブが不足・破損した場合に公開用の SHA256SUMS を残さない",t=>{
  const dir=mkdtempSync(join(tmpdir(),"incomplete archives "));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(join(dir,"cli.tgz"),"incomplete");
  function rejects(reason:RegExp){
    const result=spawnSync(process.execPath,["prototype/verify-archives.ts",dir],{encoding:"utf8"});
    assert.equal(result.status,1);
    assert.match(result.stderr,reason);
    assert.equal(existsSync(join(dir,"SHA256SUMS")),false);
  }
  rejects(/AssertionError/);
  for(const id of targets)writeFileSync(join(dir,id+".tgz"),"corrupt");
  rejects(/Command failed: tar/);
});
