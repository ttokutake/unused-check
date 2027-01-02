// Linux 配布専用。通常の cargo build では実行しない。
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {chmodSync,closeSync,copyFileSync,existsSync,mkdirSync,mkdtempSync,openSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import ts from "typescript";
import {tmpdir} from "node:os";
import {delimiter,join,resolve} from "node:path";

const rust="rust:1.101.0-bookworm@sha256:2c873f08f668851095c2df73442a1a3097ba696d5a3ad46b05b52b69cf6b2e19";
const debian="node:22.12.0-bookworm@sha256:0e910f435308c36ea60b4cfd7b80208044d77a074d16b768a81901ce938a62dc";
const probe="prototype/target/release/unused-check-probe";
const text=(program:string,args:string[])=>execFileSync(program,args,{encoding:"utf8"}).trim();
const limits=["--network","none","--cap-drop","ALL","--security-opt","no-new-privileges"];

// ホストのディレクトリはマウントしない。許可したファイルだけを標準入力で渡す。
function container(dir:string,files:string[],args:string[]){
  const archive=join(dir,"input.tar");
  execFileSync("tar",["-cf",archive,...files]);
  const fd=openSync(archive,"r");
  try{
    return execFileSync("docker",["run","--rm","-i",...limits,"-w","/tmp",...args],
      {stdio:[fd,"pipe","inherit"],maxBuffer:64*1024*1024});
  }finally{closeSync(fd);}
}

function buildGnu(dir:string){
  mkdirSync(join(dir,".cargo"));
  const config=execFileSync("cargo",["vendor","--locked","--manifest-path",resolve("prototype/Cargo.toml"),"vendor"],
    {cwd:dir,stdio:["ignore","pipe","inherit"]});
  writeFileSync(join(dir,".cargo/config.toml"),config);
  // Rust イメージには Node を追加せず、固定コマンドで展開・ビルド・バイナリの返却だけを行う。
  const binary=container(dir,["-C","prototype","Cargo.toml","Cargo.lock","src","-C",dir,".cargo","vendor"],
    ["--user","1000:1000","-e","HOME=/tmp","-e","CARGO_HOME=/tmp/cargo","-e","EXPECTED="+text("rustc",["-V"]),
      rust,"sh","-eu","-c",'mkdir build; cd build; tar -xf -; test "$(rustc -V)" = "$EXPECTED"; cargo build --frozen --release >&2; cat target/release/unused-check-probe']);
  assert.equal(binary.toString("hex",0,4),"7f454c46");
  mkdirSync("prototype/target/release",{recursive:true});
  writeFileSync(probe,binary);
  chmodSync(probe,0o755);
}

function testImage(dir:string,image:string,abi:"gnu"|"musl",files:string[]){
  // 最低対応版の Node でも実行できるよう、ホスト側で試験コードだけを JS に変換する。
  const fixture=ts.transpileModule(readFileSync("prototype/linux-fixture.ts","utf8"),{
    compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}
  });
  writeFileSync(join(dir,"fixture.mjs"),fixture.outputText);
  return container(dir,[...files,"-C",dir,"fixture.mjs"],
    ["--user","node","-e","HOME=/tmp","-e","ARCH="+process.arch,"-e","ABI="+abi,
      image,"sh","-eu","-c","tar -xf -; exec node fixture.mjs"]);
}

function testGnu(dir:string,out:string){
  for(const [option,pattern] of [["-d","NEEDED"],["-V","Name: GLIBC_"]]){
    const lines=text("readelf",[option,probe]).split("\n").filter(line=>line.includes(pattern));
    assert.ok(lines.length,pattern);
    console.log(lines.join("\n"));
  }
  const output=testImage(dir,debian,"gnu",["-C",out,"linux-"+process.arch+"-gnu.tgz","host-cli.tar.gz"]);
  process.stdout.write(output);
}

function testMusl(dir:string,out:string){
  const cpu=process.arch==="x64"?"x86_64":"aarch64";
  const target=cpu+"-unknown-linux-musl";
  const host=text("rustc",["-vV"]).match(/^host: (\S+)/m)?.[1];
  assert.equal(host,cpu+"-unknown-linux-gnu");
  const lib=join(text("rustc",["--print","sysroot"]),"lib/rustlib");
  if(!existsSync(join(lib,target,"lib")))execFileSync("rustup",["target","add",target],{stdio:"inherit"});
  execFileSync("cargo",["build","--release","--locked","--manifest-path","prototype/Cargo.toml","--target",target],{
    stdio:"inherit",env:{...process.env,PATH:join(lib,host,"bin")+delimiter+process.env.PATH,RUSTFLAGS:"-C linker=rust-lld"}
  });
  const image=execFileSync("docker",["build","--network","none","-q","-"],{encoding:"utf8",input:`FROM alpine/git@sha256:6b1d697616ee661cada7b2eb3e46202087ccb6aa14cdee2b316b3cf0f2930d06 AS git
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
COPY --from=git /usr/bin/git /usr/bin/git
COPY --from=git /usr/lib/libpcre2-8.so.* /usr/lib/
RUN git --version && node -v && npm -v
`}).trim();
  assert.match(image,/^sha256:[0-9a-f]{64}$/);
  copyFileSync(join("prototype/target",target,"release/unused-check-probe"),join(dir,"probe"));
  execFileSync(process.execPath,["prototype/notices.ts",join(dir,"notices"),target],{stdio:"inherit"});
  const packed=testImage(dir,image,"musl",["LICENSE","prototype/stage.ts","prototype/distribution.ts",
    "prototype/install-fixture.ts","prototype/launcher.cts","prototype/package-readme.md","-C",dir,"probe","notices"]);
  assert.equal(packed.toString("hex",0,2),"1f8b");
  mkdirSync(out,{recursive:true});
  writeFileSync(join(out,"linux-"+process.arch+"-musl.tgz"),packed);
}

assert.equal(process.platform,"linux");
assert.ok(["x64","arm64"].includes(process.arch));
const dir=mkdtempSync(join(tmpdir(),"unused-check-linux-"));
try{
  const mode=process.argv[2];
  if(mode==="build-gnu")buildGnu(dir);
  else{
    assert.ok(process.env.ARCHIVE_OUT,"ARCHIVE_OUT が必要です");
    const out=resolve(process.env.ARCHIVE_OUT);
    if(mode==="test-gnu")testGnu(dir,out);
    else if(mode==="test-musl")testMusl(dir,out);
    else throw Error("build-gnu / test-gnu / test-musl を指定してください");
  }
}finally{rmSync(dir,{recursive:true,force:true});}
