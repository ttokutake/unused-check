// 独立した workflow_run ジョブで信頼済みの版だけを読み込む。読み込み時には通信しない。
const marker="<!-- unused-check:warnings:v1 -->";
const categories=new Set(["files","uncertain","ignore","generated","unresolved","cycles",
  "dependencies","devDependencies","unlisted","optionalPeerDependencies","subpaths","catalog",
  "catalogReferences","exports","types","nsExports","nsTypes","enumMembers","namespaceMembers",
  "duplicates","binaries","local","localImport","cssClassToken","cssClass","cssId","cssProperty","cssKeyframes"]);
const id=n=>Number.isSafeInteger(n)&&n>0;
const validText=s=>typeof s==="string"&&s.length>0&&s.length<=4096;

// 日本語の理由を保ち、通知、リンク、制御文字や式の埋め込みを防ぐ。
function safe(value,max=120){
  return value.slice(0,max).replace(/[^\p{L}\p{N} _./*?-]/gu,"?").replace(/\/{2,}/g,"/")+
    (value.length>max?"...":"");
}

function render(raw){
  if(typeof raw!=="string"||Buffer.byteLength(raw)>262144)return;
  const data=JSON.parse(raw);
  if(data?.schemaVersion!==2||!Array.isArray(data.findings)||data.findings.length>2000||
     !Array.isArray(data.ignores)||data.ignores.length>1000||data.errors!==data.findings.length)return;
  for(const f of data.findings){
    if(!categories.has(f?.category)||!validText(f.file)||!validText(f.detail)||
        !(f.line===null||id(f.line))||f.severity!=="error"||!["high","review"].includes(f.confidence))return;
  }
  const entries=[];
  for(const r of data.ignores){
    if(!categories.has(r?.category)||!validText(r.file)||!id(r.line)||!validText(r.target)||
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
export async function publishIgnores(raw,{github,context,core,sourceWorkflowId}){
  let report;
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
