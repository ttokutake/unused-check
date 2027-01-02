// 配布対象ごとに Cargo の解決結果と実際のツールチェーンを照合する。
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFileSync,readdirSync,writeFileSync} from "node:fs";
import {dirname,join} from "node:path";

const [out,requested]=process.argv.slice(2);
const run=(cmd:string,...args:string[])=>execFileSync(cmd,args,{encoding:"utf8",maxBuffer:16*1024*1024}).trim();
const compiler=run("rustc","-vV");
const host=compiler.match(/^host: (\S+)/m)?.[1];
assert.ok(host);
const target=requested??host;
const read=(path:string|URL)=>{
  const text=readFileSync(path,"utf8");
  assert.ok(text.length>100,String(path));
  return text;
};
type Crate={id:string;name:string;version:string;manifest_path:string;license:string|null;repository:string|null};
const cargo:{resolve:{root:string;nodes:{id:string}[]};packages:Crate[]}=JSON.parse(run("cargo","metadata","--locked","--format-version","1",
  "--manifest-path","prototype/Cargo.toml","--filter-platform",target));
const ids=new Set(cargo.resolve.nodes.map(n=>n.id));
ids.delete(cargo.resolve.root);
const entries=cargo.packages.filter(p=>ids.has(p.id));
assert.equal(entries.length,target.includes("windows")?132:target.includes("apple")?117:120);
const parts=[target,compiler];
for(const p of entries){
  const dir=dirname(p.manifest_path);
  parts.push([p.name,p.version,p.license,p.repository].join(" "));
  const files=readdirSync(dir).filter(n=>/^(LICENSE|NOTICE|COPYING)/i.test(n)).sort();
  if(p.name==="self_cell"){
    parts.push(read(join(dir,"LICENSE-APACHE")));
  }else if(files.length){
    for(const file of files)parts.push(read(join(dir,file)));
  }else{
    // crates.io のアーカイブに本文がないものは上流と同じリビジョンだけ許可する。
    const revision=JSON.parse(readFileSync(join(dir,".cargo_vcs_info.json"),"utf8")).git.sha1;
    parts.push(revision);
    if(revision==="9117efa38fe088325e8a1036a8ddea7f3546c1ac"){
      parts.push(read(new URL("./legal/nodejs.txt",import.meta.url)));
    }else{
      assert.ok(["244b7e9c5284e92882db919706cb9ab7bbe4c2ba","7869b9f8d74e505ad432a066694feb05866bc9de"].includes(revision),p.name);
      parts.push(read(new URL("./legal/oxc.txt",import.meta.url)));
    }
  }
}
const docs=join(run("rustc","--print","sysroot"),"share/doc/rust");
parts.push("Rust Standard Library",read(join(docs,"COPYRIGHT-library.html")));
for(const file of ["MIT","Apache-2.0","LLVM-exception","Unicode-3.0"]){
  parts.push(read(join(docs,"licenses",file+".txt")));
}
if(target.endsWith("-musl")){
  // Rust の src/ci/docker/scripts/musl.sh に対応する COPYRIGHT。
  assert.match(compiler,/^rustc 1\.101\.0 /);
  parts.push("musl 1.2.5",read(new URL("./legal/musl.txt",import.meta.url)));
}
writeFileSync(out,parts.join("\n\n"),{flag:"wx"});
console.log(target,entries.length);
