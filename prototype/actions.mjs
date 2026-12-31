// Import only from a trusted revision in a separate workflow_run job.
// No checkout, shell, artifact extraction, token lookup or network on import.
const marker="<!-- unused-check:warnings:v1 -->";
const categories=new Set(["files","uncertain","ignore","generated","unresolved","cycles",
  "dependencies","devDependencies","unlisted","optionalPeerDependencies","subpaths","catalog",
  "catalogReferences","exports","types","nsExports","nsTypes","enumMembers","namespaceMembers",
  "duplicates","binaries"]);
const id=n=>Number.isSafeInteger(n)&&n>0;
const validText=s=>typeof s==="string"&&s.length>0&&s.length<=4096;

// Only allow path characters inside inline code. Do not publish arbitrary
// analyzer messages, URLs, commands, workflow expressions or user mentions.
function location({file,line}){
  const path=file.slice(0,150).replace(/[^a-zA-Z0-9_./ -]/g,"?").replace(/\/{2,}/g,"/");
  return "`"+path+(file.length>150?"...":"")+(line===null?"":" L"+line)+"`";
}

function render(raw){
  if(typeof raw!=="string"||Buffer.byteLength(raw)>262144)return;
  const data=JSON.parse(raw);
  if(data?.schemaVersion!==1||!Array.isArray(data.findings)||data.findings.length>2000)return;
  const warnings=[];
  for(const f of data.findings){
    if(!categories.has(f?.category)||!validText(f.file)||!validText(f.detail)||
        !(f.line===null||id(f.line))||!["warning","error"].includes(f.severity))return;
    if(f.severity==="warning")warnings.push(f);
  }
  if(data.warnings!==warnings.length||data.errors!==data.findings.length-warnings.length)return;
  const lines=[marker,"## unused-check",""];
  if(!warnings.length)lines.push("No outstanding warnings.");
  else{
    lines.push(warnings.length+" warnings","",...warnings.slice(0,40).map(f=>"- "+f.category+" "+location(f)));
    if(warnings.length>40)lines.push("See the job report for the remaining warnings.");
  }
  return {body:lines.join("\n"),warnings:warnings.length,errors:data.errors};
}

// github and core are injected by the trusted caller. Omit sourceWorkflowId
// for summary-only operation. PR identity never comes from report data.
export async function publishWarnings(raw,{github,context,core,sourceWorkflowId}){
  let report;
  try{report=render(raw);}catch{ /* Invalid input cannot resolve a comment. */ }
  const fallback=async()=>{
    const summary=report?.body??"unused-check could not validate the report.";
    try{await core.summary.addRaw(summary).write();}
    catch{core.warning("unused-check report unavailable. Review the analysis job.");}
    return "summary";
  };
  if(!report||!id(sourceWorkflowId)||context?.eventName!=="workflow_run")return fallback();
  const {workflow_run:run,repository}=context.payload;
  const number=run?.pull_requests?.[0]?.number;
  if(!id(repository?.id)||run?.workflow_id!==sourceWorkflowId||run.event!=="pull_request"||
    run.status!=="completed"||run.head_repository?.id!==repository.id||
    run.pull_requests?.length!==1||!id(number)||!/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(run.head_sha)||
    !(run.conclusion==="success"||(run.conclusion==="failure"&&report.errors>0)))return fallback();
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
    if(!prior&&!report.warnings)return "clean";
    // Check the current revision immediately before writing. Serialize by PR
    // in the caller to avoid racing a second create.
    const {data:pr}=await pulls.get({owner,repo,pull_number:number});
    if(pr.state!=="open"||pr.head.repo?.id!==repository.id||pr.head.sha!==run.head_sha)return fallback();
    if(prior){
      if(prior.body===report.body)return "unchanged";
      await issues.updateComment({owner,repo,comment_id:prior.id,body:report.body});
      return report.warnings?"updated":"resolved";
    }
    await issues.createComment({...target,body:report.body});
    return "created";
  }catch{return fallback();}
}
