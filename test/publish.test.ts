import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {parse} from "yaml";
import {candidate,checkEnvironment,checkRun,checkRecovery,inspectAll,published,release,submittedCount} from "../scripts/publish.ts";
import {cli,targets,version} from "../prototype/distribution.ts";

type Item={name:string};
const items:Item[]=[...targets.map(t=>cli+"-"+t),cli].map(name=>({name}));

const source="c1a3b7024b6629992ff07d23c467182d4be94673";
const digest="362ad52089946b9f848c0cd2fa2dfb141fa8cb4100c39bbe53ebebd0da00495f";
const checks=["actions","javascript-typescript","rust"].map(l=>({
  name:"Analyze ("+l+")",app:{slug:"github-actions"},conclusion:"success"
}));

test("手動実行だけを許可し、公開ジョブにだけ環境と OIDC 権限を付与する",()=>{
  type Job={if:string;steps:{uses?:string;run?:string}[];permissions?:Record<string,string>;environment?:string;needs?:string};
  const wf:{
    on:{workflow_dispatch:{inputs:{publish:{default:boolean};submitted:{required:boolean}}}};
    env:{SUBMITTED:string};permissions:Record<string,string>;jobs:{plan:Job;publish:Job};
  }=parse(readFileSync(".github/workflows/publish.yml","utf8"));
  assert.deepEqual(Object.keys(wf.on),["workflow_dispatch"]);
  assert.equal(wf.on.workflow_dispatch.inputs.publish.default,false);
  assert.equal(wf.on.workflow_dispatch.inputs.submitted.required,true);
  assert.equal(wf.env.SUBMITTED,"${{ inputs.submitted }}");
  assert.ok(!wf.permissions["id-token"]);
  assert.ok(!wf.jobs.plan.permissions);
  assert.deepEqual(wf.jobs.publish.permissions,{contents:"read",actions:"read",checks:"read","id-token":"write"});
  assert.equal(wf.jobs.publish.environment,"npm");
  assert.equal(wf.jobs.publish.needs,"plan");
  assert.match(wf.jobs.publish.if,/inputs\.publish &&/);
  for(const job of Object.values<Job>(wf.jobs)){
    assert.match(job.if,/refs\/heads\/main/);
    for(const step of job.steps)if(step.uses)assert.match(step.uses,/@[a-f0-9]{40}$/);
  }
  assert.equal(wf.jobs.plan.steps.at(-1)?.run,"node scripts/publish.ts --plan");
  assert.equal(wf.jobs.publish.steps.at(-1)?.run,"node scripts/publish.ts --publish");
  const local=spawnSync(process.execPath,["scripts/publish.ts","--publish"],{env:{},encoding:"utf8"});
  assert.equal(local.status,1);
  assert.match(local.stderr,/AssertionError/);
});

test("異なる SHA・版・起動元・失敗した CI と未完了 CodeQL を拒否する",()=>{
  const env={GITHUB_EVENT_NAME:"workflow_dispatch",GITHUB_REPOSITORY:"ttokutake/unused-check",
    GITHUB_REF:"refs/heads/main",GITHUB_REF_PROTECTED:"true",GITHUB_SHA:source,RELEASE_VERSION:version,
    CI_RUN:"53275290092",ZIP_SHA256:digest};
  const run={id:53275290092,head_repository:{full_name:env.GITHUB_REPOSITORY},head_sha:source,head_branch:"main",
    path:".github/workflows/ci.yml",event:"push",conclusion:"success"};
  checkRun(env,run,source,checks);
  const advanced={...env,GITHUB_SHA:"updated"};
  if(version==="0.1.1"){
    checkRun(advanced,run,"updated",checks);
    for(const change of [{CI_RUN:"53275290093"},{ZIP_SHA256:"a".repeat(64)}]){
      assert.throws(()=>checkRun({...advanced,...change},run,"updated",checks));
    }
    assert.throws(()=>checkRun(advanced,{...run,id:123},"updated",checks));
    assert.throws(()=>checkRun(advanced,{...run,head_sha:"updated"},"updated",checks));
  }else{
    assert.throws(()=>checkRun(advanced,run,"updated",checks));
  }
  for(const change of [{GITHUB_REF:"refs/tags/main"},{GITHUB_EVENT_NAME:"pull_request"},
    {GITHUB_REF_PROTECTED:"false"},{RELEASE_VERSION:"x"}]){
    assert.throws(()=>checkRun({...env,...change},run,source,checks));
  }
  for(const change of [{head_sha:"old"},{head_repository:{full_name:"fork"}},{event:"pull_request"},
    {path:"other.yml"},{head_branch:"test"},{conclusion:"failure"}]){
    assert.throws(()=>checkRun(env,{...run,...change},source,checks));
  }
  assert.throws(()=>checkRun(env,run,"updated",checks));
  assert.throws(()=>checkRun(env,run,source,checks.slice(1)));
});

