// 原則は現行 main の成果物。途中まで公開した版だけ元の CI・ZIP に固定する。
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash,type BinaryToTextEncoding} from "node:crypto";
import {mkdtempSync,readFileSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {inspect} from "../prototype/archive.ts";
import {targets,version} from "../prototype/distribution.ts";

// 型は読み取るフィールドのみ。公開判定では取得した値を毎回照合する。
type Check={name:string;app:{slug:string};conclusion:string|null};
type Run={id:number;head_sha:string;head_branch:string;head_repository:{full_name:string};
  path:string;event:string;conclusion:string|null};
type Comparison={status:string;merge_base_commit:{sha:string};files:{status:string;filename:string}[]};
type Environment={protection_rules:{type:string;reviewers:unknown[]}[];
  deployment_branch_policy?:{custom_branch_policies:boolean}};
type Policies={total_count:number;branch_policies:{type:string;name:string}[]};
type Artifact={name:string;expired:boolean;digest:string;id:number};
type Package={name:string;integrity:string};
type Metadata={name:string;"dist-tags":{latest:string};time?:Record<string,string>;
  versions:Record<string,{name:string;version:string;dist:{tarball:string;integrity:string}}>};
type State=boolean|"pending";

const repo="ttokutake/unused-check";
const registry="https://registry.npmjs.org/";
const ids=[...targets,"cli"];
const hash=(bytes:Uint8Array,algorithm="sha256",encoding:BinaryToTextEncoding="hex")=>createHash(algorithm).update(bytes).digest(encoding);
const sri=(bytes:Uint8Array)=>"sha512-"+hash(bytes,"sha512","base64");

const recovery=version==="0.1.1"?{
  sha:"c1a3b7024b6629992ff07d23c467182d4be94673",run:"53275290092",artifact:18457401880,
  digest:"362ad52089946b9f848c0cd2fa2dfb141fa8cb4100c39bbe53ebebd0da00495f"
}:null;

function checkResults(checks:Check[]){
  for(const language of ["actions","javascript-typescript","rust"]){
    const name="Analyze ("+language+")";
    assert.ok(checks.some(c=>c.name===name&&c.app.slug==="github-actions"&&c.conclusion==="success"),name);
  }
}

export function checkRun(env:NodeJS.ProcessEnv,run:Run,main:string,checks:Check[]){
  assert.equal(env.GITHUB_EVENT_NAME,"workflow_dispatch");
  assert.equal(env.GITHUB_REPOSITORY,repo);
  assert.equal(env.GITHUB_REF,"refs/heads/main");
  assert.equal(env.GITHUB_REF_PROTECTED,"true");
  assert.equal(env.RELEASE_VERSION,version);
  assert.equal(env.GITHUB_SHA,main);
  assert.equal(run.head_sha,recovery?.sha??main);
  assert.equal(run.head_branch,"main");
  assert.equal(run.head_repository.full_name,repo);
  assert.equal(run.path,".github/workflows/ci.yml");
  assert.equal(run.event,"push");
  assert.equal(run.conclusion,"success");
  checkResults(checks);
  if(recovery){
    assert.equal(env.CI_RUN,recovery.run);
    assert.equal(String(run.id),recovery.run);
    assert.equal(env.ZIP_SHA256,recovery.digest);
  }
}

// 元の配布内容やビルド手順が変わった main からは再開しない。
export function checkRecovery(compare:Comparison,checks:Check[]){
  assert.ok(recovery);
  assert.equal(compare.status,"ahead");
  assert.equal(compare.merge_base_commit.sha,recovery.sha);
  // 当時の差分だけを許可する。現在の TS ファイルを許可対象に加えない。
  const allowed=["scripts/publish.mjs","test/publish.test.mjs","PUBLISH.md",".github/workflows/publish.yml"];
  assert.ok(compare.files.length>0&&compare.files.every(f=>f.status==="modified"&&allowed.includes(f.filename)));
  checkResults(checks);
  assert.ok(checks.some(c=>c.name==="verify"&&c.app.slug==="github-actions"&&c.conclusion==="success"));
}

export function submittedCount(env:NodeJS.ProcessEnv){
  assert.ok(env.SUBMITTED);
  assert.match(env.SUBMITTED,/^[0-9]+$/);
  const count=Number(env.SUBMITTED);
  assert.ok(count<=ids.length&&(!recovery||count>=1),"前回の送信件数を確認してください");
  return count;
}

export function checkEnvironment(environment:Environment,policies:Policies){
  assert.ok(environment.protection_rules.some(rule=>rule.type==="required_reviewers"&&rule.reviewers.length));
  assert.equal(environment.deployment_branch_policy?.custom_branch_policies,true);
  assert.equal(policies.total_count,1);
  assert.equal(policies.branch_policies[0].type,"branch");
  assert.equal(policies.branch_policies[0].name,"main");
}

function github(path:string,binary:true):Buffer;
function github<T>(path:string):T;
function github(path:string,binary=false):unknown{
  const data=execFileSync("gh",["api","repos/"+repo+"/"+path],{maxBuffer:64*1024*1024});
  return binary?data:JSON.parse(data.toString());
}

export function candidate(env:NodeJS.ProcessEnv,artifacts:Artifact[]){
  const matches=artifacts.filter(a=>a.name==="npm-candidate-"+(recovery?.sha??env.GITHUB_SHA));
  assert.equal(matches.length,1);
  const [artifact]=matches;
  assert.equal(artifact.expired,false);
  assert.equal(artifact.digest,"sha256:"+env.ZIP_SHA256);
  if(recovery)assert.equal(artifact.id,recovery.artifact);
  return artifact.id;
}

function download(env:NodeJS.ProcessEnv){
  assert.ok(env.CI_RUN && env.ZIP_SHA256 && env.GITHUB_SHA);
  assert.match(env.CI_RUN,/^[1-9]\d{0,18}$/);
  assert.match(env.ZIP_SHA256,/^[a-f0-9]{64}$/);
  const run="actions/runs/"+env.CI_RUN;
  const checks=(sha:string)=>github<{check_runs:Check[]}>("commits/"+sha+"/check-runs?per_page=100").check_runs;
  const source=recovery?.sha??env.GITHUB_SHA;
  checkRun(env,github(run),github<{sha:string}>("commits/main").sha,checks(source));
  if(source!==env.GITHUB_SHA){
    checkRecovery(github("compare/"+source+"..."+env.GITHUB_SHA),checks(env.GITHUB_SHA));
  }
  if(env.PUBLISH_REQUESTED==="true"){
    checkEnvironment(github("environments/npm"),github("environments/npm/deployment-branch-policies"));
  }
  const id=candidate(env,github<{artifacts:Artifact[]}>(run+"/artifacts").artifacts);
  const bytes=github("actions/artifacts/"+id+"/zip",true);
  assert.equal(hash(bytes),env.ZIP_SHA256);
  const dir=mkdtempSync(join(tmpdir(),"npm-release-"));
  const zip=join(dir,"candidate.zip");
  writeFileSync(zip,bytes);
  // 固定名のファイルだけを通常ファイルとして取り出す。ZIP のパスやリンクは復元しない。
  for(const name of ["SHA256SUMS",...ids.map(id=>id+".tgz")]){
    const data=execFileSync("unzip",["-p",zip,name],{maxBuffer:16*1024*1024});
    writeFileSync(join(dir,name),data,{flag:"wx"});
  }
  return dir;
}

export function inspectAll(dir:string){
  const sums=readFileSync(join(dir,"SHA256SUMS"),"utf8").trimEnd().split("\n");
  assert.equal(sums.length,ids.length);
  return ids.map(id=>{
    const bytes=readFileSync(join(dir,id+".tgz"));
    assert.ok(sums.includes(hash(bytes)+"  "+id+".tgz"),id+" SHA256SUMS 不一致");
    return {...inspect(dir,id),integrity:sri(bytes)};
  });
}

async function get(url:string){
  return fetch(url,{redirect:"error",signal:AbortSignal.timeout(30000),cache:"no-store"});
}

function requireOk(response:Response,url:string){
  if(!response.ok)throw Error(url+" HTTP "+response.status);
}

export async function published(item:Package,request=get):Promise<State>{
  const metadata=registry+encodeURIComponent(item.name);
  const response=await request(metadata);
  requireOk(response,metadata);
  const info=await response.json() as Metadata;
  assert.equal(info.name,item.name);
  const latest=info["dist-tags"].latest;
  for(const v of [latest,version])assert.match(v,/^\d+\.\d+\.\d+$/);
  assert.ok(latest.localeCompare(version,"en",{numeric:true})<=0,"既に新しい版があります");
  if(!Object.hasOwn(info.versions,version)){
    assert.ok(info.versions[latest]);
    assert.ok(!info.time?.[version],"公開日時がある版を未送信として扱えません");
    assert.notEqual(latest,version);
    return false;
  }
  const pkg=info.versions[version];
  assert.equal(pkg.name,item.name);
  assert.equal(pkg.version,version);
  assert.equal(pkg.dist.integrity,item.integrity,item.name+" 同じ版の内容が違います");
  const url=registry+item.name+"/-/"+item.name.split("/")[1]+"-"+version+".tgz";
  assert.equal(pkg.dist.tarball,url);
  const tarball=await request(url);
  // メタデータの反映が tgz に先行することがある。未送信とは区別する。
  if(tarball.status===404){
    await tarball.body?.cancel();
    return "pending";
  }
  requireOk(tarball,url);
  assert.equal(sri(new Uint8Array(await tarball.arrayBuffer())),item.integrity,item.name+" 取得内容が違います");
  return true;
}

// 8件すべての衝突を先に調べる。再開時は同一内容だけをスキップする。
export async function release<T extends {name:string}>(
  items:T[], lookup:(item:T)=>State|Promise<State>, send:((item:T)=>void|Promise<void>)|null,
  wait:(ms:number)=>void|Promise<void>=sleep, submitted=0
){
  const done=await Promise.all(items.map(item=>lookup(item)));
  for(const [i,state] of done.entries()){
    assert.ok(state===true||(state===false&&i>=submitted),items[i].name+" の送信結果が未確認です。再送しません");
  }
  assert.ok(!done.at(-1)||done.every(Boolean),"CLI 公開済みでネイティブ版が不足しています");
  for(const [i,item] of items.entries()){
    if(import.meta.main)console.log(item.name,version,done[i]?"一致":"公開予定");
    if(!send||done[i])continue;
    // 先行パッケージの反映待ちに状態が変わっていれば再送しない。
    const state=await lookup(item);
    if(state===true)continue;
    assert.equal(state,false,item.name+" の配布ファイルが未確認です");
    if(import.meta.main)console.log("送信開始",i+1,item.name);
    await send(item);
    // 再試行は GET のみ。5秒から30秒まで間隔を延ばし、最大10分待つ。
    const deadline=Date.now()+600000;
    let budget=600000;
    for(let delay=5000;await lookup(item)!==true;delay=Math.min(delay*2,30000)){
      const ms=Math.min(delay,budget,deadline-Date.now());
      if(ms<=0)throw Error(item.name+" の反映を確認できません。公開を停止しました");
      await wait(ms);
      budget-=ms;
    }
  }
}

function publish(item:Package & {file:string}){
  assert.equal(sri(readFileSync(item.file)),item.integrity);
  execFileSync("npm",["publish",item.file,"--fetch-retries=0","--access=public","--ignore-scripts","--provenance",
    "--registry="+registry],{stdio:"inherit",cwd:tmpdir()});
}

if(import.meta.main){
  const [mode,dir]=process.argv.slice(2);
  assert.ok(mode==="--plan"||mode==="--publish");
  const live=mode==="--publish";
  if(live){
    assert.equal(process.env.PUBLISH_REQUESTED,"true");
    assert.equal(process.env.GITHUB_RUN_ATTEMPT,"1","再実行せず送信件数を確認して新規に計画してください");
    assert.equal(process.env.GITHUB_JOB,"publish");
    assert.ok(process.env.ACTIONS_ID_TOKEN_REQUEST_URL&&process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
    assert.ok(!process.env.NODE_AUTH_TOKEN&&!process.env.NPM_TOKEN);
  }
  if(process.env.GITHUB_ACTIONS){
    const [major,minor,patch]=execFileSync("npm",["--version"],{encoding:"utf8"}).split(".").map(Number);
    assert.ok(major>11||major===11&&(minor>5||minor===5&&patch>=1),"npm の OIDC 対応版が必要です");
  }
  const local=mode==="--plan"&&dir&&!process.env.GITHUB_ACTIONS;
  const submitted=local?0:submittedCount(process.env);
  const items=inspectAll(local?dir:download(process.env));
  if(live)assert.equal(github<{sha:string}>("commits/main").sha,process.env.GITHUB_SHA);
  delete process.env.GH_TOKEN;
  await release(items,published,live?publish:null,sleep,submitted);
}
