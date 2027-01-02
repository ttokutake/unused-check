import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {parse} from "yaml";
import {candidate,checkEnvironment,checkRun,inspectAll,published,release} from "../scripts/publish.mjs";
import {cli,targets,version} from "../prototype/distribution.mjs";

const items=[...targets.map(t=>cli+"-"+t),cli].map(name=>({name}));

test("手動実行だけを許可し、公開ジョブにだけ環境と OIDC 権限を付与する",()=>{
  const wf=parse(readFileSync(".github/workflows/publish.yml","utf8"));
  assert.deepEqual(Object.keys(wf.on),["workflow_dispatch"]);
  assert.equal(wf.on.workflow_dispatch.inputs.publish.default,false);
  assert.ok(!wf.permissions["id-token"]);
  assert.ok(!wf.jobs.plan.permissions);
  assert.equal(wf.jobs.publish.permissions["id-token"],"write");
  assert.equal(wf.jobs.publish.environment,"npm");
  assert.equal(wf.jobs.publish.needs,"plan");
  assert.match(wf.jobs.publish.if,/inputs\.publish &&/);
  for(const job of Object.values(wf.jobs)){
    assert.match(job.if,/refs\/heads\/main/);
    for(const step of job.steps)if(step.uses)assert.match(step.uses,/@[a-f0-9]{40}$/);
  }
  const local=spawnSync(process.execPath,["scripts/publish.mjs","--publish"],{env:{},encoding:"utf8"});
  assert.equal(local.status,1);
  assert.match(local.stderr,/AssertionError/);
});

test("異なる SHA・版・起動元・失敗した CI と未完了 CodeQL を拒否する",()=>{
  const env={GITHUB_EVENT_NAME:"workflow_dispatch",GITHUB_REPOSITORY:"ttokutake/unused-check",
    GITHUB_REF:"refs/heads/main",GITHUB_REF_PROTECTED:"true",GITHUB_SHA:"head",RELEASE_VERSION:version};
  const run={head_repository:{full_name:env.GITHUB_REPOSITORY},head_sha:"head",head_branch:"main",
    path:".github/workflows/ci.yml",event:"push",conclusion:"success"};
  const checks=["actions","javascript-typescript","rust"].map(l=>({
    name:"Analyze ("+l+")",app:{slug:"github-actions"},conclusion:"success"
  }));
  checkRun(env,run,"head",checks);
  for(const change of [{GITHUB_REF:"refs/tags/main"},{GITHUB_EVENT_NAME:"pull_request"},
    {GITHUB_REF_PROTECTED:"false"},{RELEASE_VERSION:"x"}]){
    assert.throws(()=>checkRun({...env,...change},run,"head",checks));
  }
  for(const change of [{head_sha:"old"},{head_repository:{full_name:"fork"}},{event:"pull_request"},
    {path:"other.yml"},{head_branch:"test"},{conclusion:"failure"}]){
    assert.throws(()=>checkRun(env,{...run,...change},"head",checks));
  }
  assert.throws(()=>checkRun(env,run,"updated",checks));
  assert.throws(()=>checkRun(env,run,"head",checks.slice(1)));
});

test("承認者なし・main 以外も許可する環境は拒否する",()=>{
  const env={protection_rules:[{type:"required_reviewers",reviewers:[{}]}],
    deployment_branch_policy:{custom_branch_policies:true}};
  const policies={total_count:1,branch_policies:[{name:"main",type:"branch"}]};
  checkEnvironment(env,policies);
  assert.throws(()=>checkEnvironment({...env,protection_rules:[]},policies));
  assert.throws(()=>checkEnvironment(env,{...policies,total_count:2}));
  assert.throws(()=>checkEnvironment(env,{...policies,branch_policies:[{type:"tag",name:"main"}]}));
});

test("壊れたアーカイブは内容を読む前に停止する",t=>{
  const dir=mkdtempSync(join(tmpdir(),"publish-test-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(join(dir,"SHA256SUMS"),items.map(i=>i.name).join("\n"));
  writeFileSync(join(dir,targets[0]+".tgz"),"invalid");
  assert.throws(()=>inspectAll(dir),/SHA256SUMS/);
});

test("同版の SRI と実体の一致が必要。通信失敗は未公開扱いにしない",async()=>{
  const integrity="sha512-"+createHash("sha512").update("ok").digest("base64");
  const item={name:cli,integrity};
  const tarball="https://registry.npmjs.org/"+cli+"/-/unused-check-"+version+".tgz";
  const request=(sri,body)=>async url=>url===tarball?new Response(body):
    Response.json({name:cli,"dist-tags":{latest:version},
      versions:{[version]:{name:cli,version,dist:{integrity:sri,tarball}}}});
  const urls=[];
  assert.equal(await published(item,url=>{
    urls.push(url);
    return request(integrity,"ok")(url);
  }),true);
  assert.deepEqual(urls,["https://registry.npmjs.org/%40ttokutake%2Funused-check",tarball]);
  await assert.rejects(published(item,request("other","ok")),/同じ版/);
  await assert.rejects(published(item,request(integrity,"wrong")),/取得内容/);
  await assert.rejects(published(item,async()=>{throw Error("HTTP 403")}),/403/);
});

test("事前照合で衝突・CLI 先行を拒否し、dry-run では書き込まない",async()=>{
  const never=()=>assert.fail("公開禁止");
  await assert.rejects(release(items,i=>{if(i.name===cli)throw Error("衝突");return false},never),/衝突/);
  await assert.rejects(release(items,i=>i.name===cli,never),/CLI 公開済み/);
  await release(items,()=>false,null);
  await release(items,()=>true,never);
});

test("途中失敗から再開し、レジストリ反映後に CLI を最後に公開する",async()=>{
  const ready=new Set(),order=[];
  const send=item=>{order.push(item);ready.add(item)};
  const lookup=item=>ready.has(item);
  await assert.rejects(release(items,lookup,item=>{
    if(order.length===3)throw Error("停止");
    send(item);
  }),/停止/);
  assert.equal(order.length,3);
  let delayed=true;
  await release(items,item=>item===items[6]&&delayed?false:lookup(item),item=>{
    if(item.name===cli)assert.ok(!delayed);
    send(item);
  },()=>{delayed=false});
  assert.deepEqual(order,items);
  const attempted=[];
  await assert.rejects(release(items,()=>false,i=>attempted.push(i),()=>{}),/反映/);
  assert.deepEqual(attempted,[items[0]]);
});

test("対象 SHA が違う・期限切れ・重複・ダイジェスト違いの成果物は拒否する",()=>{
  const env={GITHUB_SHA:"head",ZIP_SHA256:"abc"};
  const zip={id:1,name:"npm-candidate-head",expired:false,digest:"sha256:abc"};
  assert.equal(candidate(env,[zip]),1);
  for(const list of [[zip,zip],[{...zip,expired:true}],[{...zip,name:"npm-candidate-old"}],
    [{...zip,digest:"sha256:other"}]]){
    assert.throws(()=>candidate(env,list));
  }
});
