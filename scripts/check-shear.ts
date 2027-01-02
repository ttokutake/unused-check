// CI で使う配布物は、展開前に固定ハッシュと照合する。
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

const name="cargo-shear-x86_64-unknown-linux-gnu.tar.gz";
const dir=mkdtempSync(join(tmpdir(),"cargo-shear-"));
try{
  const archive=join(dir,name);
  execFileSync("curl",["--fail","--silent","--show-error","--location","--retry","3",
    "https://github.com/Boshen/cargo-shear/releases/download/v1.14.1/"+name,"-o",archive],{stdio:"inherit"});
  assert.equal(createHash("sha256").update(readFileSync(archive)).digest("hex"),
    "282df08ba38e7fb2156d4e40bfd70bb9269c9c0563431d7865594ffcd422bb91","cargo-shear の SHA-256 不一致");
  execFileSync("tar",["-xzf",archive,"-C",dir,"cargo-shear"],{stdio:"inherit"});
  execFileSync(join(dir,"cargo-shear"),["--locked","--deny-warnings"],{cwd:"prototype",stdio:"inherit"});
}finally{rmSync(dir,{recursive:true,force:true});}
