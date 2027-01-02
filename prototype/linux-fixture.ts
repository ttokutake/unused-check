// Debian と Alpine の隔離コンテナ内でだけ実行する。
import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import {accessSync,constants,mkdirSync,readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";

const {ARCH,ABI}=process.env;
assert.equal(process.arch,ARCH);
assert.ok(ABI==="gnu"||ABI==="musl");
const id="linux-"+ARCH+"-"+ABI;
const file=id+".tgz";
const platform=join("node_modules","@ttokutake","unused-check-"+id);
const cwd="project";
mkdirSync(cwd);
execFileSync("git",["init","-q"],{cwd});
writeFileSync("project/index.html","<main></main>\n");
execFileSync("git",["add","index.html"],{cwd});

if(ABI==="gnu"){
  assert.equal(execFileSync("getconf",["GNU_LIBC_VERSION"],{encoding:"utf8"}).trim(),"glibc 2.36");
  mkdirSync(platform,{recursive:true});
  execFileSync("tar",["-xzf","host-cli.tar.gz"]);
  execFileSync("tar",["-xzf",file,"-C",platform,"--strip-components=1"]);
  execFileSync(process.execPath,["../package/launcher.cjs","--files"],{cwd,stdio:"inherit"});
}else{
  // 標準出力には検証済みの tgz だけを流す。
  mkdirSync("stage");
  mkdirSync("consumer");
  const stdio:["ignore",number,number]=["ignore",2,2];
  execFileSync(process.execPath,["prototype/stage.ts","probe","stage","notices"],{stdio});
  execFileSync(process.execPath,["prototype/install-fixture.ts","stage","consumer"],{stdio});
  const installed=join("consumer",platform);
  accessSync(join(installed,"probe"),constants.X_OK);
  for(const [name,source] of [["THIRD_PARTY_NOTICES","notices"],["probe","probe"],["LICENSE","LICENSE"]]){
    assert.deepEqual(readFileSync(join(installed,name)),readFileSync(source));
  }
  assert.deepEqual(readFileSync("consumer/node_modules/@ttokutake/unused-check/LICENSE"),readFileSync("LICENSE"));
  writeFileSync("project/check.js","console.log(1)\n");
  execFileSync("git",["add","check.js"],{cwd});
  const cli="../consumer/node_modules/.bin/unused-check";
  const result=spawnSync(cli,["--project","--ci"],{cwd,encoding:"utf8",stdio:["ignore","pipe","inherit"]});
  if(result.error)throw result.error;
  console.error(result.stdout);
  assert.equal(result.status,1);
  const report=JSON.parse(result.stdout);
  assert.equal(report.errors,1);
  assert.deepEqual(report.findings.map((f:{file:string})=>f.file),["check.js"]);
  writeFileSync("project/index.html",'<script type="module" src="./check.js"></script>\n');
  execFileSync(cli,["--project","--ci"],{cwd,stdio});
  process.stdout.write(readFileSync(join("consumer",file)));
}
