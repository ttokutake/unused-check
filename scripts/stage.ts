/// <reference types="node" />
// unused-check:keep 作業ディレクトリに梱包用ファイルだけを生成する
import {copyFileSync,chmodSync,mkdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";

import {version,cli,targets,repository} from "./distribution.ts";

// Node の型定義では戻り値が object。梱包とランチャーの双方で読む項目だけを補う。
declare global {
  namespace NodeJS {
    interface ProcessReport {
      getReport(): { header: { glibcVersionRuntime?: string } };
    }
  }
}

const [binary,dir,notices]=process.argv.slice(2);
if(!binary || !dir || !notices)throw Error("usage: node stage.ts NATIVE_BINARY EMPTY_DIR NOTICES");
const {arch,platform}=process;
if(platform==="linux")process.report.excludeEnv=true;
const libc=platform==="linux"?(process.report.getReport().header.glibcVersionRuntime?"glibc":"musl"):null;
const target=[platform,arch,...(libc?[libc==="glibc"?"gnu":"musl"]:[])].join("-");
if(!targets.includes(target))throw Error("unsupported host");
const prefix=cli+"-";
function stage(subdir:"cli"|"native",manifest:Record<string,unknown>,input:string|URL,output:string){
  const dest=join(dir,subdir);
  mkdirSync(dest);
  copyFileSync(input,join(dest,output));
  chmodSync(join(dest,output),0o755);
  copyFileSync(new URL("../LICENSE",import.meta.url),join(dest,"LICENSE"));
  writeFileSync(join(dest,"package.json"),JSON.stringify({version,license:"MIT",
    repository:{type:"git",url:repository},
    publishConfig:{access:"public"},...manifest},null,2));
}
stage("cli",{name:cli,engines:{node:">=22.12.0"},
  description:"Git 追跡ファイルと JS・TS・CSS の未使用候補を検査",bin:{"unused-check":"launcher.cjs"},
  optionalDependencies:Object.fromEntries(targets.map(t=>[prefix+t,version]))},
  new URL("../npm/launcher.cts",import.meta.url),"launcher.cjs");
copyFileSync(new URL("../npm/README.md",import.meta.url),join(dir,"cli","README.md"));
stage("native",{name:prefix+target,description:"@ttokutake/unused-check 用 "+target+" バイナリ",os:[platform],cpu:[arch],...(libc?{libc:[libc]}:{})},
  binary,platform==="win32"?"probe.exe":"probe");
copyFileSync(notices,join(dir,"native","THIRD_PARTY_NOTICES"));
