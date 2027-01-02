import { readFileSync, lstatSync, realpathSync } from "node:fs";
import { resolve, relative, posix, isAbsolute, sep } from "node:path";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { parse } from "parse5";
import postcss from "postcss";
import valueParser from "postcss-value-parser";
import { LineCounter, parseDocument, visit, isAlias } from "yaml";
import picomatch from "picomatch";
import {viteConfig,aliasTarget,viteBuild,browserFallbacks} from "./vite.mjs";
import {workerBindings} from "./miniflare.mjs";
import {shellCommands} from "./shell.mjs";
import {runtimeReads} from "./runtime-reads.mjs";
import {finiteReads} from "./finite-reads.mjs";
import {staticPaths} from "./static-paths.mjs";
import {createProjectModel,importKey,localImportTarget} from "./project-model.mjs";

const slash = p => p.replaceAll("\\", "/");
const code = /\.(?:[cm]?[jt]sx?)$/i;
const media = /\.(?:css|html?|svg|ico|png|jpe?g|gif|webp|avif|woff2?|ttf|otf|webmanifest|json|mp4|webm|pdf|wasm|py|qnt|sh|ps1|cmd|bat|mjs|cjs|ts|tsx|js|jsx)$/i;
const literal = n => n && ts.isStringLiteralLike(n) ? n.text : null;
const fromProject = (path, specifier) => posix.normalize(posix.join(posix.dirname(path), specifier));

