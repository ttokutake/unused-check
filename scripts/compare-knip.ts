import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import {nativeBinary} from "./native.ts";
function bin() {
  let p=dirname(fileURLToPath(import.meta.resolve("knip")));
  while(true){
    const f=join(p,"package.json");
    if(existsSync(f)){const pkg=JSON.parse(readFileSync(f,"utf8"));if(pkg.name==="knip"&&pkg.bin?.knip)return resolve(p,pkg.bin.knip);}
    const parent=dirname(p);if(parent===p) throw Error("reference CLI not found"); p=parent;
  }
}
const root=resolve(process.argv[2]??".");
const options=process.argv.slice(3);
if(options.length && (options.length!==2 || options[0]!=="--include" || !/^[a-zA-Z]+(,[a-zA-Z]+)*$/.test(options[1])))
  throw Error("比較に指定できるオプションは --include 分類名[,分類名] だけです。");
function read(command:string,args:string[]){
  const result=spawnSync(command,args,{cwd:root,encoding:"utf8",maxBuffer:16*1024*1024});
  if(result.error)throw result.error;
  if(result.status!==0 && result.status!==1)throw Error(result.stderr || "比較に失敗しました");
  return JSON.parse(result.stdout) as unknown;
}
const native=read(nativeBinary,["--project"]);
const knip=read(process.execPath,[bin(),"--reporter","json",...options]);
console.log(JSON.stringify({knip,native},null,2));