test("復旧用 main は元のコミットを含み、配布手順だけ変更して検査に合格したものに限る",{skip:version!=="0.1.1"},()=>{
  const diff={status:"ahead",merge_base_commit:{sha:source},files:[{status:"modified",filename:"scripts/publish.mjs"}]};
  const results=[...checks,{name:"verify",app:{slug:"github-actions"},conclusion:"success"}];
  checkRecovery(diff,results);
  for(const change of [{status:"diverged"},{merge_base_commit:{sha:"other"}},
    {files:[...diff.files,{status:"modified",filename:"prototype/distribution.ts"}]},
    {files:[{status:"modified",filename:"scripts/publish.ts"}]},
    {files:[{status:"renamed",filename:"PUBLISH.md"}]}]){
    assert.throws(()=>checkRecovery({...diff,...change},results));
  }
  assert.throws(()=>checkRecovery(diff,checks));
  assert.throws(()=>checkRecovery(diff,results.slice(1)));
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
  const request=(sri:string,body:string)=>async (url:string)=>url===tarball?new Response(body):
    Response.json({name:cli,"dist-tags":{latest:version},
      versions:{[version]:{name:cli,version,dist:{integrity:sri,tarball}}}});
  const urls:string[]=[];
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
  const ready=new Set<Item>(),order:Item[]=[];
  const send=(item:Item)=>{order.push(item);ready.add(item)};
  const lookup=(item:Item)=>ready.has(item);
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
  const attempted:Item[]=[];
  await assert.rejects(release(items,()=>false,i=>{attempted.push(i)},()=>{}),/反映/);
  assert.deepEqual(attempted,[items[0]]);
});

test("対象 SHA が違う・期限切れ・重複・ダイジェスト違いの成果物は拒否する",()=>{
  const env={GITHUB_SHA:source,ZIP_SHA256:digest};
  const zip={id:18457401880,name:"npm-candidate-"+source,expired:false,digest:"sha256:"+digest};
  assert.equal(candidate(env,[zip]),zip.id);
  if(version==="0.1.1"){
    assert.throws(()=>candidate(env,[{...zip,id:1}]));
    assert.equal(candidate({...env,GITHUB_SHA:"updated"},[zip]),zip.id);
  }
  for(const list of [[zip,zip],[{...zip,expired:true}],[{...zip,name:"npm-candidate-old"}],
    [{...zip,digest:"sha256:other"}]]){
    assert.throws(()=>candidate(env,list));
  }
});

test("元の1件を保持し、メタデータと tgz が順に遅れても送信は残り7件に各1回だけ",async()=>{
  const sent:Item[]=[],delays:number[]=[];
  const ready=new Set([items[0]]);
  let elapsed=0;
  const lookup=(item:Item)=>{
    if(item===items[1]&&sent.includes(item))return elapsed<100000?false:elapsed<370000?"pending":true;
    return ready.has(item);
  };
  await release(items,lookup,item=>{
    if(item!==items[1])assert.ok(elapsed>=370000);
    sent.push(item);
    ready.add(item);
  },ms=>{delays.push(ms);elapsed+=ms},submittedCount({SUBMITTED:"1"}));
  assert.deepEqual(sent,items.slice(1));
  assert.deepEqual(delays.slice(0,4),[5000,10000,20000,30000]);
  assert.ok(delays.every(ms=>ms<=30000));
});

test("送信済み・結果不明・権限エラー・内容不一致では再送も後続送信もしない",async()=>{
  const never=()=>assert.fail("送信禁止");
  for(const count of [undefined,"","-1","9","1.5",...(version==="0.1.1"?["0"]:[])]){
    assert.throws(()=>submittedCount({SUBMITTED:count}));
  }
  await assert.rejects(release(items,()=>false,never,never,1),/再送しません/);
  await assert.rejects(release(items,()=>"pending",never),/再送しません/);
  for(const reason of ["HTTP 403","内容不一致"]){
    const sent:Item[]=[];
    await assert.rejects(release(items,()=>{
      if(sent.length)throw Error(reason);
      return false;
    },i=>{sent.push(i)},never),new RegExp(reason));
    assert.deepEqual(sent,[items[0]]);
  }
  const sent:Item[]=[];
  await assert.rejects(release(items,()=>false,i=>{sent.push(i);throw Error("応答不明")},never),/応答不明/);
  assert.deepEqual(sent,[items[0]]);
});

test("tgz の404だけを反映待ちとし、メタデータの異常や権限エラーと区別する",async()=>{
  const item={name:cli,integrity:"sha512-ok"};
  const tarball="https://registry.npmjs.org/"+cli+"/-/unused-check-"+version+".tgz";
  const info={name:cli,"dist-tags":{latest:version},
    versions:{[version]:{...item,version,dist:{integrity:item.integrity,tarball}}}};
  const request=(status:number)=>async (url:string)=>url===tarball?new Response(null,{status}):Response.json(info);
  assert.equal(await published(item,request(404)),"pending");
  for(const status of [401,403,500]){
    await assert.rejects(published(item,request(status)),new RegExp("HTTP "+status));
  }
  await assert.rejects(published(item,async()=>new Response(null,{status:404})),/HTTP 404/);
  await assert.rejects(published(item,async()=>Response.json({...info,versions:{}})));
  const partial={...info,"dist-tags":{latest:"0.0.1"},versions:{"0.0.1":{}},time:{[version]:"2027-01-02"}};
  await assert.rejects(published(item,async()=>Response.json(partial)),/公開日時/);
  let elapsed=0;
  const sent:Item[]=[];
  await assert.rejects(release(items,()=>sent.length?"pending":false,i=>{sent.push(i)},ms=>{elapsed+=ms}),/反映/);
  assert.deepEqual(sent,[items[0]]);
  assert.equal(elapsed,600000);
});