function trackedFiles(root) {
  return execFileSync("git", ["-C", root, "ls-files", "-z", "--cached"], {encoding:"utf8"}).split("\0").filter(Boolean);
}
export function analyze(root, {
  tracked = trackedFiles(root), entries = [], keep = {}, publicDir,
  githubActions = "auto", cloudflare = "auto",
} = {}) {
  const canonicalRoot = realpathSync(root);
  const all = new Set(tracked.map(slash).filter(p=>p && !p.startsWith("/") && !p.startsWith("../")));
  const files = new Set(), unknown = [], diagnostics = [];
  const roots = new Map(), edges = new Map(), manual = new Map(), ignored = new Map();
  const ext = [".ts",".tsx",".js",".jsx",".mjs",".cjs",".json"];
  for (const file of [...all].sort()) {
    try {
      const f=resolve(canonicalRoot,file);
      const r=relative(canonicalRoot,realpathSync(f));
      if (r === ".." || r.startsWith(".."+sep) || isAbsolute(r) || lstatSync(f).isSymbolicLink()) {
        unknown.push({file, reason:"symlink or path outside repository"}); continue;
      }
      if(lstatSync(f).isFile()) files.add(file);
    } catch { unknown.push({file,reason:"tracked file not present"}); }
  }
  const text = file => readFileSync(resolve(canonicalRoot,file),"utf8");
  const model=createProjectModel(files,text);
  const vite=viteConfig(files,text,unknown);
  publicDir ??= vite.publicDir ?? "public";
  const pkgData=model.packages.get(".")?.data;
  const build=viteBuild(pkgData,vite);
  const hasVite=vite.file || build;
  const pages=new Map();
  const runtime=runtimeReads(githubActions!==false);
  const resolvedReads=[], optionalReads=[], runtimeBindings=[], runtimeUrls=[];
  const localModules=Object.create(null), subpathRefs=[];
  function localImport(from,specifier,why,mode="import") {
    const target=aliasTarget(vite.aliases,specifier.split(/[?#]/)[0]);
    const imports=!target&&specifier.startsWith("#")?model.containingPackage(from)?.data.imports:null;
    const key=importKey(imports,specifier);
    if(key)subpathRefs.push({from,specifier:key});
    const resolved=target ? model.resolveModule("index.html","./"+target) : model.resolveModule(from,specifier,mode);
    if(target) {
      why+=" via Vite alias "+specifier;
      if(!resolved.length){
        (localModules[from]??=Object.create(null))[specifier]=[];
        unknown.push({file:from,reason:"missing Vite alias target",expression:specifier,target});
      }
    }
    if(!target && !resolved.length && (model.workspacePackage(specifier)||
      (key&&(imports[key]===null||localImportTarget(imports[key],key.includes("*")))))){
      (localModules[from]??=Object.create(null))[specifier]=[];
      return;
    }
    if(resolved.length){
      (localModules[from]??=Object.create(null))[specifier]=[...new Set(resolved)];
      for(const to of resolved)ref(from,to,why);
    }else if(specifier.startsWith(".")||specifier.startsWith("/"))resolveRef(from,specifier,why);
  }
  function markIgnore(file, reason, source) {
    if(!ignored.has(file))ignored.set(file,{reason:reason?.trim()||"explicit ignore",source});
  }
  function ignoreComment(file, comment) {
    const match=comment.match(/^[ \t*]*unused-check:(ignore-file|ignore|keep)(?:[ \t]+([^\n]*))?\s*$/m);
    if(!match)return;
    const [,directive,reason]=match;
    if(directive==="keep"){
      if(reason?.trim())manual.set(file,reason.trim());
      return;
    }
    if(directive==="ignore")diagnostics.push({file,reason:"legacy directive: use unused-check:ignore-file"});
    markIgnore(file,reason,"comment");
  }
  function rootFile(file, why) { if(files.has(file)) roots.set(file,why); }
  const manifests=new Set(), writes=[];
  function ref(from, to, reason) {
    if(!files.has(to)) return;
    if(/\.svg$/i.test(from))reason+=" (SVG display-dependent)";
    if(reason.startsWith("HTML manifest") && /\.json$/i.test(to))manifests.add(to);
    const m=edges.get(from)??new Map(); if(!m.has(to)) m.set(to,reason); edges.set(from,m);
  }
  function resolveRef(from, specifier, reason, {based="", directory=false}={}) {
    if(typeof specifier!=="string" || !specifier.trim() || /^(?:[\w+.-]+:|\/\/|#)/.test(specifier)) return;
    if(/\$\{\{|\$\{|\$[\w{]/.test(specifier)) { unknown.push({file:from,reason:"dynamic reference",expression:specifier}); return; }
    let raw=specifier.split(/[?#]/)[0]; if(!raw) return;
    try {raw=decodeURIComponent(raw);} catch {unknown.push({file:from,reason:"invalid URL encoding"});return;}
    if(reason.startsWith("CSS ")) {
      const target=aliasTarget(vite.aliases,raw);
      if(target) {
        if(files.has(target))ref(from,target,reason+" via Vite alias "+raw);
        else unknown.push({file:from,reason:"missing Vite alias target",expression:raw,target});
        return;
      }
    }
    const normalized=raw.startsWith("/")?posix.normalize(raw.slice(1)):posix.normalize(posix.join(based||posix.dirname(from),raw));
    if(normalized.startsWith("../")||normalized==="..") return;
    const variants=new Set([raw.startsWith("/") && vite.root ? posix.join(vite.root,normalized) : normalized]);
    if(raw.startsWith("/") && publicDir && publicDir===vite.publicDir) {
      for(const {source,line} of vite.copies??[]){
        const target=posix.join(source,normalized);
        if(files.has(target)){
          ref(from,target,reason+" via "+vite.file+":"+line+" copy to "+publicDir);
          return;
        }
      }
    }
    if(raw.startsWith("/") && publicDir && files.has(posix.join(publicDir,normalized))) {
      ref(from,posix.join(publicDir,normalized),reason+" via publicDir "+publicDir);
      return;
    }
    if(reason.startsWith("Web manifest") || reason.startsWith("HTML manifest")){
      ref(from,normalized,reason);
      return;
    }
    if(reason!=="script command" && (based==="." || !raw.startsWith("."))) variants.add(posix.normalize(raw));
    for(const v of [...variants]) for(const suffix of ext) {variants.add(v+suffix);variants.add(posix.join(v,"index"+suffix));}
    for(const v of variants) if(files.has(v)) ref(from,v,reason);
    if(directory) for(const f of files) { if(f.startsWith(normalized.replace(/\/$/,"")+"/")) ref(from,f,reason); }
  }
  function glob(from, pattern, reason) {
    if(typeof pattern!=="string" || pattern.startsWith("!"))return;
    const resolved=aliasTarget(vite.aliases,pattern)??(pattern.startsWith("/")?pattern.slice(1):fromProject(from,pattern));
    if(resolved.startsWith("../")) return;
    try {const matches=picomatch(resolved,{dot:true});for(const f of files)if(matches(f))ref(from,f,reason);}catch {unknown.push({file:from,reason:"unresolved glob",expression:pattern});}
  }
  function css(from, source) {
    const tree=postcss.parse(source,{from});
    const urls=(value,why)=>valueParser(value).walk(n=>{
      if(n.type==="function" && n.value.toLowerCase()==="url") {
        const item=n.nodes[0]; if(item?.type==="string"||item?.type==="word")resolveRef(from,item.value,why);
      }
    });
    for(const node of tree.nodes){
      if(node.type!=="comment")break;
      ignoreComment(from,node.text);
    }
    tree.walkDecls(d=>urls(d.value,"CSS url()"));
    tree.walkAtRules("import",a=>{const nodes=valueParser(a.params).nodes;const n=nodes[0];if(n?.type==="string")resolveRef(from,n.value,"CSS @import");else urls(a.params,"CSS @import");});
  }
  function html(from, source) {
    const svg=/\.svg$/i.test(from);
    const links=new Set();
    function visit(n,inert=false) {
      if(!inert && n.tagName==="link" && n.attrs.some(a=>a.name==="href" && a.value.trim())){
        const rel=n.attrs.find(a=>a.name==="rel")?.value??"";
        for(const token of rel.toLowerCase().split(/\s+/))links.add(token);
      }
      for(const a of n.attrs??[]) {
        if(n.tagName==="link" && a.name==="href" && n.attrs.some(x=>x.name==="rel" && /(?:^|\s)manifest(?:\s|$)/i.test(x.value)))
          resolveRef(from,a.value,"HTML manifest");
        else if(["src","href","poster","data","xlink:href"].includes(a.name))resolveRef(from,a.value,(svg?"SVG ":"HTML ")+a.name);
        if(a.name==="srcset") for(const part of a.value.split(","))resolveRef(from,part.trim().split(/\s+/)[0],"HTML srcset");
        if(a.name==="style")css(from,"x{"+a.value+"}");
        if(svg && ["fill","stroke","mask","filter","clip-path"].includes(a.name))
          css(from,"x{"+a.name+":"+a.value+"}");
      }
      if(n.tagName==="style")css(from,n.childNodes?.map(x=>x.value??"").join("")??"");
      for(const child of n.childNodes??[])visit(child,inert);
      if(n.content)visit(n.content,true);
    }
    const doc=parse(source);
    for(const node of doc.childNodes){
      if(node.nodeName==="#documentType")continue;
      if(node.nodeName!=="#comment")break;
      ignoreComment(from,node.data);
    }
    visit(doc);
    if((model.containingPackage(from)?.dir??".")!==".")return;
    if(!svg)pages.set(from,links);
  }
  function js(from, source) {
    const sf=ts.createSourceFile(from,source,ts.ScriptTarget.Latest,true);
    const paths=staticPaths(sf);
    const lineOf=node=>sf.getLineAndCharacterOfPosition(node.getStart(sf)).line+1;
    const finite=new Set(), outputs=new Map();
    for(const range of ts.getLeadingCommentRanges(source,0)??[]) {
      const raw=source.slice(range.pos,range.end);
      ignoreComment(from,raw.startsWith("//")?raw.slice(2):raw.slice(2,-2));
    }
    function visit(n) {
      if(from===vite.file && vite.declarations.has(n.getStart(sf)))return;
      if((ts.isImportDeclaration(n)||ts.isExportDeclaration(n))&&n.moduleSpecifier) {
        const v=literal(n.moduleSpecifier);if(v!==null)localImport(from,v,"module import",(n.isTypeOnly||n.importClause?.isTypeOnly)?"types":"import");
      }
      if(ts.isForOfStatement(n) || (ts.isCallExpression(n) && n.expression.getText(sf).endsWith(".map"))){
        const counts=new Map(), loop=ts.isForOfStatement(n);
        for(const {call,via,target,rowCount} of finiteReads(n,paths)){
          const path=posix.normalize(target);
          if(!files.has(path)){
            if(build && !via && path.startsWith(build.outDir+"/")){
              if(!outputs.has(call))outputs.set(call,new Set());
              outputs.get(call).add(path);
            }
            continue;
          }
          const line=lineOf(call), viaLine=via?lineOf(via):undefined;
          ref(from,path,(loop?"literal for-of at ":"literal map at ")+from+":"+lineOf(n)+(via?" via line "+viaLine:"")+" read at "+line);
          resolvedReads.push({file:from,line,viaLine,[loop?"loopLine":"mapLine"]:lineOf(n),target:path,expression:call.arguments[0].getText(sf).slice(0,120)});
          if(!via){
            const count=(counts.get(call)??0)+1;
            counts.set(call,count);
            if(count===rowCount)finite.add(call);
          }
        }
      }
      if(ts.isCallExpression(n)||ts.isNewExpression(n)) {
        if(cloudflare!==false && ts.isNewExpression(n)){
          for(const binding of workerBindings(n,paths)){
            if(!files.has(binding.entry))continue;
            runtimeBindings.push({...binding,file:from,line:lineOf(n)});
            ref(from,binding.entry,"Miniflare binding "+binding.binding+" at "+from+":"+lineOf(n));
          }
        }
        const name=n.expression.getText(sf);
        const args=n.arguments??[];
        const first=args[0];
        const url=name==="URL" && ts.isNewExpression(n) && !paths.declaration(n.expression);
        const moduleCall=name==="import" || name==="require";
        const followConst=moduleCall || (url && args[1]?.getText(sf)==="import.meta.url");
        const val=literal(followConst?paths.unwrap(first):first);
        const read=name==="readFileSync"||name==="readFile";
        const path=read && first ? paths.path(first) : undefined;
        const location=()=>({file:from,line:sf.getLineAndCharacterOfPosition(n.getStart(sf)).line+1,
          expression:first.getText(sf).slice(0,120)});
        if(first && ["writeFileSync","appendFileSync","writeFile","appendFile"].includes(name))
          runtime.record(n,paths,from,lineOf);
        if(name==="writeFileSync" && val && args.length>=2){
          const d=paths.declaration(n.expression);
          if(d && ts.isImportSpecifier(d) && !d.propertyName &&
              ["node:fs","fs"].includes(ts.findAncestor(d,ts.isImportDeclaration)?.moduleSpecifier.text))
            writes.push({file:from,line:lineOf(n),target:posix.normalize(val)});
        }
        // Without a base URL the constructor cannot resolve a relative project path.
        if(url && args.length===1 && !ts.isSpreadElement(first)){
          if(val===null)runtimeUrls.push({...location(),reason:"URL without base"});
        }else if(moduleCall && val!==null){
          localImport(from,val,name,name);
          if(literal(first)===null && (val.startsWith(".")||val.startsWith("/")) &&
              !localModules[from]?.[val]?.length){
            unknown.push({...location(),reason:"untracked module target",target:val});
          }
        }else if(path && !/^(?:\/|[A-Za-z]:|\\)/.test(path)){
          const target=posix.normalize(path);
          if(files.has(target)){
            resolvedReads.push({...location(),target});
            ref(from,target,name+" at "+from+":"+location().line);
          }else if(paths.guardedRead(n)) optionalReads.push({...location(),target});
          else if(val===null)unknown.push({...location(),reason:"untracked read target",target});
        } else if(name==="writeFileSync" && val && args[1] && ts.isTemplateExpression(args[1])) {
          // A generated JS entry with a static import in its template head. Never execute the build script.
          const generated=ts.createSourceFile(val,args[1].head.text,ts.ScriptTarget.Latest,true);
          for(const stmt of generated.statements) if(ts.isImportDeclaration(stmt)&&literal(stmt.moduleSpecifier)?.startsWith("."))
            resolveRef(from,literal(stmt.moduleSpecifier),"generated entry import",{based:posix.dirname(val)});
        } else if(name==="import.meta.glob") {
          const values=first && ts.isArrayLiteralExpression(first)?first.elements:[first];
          if(values.every(x=>x&&literal(x)!==null)&&!values.some(x=>literal(x).startsWith("!"))) for(const x of values)glob(from,literal(x),"Vite glob");
          else unknown.push({file:from,reason:"glob requires explicit static positive patterns"});
        } else if(["import","require","fetch","URL","readFileSync","readFile","copyFileSync","cpSync","resolve","join","path.join","path.resolve"].includes(name)&&first){
          if(val!==null) {if(val.startsWith(".")|| val.startsWith("/")||media.test(val))resolveRef(from,val,name,{based:["readFileSync","readFile","copyFileSync","cpSync","resolve","join","path.join","path.resolve"].includes(name)?".":"",directory:name==="cpSync"});}
          else if(["import","require","URL","readFileSync","readFile","copyFileSync","cpSync"].includes(name)){
            const detail={...location(),reason:"dynamic "+name};
            if(name==="import" && ts.isPropertyAccessExpression(first) && first.name.text==="href" &&
                ts.isNewExpression(first.expression) && first.expression.expression.getText(sf)==="URL" &&
                !paths.declaration(first.expression.expression)){
              const target=paths.path(first.expression);
              if(target)detail.target=target;
            }
            const sourceNode=paths.unwrap(first);
            if(sourceNode && sourceNode!==first)detail.initializer=sourceNode.getText(sf).slice(0,120);
            if(read)runtime.record(n,paths,from,lineOf,detail);
            if(read && build && ts.isIdentifier(n.expression)){
              const binding=paths.declaration(n.expression);
              const source=binding && ts.findAncestor(binding,ts.isImportDeclaration);
              if(source && !binding.propertyName && ["node:fs","fs","node:fs/promises","fs/promises"].includes(source.moduleSpecifier.text)){
                const directory=paths.directoryRead(sourceNode);
                const prefix=directory===build.outDir ? directory+"/" : paths.templatePrefix(sourceNode);
                const knownTargets=outputs.get(n)??new Set();
                if(sourceNode && ts.isTemplateExpression(sourceNode) && sourceNode.templateSpans.length===1){
                  const span=sourceNode.templateSpans[0], branch=span.expression;
                  if(ts.isConditionalExpression(branch)){
                    for(const arm of [branch.whenTrue,branch.whenFalse]){
                      if(!ts.isStringLiteralLike(arm))continue;
                      const target=posix.normalize(sourceNode.head.text+arm.text+span.literal.text);
                      if(target.startsWith(build.outDir+"/") && !files.has(target))knownTargets.add(target);
                    }
                  }
                }
                const targets=[...knownTargets];
                if(targets.length || (prefix && posix.normalize(prefix).startsWith(build.outDir+"/")))
                  detail.possibleBuild={...build,prefix,targets,...(directory?{via:"readdirSync"}:{})};
              }
            }
            if(ts.isTemplateExpression(first)){
              const head=first.head.text,tail=first.templateSpans.at(-1)?.literal.text??"";
              if(head&& !/^(?:[\w+.-]+:|\/\/|#)/.test(head)){
                const based=["readFileSync","readFile","copyFileSync","cpSync"].includes(name)?".":posix.dirname(from);
                const prefix=posix.join(based,head).replace(/^\.\//,"");
                detail.possibleFiles=[...files].filter(f=>f.startsWith(prefix)&&f.endsWith(tail)).sort();
              }
            }
            if(!finite.has(n))unknown.push(detail);
          }
        }
      }
      // String assignments to JSX/DOM src, href, and poster are concrete references.
      if(ts.isJsxAttribute(n)&&["src","href","poster"].includes(n.name.getText(sf))&&n.initializer) {
        const val=literal(ts.isJsxExpression(n.initializer)?paths.unwrap(n.initializer.expression):n.initializer);
        if(val)resolveRef(from,val,"JSX "+n.name.getText(sf));
        else if(val===null)unknown.push({file:from,line:lineOf(n),reason:"dynamic JSX "+n.name.getText(sf),expression:n.initializer.getText(sf).slice(0,120)});
      }
      if(ts.isBinaryExpression(n)&&n.operatorToken.kind===ts.SyntaxKind.EqualsToken&&ts.isPropertyAccessExpression(n.left)&&["src","href","poster"].includes(n.left.name.text)){
        const v=literal(paths.unwrap(n.right));if(v)resolveRef(from,v,"DOM "+n.left.name.text);
        else unknown.push({file:from,line:lineOf(n),expression:n.right.getText(sf).slice(0,120),reason:"dynamic DOM "+n.left.name.text});
      }
      ts.forEachChild(n,visit);
    }
    visit(sf);
  }
  function command(from, value, cwd=".",line) {
    function unknownDirectory(reason,arg){
      const info={file:from,reason,line};
      // 不明な作業ディレクトリより後の固定部分をパスの区切りで照合する。
      if(arg&&/^[\p{L}\p{N}_./ -]+$/u.test(arg)&&!arg.startsWith("-")&&!arg.startsWith("/")&&!arg.endsWith("/")){
        const path=posix.normalize(arg);
        if(path!=="."&&path!==".."&&!path.startsWith("../"))info.possibleFiles=[...files].filter(f=>f===path||f.endsWith("/"+path));
      }
      unknown.push(info);
    }
    if(typeof value!=="string")return;
    // 作業ディレクトリは呼び出しごとに閉じ、展開や分岐は実行しない。
    value=value.trimStart();
    let cd;
    while((cd=/^cd[ \t]+(?:--[ \t]+)?(?:"([\w./ -]+)"|'([\w./ -]+)'|([\w./-]+))[ \t]*(?:&&|\r?\n)/.exec(value))){
      const path=cd[1]??cd[2]??cd[3];
      value=value.slice(cd[0].length).trimStart();
      if(typeof cwd!=="string"||!cwd||path.startsWith("-")||posix.isAbsolute(path)||value.includes("||")||value.includes(";")){cwd=null;break;}
      cwd=posix.join(cwd,path);
      if(/^\.\.(?:\/|$)/.test(cwd)){cwd=null;break;}
    }
    for(const tokens of shellCommands(value)){
      if(["cd","pushd","popd"].includes(tokens[0])){cwd=null;continue;}

      let i=0;
      if(["pnpm","npm","npx","env"].includes(tokens[i]))i++;
      if(tokens[i]==="exec")i++;
      if(cwd===null){
        if(["node","tsx","ts-node","bash","sh","python","python3","tsc","quint"].includes(tokens[i]))unknownDirectory("unknown shell directory",tokens[i+1]);
        continue;
      }
      if(tokens[i]==="tsc"){
        const j=tokens.findIndex((t,k)=>k>i&&(t==="-p"||t==="--project"));
        const project=tokens[j+1]?.replace(/^["']|["']$/g,"");
        if(j>i&&project)resolveRef(from,project.endsWith(".json")?project:posix.join(project,"tsconfig.json"),"TypeScript project",{based:cwd});
      }
      if(!/^(?:node|tsx|ts-node|bash|sh|python3?|pwsh|powershell|bun|quint)$/.test(tokens[i]))continue;
      let j=i+1;
      if(tokens[i]==="quint"&&["run","test","verify","typecheck","parse"].includes(tokens[j]))j++;
      while(j<tokens.length&&tokens[j].startsWith("-"))j++;
      const v=tokens[j]?.replace(/^["']|["']$/g,"");
      if(!v||v.startsWith("-"))continue;
      if(v.includes("$"))unknown.push({file:from,reason:"dynamic script command",expression:v});
      else if(media.test(v)){
        if(typeof cwd!=="string"||!cwd||/[$*~]/.test(cwd)||posix.isAbsolute(cwd)||/^\.\.(?:\/|$)/.test(posix.normalize(cwd))){
          unknownDirectory("unknown workflow working-directory",tokens[i+1]);
        }
        else resolveRef(from,v,"script command",{based:cwd});
      }
    }
  }
  function conventionalTests(from, scripts) {
    const dir=posix.dirname(from),within=f=>dir==="."||f.startsWith(dir+"/"),local=f=>dir==="."?f:f.slice(dir.length+1);
    const commands=Object.values(scripts??{}).join("\n");
    if(/\bvitest\b/.test(commands)){
      const scopes = [...commands.matchAll(/\bvitest\b([^\n;&|]*)/g)].map(m=>{
        const args = m[1].trim().split(/\s+/).filter(Boolean);
        if (["run","watch","dev"].includes(args[0])) args.shift();
        const filters=[];
        for (const arg of args) {
          if (arg.startsWith("-")) break;
          filters.push(arg.replace(/^["']|["']$/g,"").replace(/^\.\//,"").replace(/\/$/,""));
        }
        return filters;
      });
      const unscoped = scopes.some(filters=>filters.length===0);
      for(const f of files)if(within(f)&&/(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/.test(f)&&!local(f).startsWith("e2e/")&&
        (unscoped||scopes.flat().some(filter=>local(f).includes(filter))))
        ref(from,f,"Vitest conventional test entry");
    }
    if(/\bplaywright\s+test\b/.test(commands)){
      for(const f of files)if(within(f)&&local(f).startsWith("e2e/")&&/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(f))
        ref(from,f,"Playwright conventional e2e entry");
      for(const f of files)if(within(f)&&/^playwright\.config\.[cm]?[jt]s$/.test(local(f)))ref(from,f,"Playwright config");
    }
  }
  const dockerfiles=new Set();
  function dockerInputs(file){
    if(!files.has(file)||dockerfiles.has(file))return;
    dockerfiles.add(file);
    const dir=posix.dirname(file);
    // 除外規則の適用結果や複数行命令の範囲は推測しない。
    for(const ignore of [file+".dockerignore",posix.join(dir,".dockerignore")]){
      if(files.has(ignore)){ref(file,ignore,"Docker ignore");return;}
    }
    const source=text(file);
    if(source.includes("<<")||/[\\`][ \t]*\r?$/m.test(source))return;
    for(const [i,line] of source.split(/\r?\n/).entries()){
      const m=/^[ \t]*(COPY|ADD)[ \t]+([a-z0-9_./-]+)[ \t]+\S+[ \t]*$/i.exec(line);
      if(!m||m[2].startsWith("-")||m[2].startsWith("/")||m[2].endsWith("/")||m[2].split("/").includes(".."))continue;
      ref(file,posix.join(dir,m[2]),"Docker "+m[1].toUpperCase()+" at line "+(i+1));
    }
  }
  function workflow(file, source) {
    const lineCounter=new LineCounter();
    const doc=parseDocument(source,{lineCounter});
    if(doc.errors.length)throw doc.errors[0];
    const location=node=>node?.range?lineCounter.linePos(node.range[0]).line:undefined;
    // 未定義の run 別名は実行内容を推測せず、他のステップの解析を続ける。
    visit(doc,{Pair(_,pair){
      if(pair.key?.value==="run"&&isAlias(pair.value)&&!pair.value.resolve(doc)){
        unknown.push({file,line:location(pair.key),reason:"unresolved workflow run alias"});
        pair.value=null;
      }
    }});
    const data=doc.toJS();
    function steps(list,path,cwd="."){
      if(!Array.isArray(list))return;
      for(const [index,step] of list.entries()){
        if(typeof step?.uses==="string"&&step.uses.startsWith("./")){
          const names=["action.yml","action.yaml"];
          if(posix.normalize(step.uses).startsWith(".github/actions/"))names.push("Dockerfile","dockerfile");
          for(const name of names){
            const path=posix.join(step.uses,name);
            if(files.has(path)){
              ref(file,path,"GitHub Actions local action");
              if(name.toLowerCase()==="dockerfile")dockerInputs(path);
              break;
            }
          }
        }
        if(typeof step?.run==="string"){
          const key=doc.getIn([...path,"steps",index],true)?.items?.find(p=>p.key?.value==="run")?.key;
          command(file,step.run,step["working-directory"]??cwd,location(key));
        }
      }
    }
    // アクションの JS 入口は定義ファイル基準、複合ステップは作業領域基準。
    if(file.startsWith(".github/actions/")){
      const runs=data?.runs;
      if(runs?.using==="composite")steps(runs.steps,["runs"]);
      // ローカルのビルド定義だけを参照する。コンテナ内のパスはリポジトリのパスと区別する。
      const image=runs?.image;
      if(runs?.using==="docker"&&typeof image==="string"&&!image.startsWith("/")&&!/[:$\\]/.test(image)
        &&/(?:^Dockerfile\.|Dockerfile$)/i.test(image.split("/").at(-1))){
        const path=posix.join(posix.dirname(file),image);
        ref(file,path,"GitHub Actions Dockerfile");
        dockerInputs(path);
      }
      if(["node16","node20","node24"].includes(runs?.using)){
        for(const key of ["pre","main","post"]){
          const path=runs[key];
          if(typeof path==="string"&&!posix.isAbsolute(path))ref(file,posix.join(posix.dirname(file),path),"GitHub Actions "+key);
        }
      }
      return;
    }
    const on=data?.on;
    const events=typeof on==="string"?[on]:Array.isArray(on)?on:Object.keys(on??{});
    if(events.some(x=>x!=="workflow_call"))rootFile(file,"GitHub Actions trigger");
    for(const [id,job] of Object.entries(data?.jobs??{})){
      if(typeof job?.uses==="string"&&job.uses.startsWith("./")){
        const target=posix.normalize(job.uses);
        if(/^\.github\/workflows\/[^/]+\.ya?ml$/.test(target))ref(file,target,"GitHub Actions reusable workflow");
      }
      steps(job?.steps,["jobs",id],job?.defaults?.run?.["working-directory"]??data.defaults?.run?.["working-directory"]);
    }
  }
  const pkg="package.json";
  if(files.has(pkg)){
    rootFile(pkg,"package manifest");
    rootFile(files.has("npm-shrinkwrap.json")?"npm-shrinkwrap.json":"package-lock.json","npm lockfile");
  }
  for(const {file,dir,data} of model.packages.values()){
    rootFile(file,"workspace package manifest");
    if(dir!==".")for(const name of ["index.html","vite.config.ts","vite.config.js","vite.config.mjs","tsconfig.json","README.md"])rootFile(posix.join(dir,name),"workspace project entry");
    // Explicit package library entry points are externally consumed.
    for(const entry of model.packageTarget({file,dir,data},"."))ref(file,entry,"package entry");
    for(const entry of Object.values(typeof data.bin==="string"?{bin:data.bin}:data.bin??{}))if(typeof entry==="string")resolveRef(file,entry,"package binary",{based:dir});
  }
  rootFile(posix.join(vite.root??".","index.html"),"standard project entry");
  for(const f of files)if(/^(?:vite\.config\.[cm]?[jt]s|README\.md|\.gitignore|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig(?:\.[\w-]+)?\.json|knip\.[\w]+|renovate\.jsonc?|biome\.jsonc?)$/.test(f))rootFile(f,"standard project entry");
  for(const f of files){
    if(/(?:^|\/)(?:\.gitattributes|\.gitignore|\.node-version|\.npmrc|LICENSE(?:\.[^/]+)?|NOTICE(?:\.[^/]+)?)$/.test(f))rootFile(f,"standard project metadata");
    if(cloudflare!==false&&publicDir&&[posix.join(publicDir,"_headers"),posix.join(publicDir,"_redirects")].includes(f))rootFile(f,"Cloudflare static asset metadata");
  }
  for(const f of entries)rootFile(f,"explicit entry");
  const excluded=new Map();
  if(files.has(".unused-check-ignore")) {
    rootFile(".unused-check-ignore","ignore configuration");
    const seen=new Set();
    for(const [index,line] of text(".unused-check-ignore").split(/\r?\n/).entries()){
      const trimmed=line.trim();
      if(!trimmed||trimmed.startsWith("#"))continue;
      const split=trimmed.indexOf(" #");
      const spec=split<0?trimmed:trimmed.slice(0,split).trim();
      const reason=split<0?null:trimmed.slice(split+2).trim();
      if(split>=0&&(!reason||!spec)){diagnostics.push({file:".unused-check-ignore",line:index+1,reason:"missing ignore reason or target"});continue;}
      // 分類別の除外はファイル全体に広げない。
      if(reason&&spec.includes(" ")&&!spec.startsWith("files "))continue;
      const pattern=reason?spec.replace(/^files +/,""):spec.replace(/^\.\//,"");
      if(reason&&(!/[a-z0-9]/i.test(pattern)||pattern.includes("..")||/[{}[\]:]/.test(pattern))){
        diagnostics.push({file:".unused-check-ignore",line:index+1,reason:"invalid ignore pattern",pattern});continue;
      }
      if(pattern.startsWith("/")||pattern.startsWith("!")||pattern.split("/").includes("..")||pattern.includes("\\")){
        diagnostics.push({file:".unused-check-ignore",line:index+1,reason:"ignore pattern must be a positive repository-relative path or glob"});continue;
      }
      if(seen.has(pattern)){
        diagnostics.push({file:".unused-check-ignore",line:index+1,reason:"duplicate ignore pattern",pattern});
        continue;
      }
      seen.add(pattern);
      try {
        const match=picomatch(pattern,{dot:true,strictBrackets:true,noext:!!reason});
        const matches=[...files].filter(f=>f!==".unused-check-ignore"&&match(f));
        if(reason){
          for(const f of matches)excluded.set(f,{reason,source:".unused-check-ignore"});
          continue;
        }
        if(!matches.length)diagnostics.push({file:".unused-check-ignore",line:index+1,reason:"ignore pattern matches no tracked files",pattern});
        for(const f of matches)markIgnore(f,pattern,".unused-check-ignore");
      }catch{diagnostics.push({file:".unused-check-ignore",line:index+1,reason:"invalid ignore pattern",pattern});}
    }
  }
  for(const [f,reason] of Object.entries(keep)){if(!files.has(f)||typeof reason!=="string"||!reason.trim())diagnostics.push({file:f,reason:"keep requires an existing tracked file and nonempty reason"});else manual.set(f,reason);}
  for(const f of files){
    try {
      if(code.test(f))js(f,text(f));
      else if(/\.css$/i.test(f))css(f,text(f));
      else if(/\.(?:html?|svg)$/i.test(f))html(f,text(f));
      else if(model.packages.has(posix.dirname(f))&&posix.basename(f)==="package.json"){const scripts=JSON.parse(text(f)).scripts;for(const s of Object.values(scripts??{}))command(f,s,posix.dirname(f));conventionalTests(f,scripts);}
      else if(/(?:^|\/)tsconfig(?:\.[\w-]+)?\.json$/.test(f)){
        const parsed=ts.parseConfigFileTextToJson(f,text(f));
        if(parsed.error)unknown.push({file:f,reason:"invalid TypeScript config"});
        else {
          const cfg=parsed.config;
          for(const p of [...(cfg.files??[]),...(Array.isArray(cfg.extends)?cfg.extends:[cfg.extends])])if(typeof p==="string"&&p.startsWith("."))resolveRef(f,p,"TypeScript config reference");
          for(const entry of cfg.references??[])if(typeof entry.path==="string")resolveRef(f,entry.path.endsWith(".json")?entry.path:posix.join(entry.path,"tsconfig.json"),"TypeScript project reference");
          const include=Array.isArray(cfg.include)?cfg.include:["**/*"];
          const excludes=(cfg.exclude??[]).map(p=>picomatch(fromProject(f,p),{dot:true}));
          for(const pattern of include)if(typeof pattern==="string"){
            const match=picomatch(fromProject(f,pattern),{dot:true});
            for(const path of files)if(/\.d\.[cm]?ts$/.test(path)&&match(path)&&!excludes.some(x=>x(path)))ref(f,path,"TypeScript ambient declaration");
          }
        }
      }
      else if(githubActions!==false&&/^\.github\/(workflows\/.+|actions\/.+\/action)\.ya?ml$/.test(f))workflow(f,text(f));
      else if(cloudflare!==false&&/^wrangler\.jsonc?$/.test(f)){
        rootFile(f,"Cloudflare configuration");
        const p=ts.parseConfigFileTextToJson(f,text(f));
        if(p.error)unknown.push({file:f,reason:"invalid Wrangler JSONC"});
        else if(typeof p.config?.main==="string")resolveRef(f,p.config.main,"Wrangler main",{based:"."});
        // assets.directory is a generated deployment target, not evidence every source asset is used.
      } else if(/\.webmanifest$/.test(f)){
        manifests.add(f);
      } else if(/\.(?:sh|ps1|cmd|bat)$/.test(f)){
        const source=text(f);
        for(const line of source.split(/\r?\n/)){
          if(!line.trim())continue;
          const comment=line.match(/^\s*(?:#|REM\s|::)\s*(.*)$/i)?.[1];
          if(comment===undefined)break;
          ignoreComment(f,comment);
        }
        command(f,source);
      } else if(/\.md$/.test(f)){
        const source=text(f);
        for(const m of source.matchAll(/!?\[[^\]]*\]\(([^\s)]+)\)/g))resolveRef(f,m[1],"Markdown link");
        for(const block of source.matchAll(/```(?:sh|bash|shell|powershell|ps1|console|cmd)\s*\n([\s\S]*?)```/gi))command(f,block[1],".");
        for(const inline of source.matchAll(/(?<!`)`([^`\n]+)`(?!`)/g))command(f,inline[1],".");
      }
    }catch(e){unknown.push({file:f,reason:"parse/read failed: "+String(e.message).slice(0,100)});}
  }
  // HTML may link a JSON manifest after its file was visited.
  for(const file of manifests){
    try {
      const manifest=JSON.parse(text(file));
      for(const item of [...(manifest.icons??[]),...(manifest.screenshots??[])])
        resolveRef(file,item.src,"Web manifest");
      for(const shortcut of manifest.shortcuts??[])for(const item of shortcut.icons??[])
        resolveRef(file,item.src,"Web manifest shortcut");
    }catch{unknown.push({file,reason:"invalid Web manifest"});}
  }
  for(const [f,why] of manual)rootFile(f,"manual: "+why);
  for(const [f,{reason,source}] of ignored)rootFile(f,"ignored/manual entry: "+source+": "+reason);
  const used=new Map([...roots].map(([f,why])=>[f,[{file:f,why}]]));
  const queue=[...roots.keys()];
  for(let i=0;i<queue.length;i++){const from=queue[i];for(const [to,why] of edges.get(from)??[]){if(!used.has(to)){used.set(to,[...used.get(from),{file:to,why}]);queue.push(to);}}}
  const unusedSubpaths=[];
  for(const pkg of model.packages.values()){
    for(const [name,target] of Object.entries(pkg.data.imports??{})){
      if(!name.startsWith("#") || name==="#" || name.startsWith("#/") || name.indexOf("*")!==name.lastIndexOf("*") || !localImportTarget(target,name.includes("*")))continue;
      if(!subpathRefs.some(r=>used.has(r.from) && r.specifier===name && model.containingPackage(r.from)===pkg))
        unusedSubpaths.push({file:pkg.file,name,target});
    }
  }
  runtime.connect(used);
  const suppressedUnknown=unknown.filter(u=>ignored.has(u.file));
  const reachableUnknown=unknown.filter(u=>!ignored.has(u.file)&&(used.has(u.file)||!files.has(u.file)));
  for(const file of ignored.keys())pages.delete(file);
  const viteRoot=vite.publicDir??"public";
  if(vite.root && vite.root!==".")for(const file of pages.keys())if(!file.startsWith(vite.root+"/"))pages.delete(file);
  const possibleBrowserFallbacks=browserFallbacks(pages,used,files,hasVite && publicDir===viteRoot && viteRoot);
  for(const {file,url,trace} of possibleBrowserFallbacks)
    used.set(file,[...trace,{file,why:"browser fallback "+url+" via "+publicDir}]);
  const candidates=[...files].filter(f=>!used.has(f)&&!excluded.has(f)).sort();
  // Unknown dynamic references affect confidence, but do not suppress unused reports.
  // Never remove files; both arrays are candidates for manual review.
  const possibleDynamicReferences=Object.fromEntries(candidates.map(file=>[file,reachableUnknown.filter(u=>u.possibleFiles?.includes(file)).map(({file,reason,expression,line})=>({file,reason,expression,...(line?{line}:{})}))]).filter(([,matches])=>matches.length));
  for(const item of reachableUnknown){
    if(used.has(item.file))item.trace=used.get(item.file);
    if(item.reason==="dynamic import" && item.target){
      const producers=writes.filter(w=>used.has(w.file) && w.target===item.target);
      if(producers.length)item.possibleGenerators=producers;
    }
  }
  return {
    runtimeUrls:runtimeUrls.filter(r=>used.has(r.file)&&!ignored.has(r.file)).map(r=>({...r,trace:used.get(r.file)})),
    runtimeBindings:runtimeBindings.filter(r=>used.has(r.file)),
    optionalReads:optionalReads.filter(r=>used.has(r.file)),
    resolvedReads:resolvedReads.filter(r=>used.has(r.file)),
    unusedSubpaths, possibleBrowserFallbacks, used:Object.fromEntries(used), localModules, possibleDynamicReferences,
    candidates:reachableUnknown.length?[]:candidates, uncertain:reachableUnknown.length?candidates:[],
    unusedSuspects:candidates, unresolved:reachableUnknown, suppressedUnknown, diagnostics,
    manual:Object.fromEntries(manual), ignored:Object.fromEntries([...ignored,...excluded])
  };
}
