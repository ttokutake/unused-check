// Visual Studio が提供する dumpbin を使い、ランナー自身の CPU を優先する。
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {win32} from "node:path";

export function selectDumpbin(paths:string,arch:string){
  assert.ok(["x64","arm64"].includes(arch));
  const tools=paths.split(/\r?\n/).map(s=>s.trim()).filter(s=>win32.isAbsolute(s)&&
    /\\bin\\Host(?:x64|arm64)\\(?:x64|arm64)\\dumpbin\.exe$/i.test(s));
  tools.sort((a,b)=>b.localeCompare(a,"en",{numeric:true}));
  const native=tools.find(s=>s.toLowerCase().endsWith("\\host"+arch+"\\"+arch+"\\dumpbin.exe"));
  const tool=native??tools.find(s=>s.toLowerCase().endsWith("\\hostx64\\x64\\dumpbin.exe"));
  assert.ok(tool,"dumpbin.exe が見つかりません");
  return tool;
}

if(import.meta.main){
  const programs=process.env["ProgramFiles(x86)"];
  assert.ok(programs,"ProgramFiles(x86) が必要です");
  const vswhere=win32.join(programs,"Microsoft Visual Studio","Installer","vswhere.exe");
  const paths=execFileSync(vswhere,["-latest","-products","*","-utf8","-find",
    "VC\\Tools\\MSVC\\*\\bin\\Host*\\*\\dumpbin.exe"],{encoding:"utf8"});
  execFileSync(selectDumpbin(paths,process.arch),["/DEPENDENTS","prototype/target/release/unused-check-probe.exe"],{stdio:"inherit"});
}
