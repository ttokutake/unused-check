import ts from "typescript";
import {posix} from "node:path";
import {staticPaths} from "./static-paths.mjs";

export function viteConfig(files,read,unknown) {
  const file=["js","mjs","ts","cjs","mts","cts"].map(ext=>"vite.config."+ext).find(f=>files.has(f));
  const aliases=new Map(), declarations=new Set();
  if (!file) return {aliases};
  const sf=ts.createSourceFile(file,read(file),ts.ScriptTarget.Latest,true);
  const {unwrap,path}=staticPaths(sf);
  const report=key=>unknown.push({file,reason:"unresolved Vite "+key});
  function field(obj,key) {
    if (!obj || !ts.isObjectLiteralExpression(obj)) return;
    for (const prop of [...obj.properties].reverse()) {
      if (ts.isSpreadAssignment(prop)) return prop;
      if (prop.name?.text===key) return prop.initializer??prop.name;
    }
  }
  let config=unwrap(sf.statements.find(ts.isExportAssignment)?.expression);
  if (config && ts.isCallExpression(config) && config.expression.getText(sf)==="defineConfig")
    config=unwrap(config.arguments[0]);
  if (config && (ts.isArrowFunction(config)||ts.isFunctionExpression(config))) {
    const body=config.body;
    const last=ts.isBlock(body)?body.statements.at(-1):undefined;
    config=unwrap(ts.isBlock(body)?(last && ts.isReturnStatement(last)?last.expression:undefined):body);
  }
  if (!config || !ts.isObjectLiteralExpression(config)) {
    report("config or root");
    return {aliases,publicDir:false};
  }
  function local(node) {
    const value=path(node);
    if (!value || /^(?:\/|[a-z]+:|\\)/i.test(value)) return;
    declarations.add(unwrap(node).getStart(sf));
    const p=posix.normalize(value).replace(/\/$/,"");
    if (p!==".." && !p.startsWith("../")) return p;
  }
  const rootField=field(config,"root");
  const root=rootField?local(rootField):".";
  if(!root){report("config or root");return {aliases,publicDir:false};}
  const publicField=field(config,"publicDir");
  const pub=unwrap(publicField);
  const publicDir=pub?.kind===ts.SyntaxKind.FalseKeyword?false:local(pub);
  if (publicField && publicDir===undefined) report("publicDir");
  const buildField=field(config,"build");
  const build=unwrap(buildField);
  const output=field(build,"outDir");
  const outDir=buildField && (!build || !ts.isObjectLiteralExpression(build) || unwrap(field(build,"write"))?.kind===ts.SyntaxKind.FalseKeyword)
    ? false : output ? local(output)??false : "dist";
  const resolve=unwrap(field(config,"resolve"));
  const alias=unwrap(field(resolve,"alias"));
  if (resolve && !ts.isObjectLiteralExpression(resolve)) report("resolve");
  if (alias) {
    const pairs=ts.isObjectLiteralExpression(alias)
      ? alias.properties.map(p=>[p.name?.text,p.initializer])
      : ts.isArrayLiteralExpression(alias)
        ? alias.elements.map(p=>[field(p,"find")?.text,field(p,"replacement")]) : [];
    if (!pairs.length && !ts.isObjectLiteralExpression(alias) && !ts.isArrayLiteralExpression(alias)) report("alias");
    for (const [key,node] of pairs) {
      const target=local(node);
      if (!key || !target || key.startsWith("/")) report("alias");
      else aliases.set(key,target);
    }
  }
  // A public directory may be staged at build time. Track the copy as a
  // mapping only: actual consumers still need to reference each asset.
  const copies=[];
  function visit(node) {
    if (ts.isFunctionLike(node) && node.body && !(node.body.pos<=config.pos && config.end<=node.body.end)) return;
    if (ts.isCallExpression(node) && node.expression.getText(sf)==="cpSync") {
      const [src,dest,options]=node.arguments;
      if (field(options,"recursive")?.kind===ts.SyntaxKind.TrueKeyword && local(dest)===publicDir) {
        const source=local(src);
        if (source) copies.push({source,line:sf.getLineAndCharacterOfPosition(node.getStart(sf)).line+1});
      }
    }
    ts.forEachChild(node,visit);
  }
  if (publicDir) visit(sf);
  return {file,root,aliases,declarations,copies,outDir,publicDir:publicField?(publicDir?posix.join(root,publicDir):false):posix.join(root,"public")};
}

export function aliasTarget(aliases,spec) {
  for (const [key,target] of aliases) {
    if (spec===key || spec.startsWith(key+"/")) return posix.join(target,spec.slice(key.length));
  }
}

// A static build script can explain a read without proving that a file exists.
export function viteBuild(pkg,vite) {
  const outDir=vite.file?vite.outDir:"dist";
  if (!outDir || outDir===".") return;
  for (const [script,command] of Object.entries(pkg?.scripts??{})) {
    if (typeof command!=="string") continue;
    const first=command.split("&&")[0].trim();
    if (/^vite\s+build(?:\s+--base\s+\S+)?$/.test(first))
      return {file:"package.json",script,outDir};
  }
}

export function browserFallbacks(pages,used,files,publicDir) {
  const results=[];
  if (!publicDir) return results;
  for (const [rel,name] of [["icon","favicon.ico"],["apple-touch-icon","apple-touch-icon.png"]]) {
    const file=posix.join(publicDir,name);
    if (!files.has(file) || used.has(file)) continue;
    for (const [html,links] of pages) {
      if (!used.has(html) || links.has(rel)) continue;
      results.push({file,url:"/"+name,publicDir,html,trace:used.get(html),reason:"possible browser fallback"});
      break;
    }
  }
  return results;
}
