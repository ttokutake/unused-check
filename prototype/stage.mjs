// unused-check:keep Build private staging packages, never publish or download
import {copyFileSync,chmodSync,mkdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";

const [binary,dir,notices]=process.argv.slice(2);
if(!binary || !dir || !notices)throw Error("usage: node stage.mjs NATIVE_BINARY EMPTY_DIR NOTICES");
const {arch,platform}=process;
const targets=["linux-x64-gnu","linux-x64-musl","linux-arm64-gnu","linux-arm64-musl",
  "darwin-x64","darwin-arm64","win32-x64","win32-arm64"];
if(platform==="linux")process.report.excludeEnv=true;
const libc=platform==="linux"?(process.report.getReport().header.glibcVersionRuntime?"glibc":"musl"):null;
const target=[platform,arch,...(libc?[libc==="glibc"?"gnu":"musl"]:[])].join("-");
if(!targets.includes(target))throw Error("unsupported host");
const prefix="@ttokutake/unused-check-", version="0.0.0";
function stage(subdir,manifest,input,output){
  const dest=join(dir,subdir);
  mkdirSync(dest);
  copyFileSync(input,join(dest,output));
  chmodSync(join(dest,output),0o755);
  copyFileSync(new URL("../LICENSE",import.meta.url),join(dest,"LICENSE"));
  writeFileSync(join(dest,"package.json"),JSON.stringify({private:true,version,license:"MIT",...manifest},null,2));
}
stage("cli",{name:"unused-check",bin:{"unused-check":"launcher.cjs"},
  optionalDependencies:Object.fromEntries(targets.map(t=>[prefix+t,version]))},
  new URL("./launcher.cjs",import.meta.url),"launcher.cjs");
stage("native",{name:prefix+target,os:[platform],cpu:[arch],...(libc?{libc:[libc]}:{})},
  binary,platform==="win32"?"probe.exe":"probe");
copyFileSync(notices,join(dir,"native","THIRD_PARTY_NOTICES"));
