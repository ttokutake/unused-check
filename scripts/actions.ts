// 独立した workflow_run ジョブで信頼済みの版だけを読み込む。読み込み時には通信しない。
const marker="<!-- unused-check:warnings:v1 -->";
const categories=new Set(["files","uncertain","ignore","generated","unresolved","cycles",
  "dependencies","devDependencies","unlisted","optionalPeerDependencies","subpaths","catalog",
  "catalogReferences","exports","types","nsExports","nsTypes","enumMembers","namespaceMembers",
  "duplicates","binaries","local","localImport","cssClassToken","cssClass","cssId","cssProperty","cssKeyframes"]);
// イベントから参照する項目と、模擬 API でも検証する操作だけを記述する。
type Repo = {owner:string;repo:string};
type Issue = Repo & {issue_number:number};
type Comment = {id:number;user?:{id:number;login:string}|null;body?:string};
type Head = {repo?:{id:number}|null;sha:string};
type Adapter = {
  sourceWorkflowId?:number;
  core:{summary:{addRaw(text:string):{write():Promise<unknown>}};warning(text:string):void};
  context:{repo:Repo;eventName:string;payload:{
    repository?:{id:number};
    workflow_run?:{workflow_id:number;event:string;status:string;conclusion:string|null;
      head_sha:string;head_repository?:{id:number}|null;pull_requests?:{number:number}[]};
  }};
  github:{rest:{
    issues:{
      listComments(input:Issue & {per_page:number;page:number}):Promise<{data:Comment[]}>;
      updateComment(input:Repo & {comment_id:number;body:string}):Promise<unknown>;
      createComment(input:Issue & {body:string}):Promise<unknown>;
    };
    pulls:{get(input:Repo & {pull_number:number}):Promise<{data:{state:string;head:Head}}>};
  }};
};

const id=(n:unknown):n is number=>typeof n==="number"&&Number.isSafeInteger(n)&&n>0;
const array=(x:unknown):x is unknown[]=>Array.isArray(x);
const record=(x:unknown):x is Record<string,unknown>=>typeof x==="object"&&x!==null&&!Array.isArray(x);
const validText=(s:unknown):s is string=>typeof s==="string"&&s.length>0&&s.length<=4096;

// 日本語の理由を保ち、通知、リンク、制御文字や式の埋め込みを防ぐ。
function safe(value:string,max=120){
  return value.slice(0,max).replace(/[^\p{L}\p{N} _./*?-]/gu,"?").replace(/\/{2,}/g,"/")+
    (value.length>max?"...":"");
}

function render(raw:unknown){
  if(typeof raw!=="string"||Buffer.byteLength(raw)>262144)return;
  const data:unknown=JSON.parse(raw);
  if(!record(data)||data.schemaVersion!==2||!array(data.findings)||data.findings.length>2000||
     !array(data.ignores)||data.ignores.length>1000||data.errors!==data.findings.length)return;
  for(const f of data.findings){
    if(!record(f)||!validText(f.category)||!categories.has(f.category)||!validText(f.file)||!validText(f.detail)||
        !(f.line===null||id(f.line))||f.severity!=="error"||(f.confidence!=="high"&&f.confidence!=="review"))return;
  }
  const entries=[];
  for(const r of data.ignores){
    if(!record(r)||!validText(r.category)||!categories.has(r.category)||!validText(r.file)||!id(r.line)||!validText(r.target)||
      !(r.at===null||id(r.at))||!(r.name===null||validText(r.name))||
      !validText(r.reason)||!r.reason.trim()||!(r.matches===0||id(r.matches))||r.review!==(r.matches===0))return;
    const selector=r.category+(r.at?" L"+r.at:"")+(r.name?"="+safe(r.name,60):"");
    entries.push("- "+(r.review?"**削除を検討**":"適用中")+" `"+safe(r.file)+" L"+r.line+
      "` · `"+selector+" "+safe(r.target)+"` · "+r.matches+" · `"+safe(r.reason,180)+"`");
  }
  const lines=[marker,"## unused-check · 除外の見直し",""];
  if(!entries.length)lines.push("現在の除外はありません。");
  else{
    lines.push("理由と該当件数を確認し、不要になった除外の削除を検討してください。","",...entries.slice(0,40));
    if(entries.length>40)lines.push("残りの除外はジョブのレポートで確認してください。");
  }
  return {body:lines.join("\n"),count:entries.length,errors:data.errors};
}

// PR 番号はイベントから取得する。信頼済みのワークフロー ID がなければサマリーだけに出す。
export async function publishIgnores(raw:unknown,{github,context,core,sourceWorkflowId}:Adapter){
  let report:ReturnType<typeof render>;
  try{report=render(raw);}catch{ /* 入力エラーで既存コメントを解決済みにしない。 */ }
  const fallback=async()=>{
    const summary=report?.body??"unused-check のレポートを検証できません。";
    try{await core.summary.addRaw(summary).write();}
    catch{core.warning("unused-check の解析ジョブを確認してください。");}
    return "summary";
  };
  if(!report||!id(sourceWorkflowId)||context?.eventName!=="workflow_run")return fallback();
  const {workflow_run:run,repository}=context.payload;
  const number=run?.pull_requests?.[0]?.number;
  if(!id(repository?.id)||run?.workflow_id!==sourceWorkflowId||run.event!=="pull_request"||
    run.status!=="completed"||run.head_repository?.id!==repository.id||
    run.pull_requests?.length!==1||!id(number)||!/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(run.head_sha)||
    !((run.conclusion==="success"&&report.errors===0)||(run.conclusion==="failure"&&report.errors>0)))return fallback();
  const {owner,repo}=context.repo;
  const target={owner,repo,issue_number:number};
  try{
    const {issues,pulls}=github.rest;
    let prior;
    for(let page=1;page<=5;page++){
      const {data}=await issues.listComments({...target,per_page:100,page});
      prior=data.find(c=>c.user?.id===41898282&&c.user.login==="github-actions[bot]"&&
        c.body?.startsWith(marker+"\n"));
      if(prior||data.length<100)break;
      if(page===5)return fallback();
    }
    if(!prior&&!report.count)return "clean";
    // 書き込み直前に最新版を確認する。呼び出し側で PR ごとに直列化する。
    const {data:pr}=await pulls.get({owner,repo,pull_number:number});
    if(pr.state!=="open"||pr.head.repo?.id!==repository.id||pr.head.sha!==run.head_sha)return fallback();
    if(prior){
      if(prior.body===report.body)return "unchanged";
      await issues.updateComment({owner,repo,comment_id:prior.id,body:report.body});
      return report.count?"updated":"resolved";
    }
    await issues.createComment({...target,body:report.body});
    return "created";
  }catch{return fallback();}
}
