#!/usr/bin/env node
// unused-check:keep Staged npm executable for the local distribution rehearsal
const {spawnSync}=require("node:child_process");
const {platform,arch}=process;
if(platform==="linux")process.report.excludeEnv=true;
const libc=platform==="linux" ? (process.report.getReport().header.glibcVersionRuntime?"-gnu":"-musl") : "";
const name="@ttokutake/unused-check-"+platform+"-"+arch+libc;
try {
  const bin=require.resolve(name+"/probe"+(platform==="win32"?".exe":""));
  const result=spawnSync(bin,process.argv.slice(2),{stdio:"inherit",shell:false});
  if(result.error)throw result.error;
  process.exitCode=result.status??2;
} catch {
  console.error("Missing or unusable binary for "+name+". Install with optional dependencies enabled.");
  process.exitCode=2;
}
