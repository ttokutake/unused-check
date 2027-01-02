// 公開元は同じ main コミットで成功した CI の成果物だけに限定する。
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdtempSync,readFileSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {inspect} from "../prototype/archive.mjs";
import {targets,version} from "../prototype/distribution.mjs";

const repo="ttokutake/unused-check";
const registry="https://registry.npmjs.org/";
const ids=[...targets,"cli"];
const hash=(bytes,algorithm="sha256",encoding="hex")=>createHash(algorithm).update(bytes).digest(encoding);
const sri=bytes=>"sha512-"+hash(bytes,"sha512","base64");

export function checkRun(env,run,main,checks){
  assert.equal(env.GITHUB_EVENT_NAME,"workflow_dispatch");
  assert.equal(env.GITHUB_REPOSITORY,repo);
  assert.equal(env.GITHUB_REF,"refs/heads/main");
  assert.equal(env.GITHUB_REF_PROTECTED,"true");
  assert.equal(env.RELEASE_VERSION,version);
  assert.equal(env.GITHUB_SHA,main);
  assert.equal(run.head_sha,main);
  assert.equal(run.head_branch,"main");
  assert.equal(run.head_repository.full_name,repo);
  assert.equal(run.path,".github/workflows/ci.yml");
  assert.equal(run.event,"push");
  assert.equal(run.conclusion,"success");
  for(const name of ["Analyze (actions)","Analyze (javascript-typescript)","Analyze (rust)"]){
    assert.ok(checks.some(c=>c.name===name&&c.app.slug==="github-actions"&&c.conclusion==="success"),name);
  }
}

export function checkEnvironment(environment,policies){
  assert.ok(environment.protection_rules.some(rule=>rule.type==="required_reviewers"&&rule.reviewers.length));
  assert.equal(environment.deployment_branch_policy?.custom_branch_policies,true);
  assert.equal(policies.total_count,1);
  assert.equal(policies.branch_policies[0].type,"branch");
  assert.equal(policies.branch_policies[0].name,"main");
}

function github(path,binary=false){
  const data=execFileSync("gh",["api","repos/"+repo+"/"+path],{maxBuffer:64*1024*1024});
  return binary?data:JSON.parse(data);
}

export function candidate(env,artifacts){
  const matches=artifacts.filter(a=>a.name==="npm-candidate-"+env.GITHUB_SHA);
  assert.equal(matches.length,1);
  const [artifact]=matches;
  assert.equal(artifact.expired,false);
  assert.equal(artifact.digest,"sha256:"+env.ZIP_SHA256);
  return artifact.id;
}

function download(env){
  assert.match(env.CI_RUN,/^[1-9]\d{0,18}$/);
  assert.match(env.ZIP_SHA256,/^[a-f0-9]{64}$/);
  const run="actions/runs/"+env.CI_RUN;
  checkRun(env,github(run),github("commits/main").sha,
    github("commits/"+env.GITHUB_SHA+"/check-runs?per_page=100").check_runs);
  if(env.PUBLISH_REQUESTED==="true"){
    checkEnvironment(github("environments/npm"),github("environments/npm/deployment-branch-policies"));
  }
  const id=candidate(env,github(run+"/artifacts").artifacts);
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

export function inspectAll(dir){
  const sums=readFileSync(join(dir,"SHA256SUMS"),"utf8").trimEnd().split("\n");
  assert.equal(sums.length,ids.length);
  return ids.map(id=>{
    const bytes=readFileSync(join(dir,id+".tgz"));
    assert.ok(sums.includes(hash(bytes)+"  "+id+".tgz"),id+" SHA256SUMS 不一致");
    return {...inspect(dir,id),integrity:sri(bytes)};
  });
}

async function get(url){
  const response=await fetch(url,{redirect:"error",signal:AbortSignal.timeout(30000),cache:"no-store"});
  if(!response.ok)throw Error(url+" HTTP "+response.status);
  return response;
}

export async function published(item,request=get){
  const info=await (await request(registry+encodeURIComponent(item.name))).json();
  assert.equal(info.name,item.name);
  const latest=info["dist-tags"].latest;
  for(const v of [latest,version])assert.match(v,/^\d+\.\d+\.\d+$/);
  assert.ok(latest.localeCompare(version,"en",{numeric:true})<=0,"既に新しい版があります");
  const pkg=info.versions[version];
  if(!pkg){
    assert.notEqual(latest,version);
    return false;
  }
  assert.equal(pkg.name,item.name);
  assert.equal(pkg.version,version);
  assert.equal(pkg.dist.integrity,item.integrity,item.name+" 同じ版の内容が違います");
  const url=registry+item.name+"/-/"+item.name.split("/")[1]+"-"+version+".tgz";
  assert.equal(pkg.dist.tarball,url);
  const tarball=await request(url);
  assert.equal(sri(new Uint8Array(await tarball.arrayBuffer())),item.integrity,item.name+" 取得内容が違います");
  return true;
}

// 8件すべての衝突を先に調べる。再開時は同一内容だけをスキップする。
export async function release(items,lookup,send,wait=sleep){
  const done=await Promise.all(items.map(item=>lookup(item)));
  assert.ok(!done.at(-1)||done.every(Boolean),"CLI 公開済みでネイティブ版が不足しています");
  for(const [i,item] of items.entries()){
    if(import.meta.main)console.log(item.name,version,done[i]?"一致":send?"公開":"公開予定");
    if(!send||done[i])continue;
    await send(item);
    for(let attempt=0;!await lookup(item);attempt++){
      if(attempt>=6)throw Error(item.name+" の反映を確認できません。公開を停止しました");
      await wait(5000);
    }
  }
}

function publish(item){
  assert.equal(sri(readFileSync(item.file)),item.integrity);
  execFileSync("npm",["publish",item.file,"--access=public","--ignore-scripts","--provenance",
    "--registry="+registry],{stdio:"inherit",cwd:tmpdir()});
}

if(import.meta.main){
  const [mode,dir]=process.argv.slice(2);
  assert.ok(mode==="--plan"||mode==="--publish");
  const live=mode==="--publish";
  if(live){
    assert.equal(process.env.PUBLISH_REQUESTED,"true");
    assert.equal(process.env.GITHUB_JOB,"publish");
    assert.ok(process.env.ACTIONS_ID_TOKEN_REQUEST_URL&&process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
    assert.ok(!process.env.NODE_AUTH_TOKEN&&!process.env.NPM_TOKEN);
  }
  if(process.env.GITHUB_ACTIONS){
    const [major,minor,patch]=execFileSync("npm",["--version"],{encoding:"utf8"}).split(".").map(Number);
    assert.ok(major>11||major===11&&(minor>5||minor===5&&patch>=1),"npm の OIDC 対応版が必要です");
  }
  const local=mode==="--plan"&&dir&&!process.env.GITHUB_ACTIONS;
  const items=inspectAll(local?dir:download(process.env));
  if(live)assert.equal(github("commits/main").sha,process.env.GITHUB_SHA);
  delete process.env.GH_TOKEN;
  await release(items,published,live?publish:null);
}
