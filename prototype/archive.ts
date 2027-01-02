import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {cli,targets,version,repository} from "./distribution.ts";

// CI と公開直前で同じ規則を使う。アーカイブ内のコードは起動しない。
export function inspect(dir:string,id:string){
  const file=join(dir,id+".tgz");
  const list=execFileSync("tar",["-tzf",file],{encoding:"utf8"}).trim().split("\n");
  const extra=id==="cli"?["README.md","launcher.cjs"]:["THIRD_PARTY_NOTICES",id.startsWith("win32")?"probe.exe":"probe"];
  assert.deepEqual(list.sort(),["LICENSE","package.json",...extra].map(n=>"package/"+n).sort());
  const get=(name:string)=>execFileSync("tar",["-xOf",file,"package/"+name],{maxBuffer:16*1024*1024});
  const pkg=JSON.parse(get("package.json").toString());
  assert.equal(pkg.name,id==="cli"?cli:cli+"-"+id);
  assert.equal(pkg.version,version);
  assert.equal(pkg.repository.url,repository);
  assert.deepEqual(pkg.publishConfig,{access:"public"});
  assert.equal(pkg.license,"MIT");
  assert.ok(!pkg.private&&!pkg.scripts);
  assert.deepEqual(get("LICENSE").toString().replaceAll("\r\n","\n"),readFileSync("LICENSE","utf8"));
  if(id==="cli"){
    assert.deepEqual(pkg.bin,{"unused-check":"launcher.cjs"});
    assert.deepEqual(pkg.optionalDependencies,Object.fromEntries(targets.map(t=>[cli+"-"+t,version])));
  }else{
    const [os,cpu,abi]=id.split("-");
    assert.deepEqual(pkg.os,[os]);
    assert.deepEqual(pkg.cpu,[cpu]);
    assert.deepEqual(pkg.libc,abi?[abi==="gnu"?"glibc":"musl"]:undefined);
    const text=get("THIRD_PARTY_NOTICES").toString();
    assert.ok(text.includes("Rust Standard Library")&&text.includes("oxc_parser "));
    assert.equal(text.includes("musl 1.2.5\n"),id.endsWith("-musl"));
  }
  return {name:pkg.name,file};
}
