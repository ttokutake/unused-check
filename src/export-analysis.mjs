import { readFileSync, realpathSync } from "node:fs";
import { resolve, relative, sep, posix, isAbsolute } from "node:path";
import ts from "typescript";
import {trackedHost} from "./js-analysis.mjs";
import {staticPaths} from "./static-paths.mjs";

const script = /\.[cm]?[jt]sx?$/i;
const str = node => node && ts.isStringLiteralLike(node) ? node.text : null;
const flag = (node, kind) => node.modifiers?.some(m => m.kind === kind);
const key = (path, name) => JSON.stringify([path, name]);

// Independent ESM export graph. Import declarations establish consumption;
// dynamically acquired namespaces conservatively consume all exports.
export function analyzeExports(root, graph) {
  root = realpathSync(root);
  const known = new Set(Object.keys(graph.used).filter(p => script.test(p)));
  const tracked=trackedHost(root,graph);
  const opaqueNamespaces=new Map(), duplicateAliases=[];
  const tables = new Map(), stars = [], uses = [], duplicates = [], unknown = [], runtimeClassNames=new Map();
  const pathName = p => relative(root,p).split(sep).join("/");
  const options = {module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Bundler,allowJs:true};
  const config = ts.findConfigFile(root,ts.sys.fileExists,"tsconfig.json");
  if(config && pathName(config)==="tsconfig.json"){
    const r=ts.readConfigFile(config,ts.sys.readFile);
    if(!r.error)Object.assign(options,ts.parseJsonConfigFileContent(r.config,ts.sys,root).options);
  }
  function target(file,spec) {
    if(!spec)return null;
    const mapped=graph.localModules?.[file]?.[spec];
    if(mapped)return mapped.find(p=>known.has(p));
    const found=ts.resolveModuleName(spec,resolve(root,file),options,spec.startsWith(".")?tracked:ts.sys).resolvedModule;
    if(found){const p=pathName(found.resolvedFileName);if(!isAbsolute(p)&&known.has(p))return p;}
    if(!spec.startsWith("."))return null;
    const base=posix.normalize(posix.join(posix.dirname(file),spec));
    for(const p of [base,base.replace(/\.js$/,".ts"),...[".ts",".tsx",".js",".jsx",".mjs",".mts",".cjs",".cts"].flatMap(e=>[base+e,base+"/index"+e])])if(known.has(p))return p;
    return null;
  }
  for(const file of [...known].sort()){
    const sf=ts.createSourceFile(file,readFileSync(resolve(root,file),"utf8"),ts.ScriptTarget.Latest,true);
    const directNames=new Set(), opaque=[];
    const table=new Map();tables.set(file,table);
    const bindingsInFile=staticPaths(sf);
    for(const binding of graph.runtimeBindings??[]){
      if(binding.entry!==file)continue;
      if(sf.statements.some(n=>ts.isClassDeclaration(n) && n.name?.text===binding.name &&
          flag(n,ts.SyntaxKind.ExportKeyword) && !flag(n,ts.SyntaxKind.DefaultKeyword)))
        uses.push([file,binding.name]);
    }
    const loc=n=>sf.getLineAndCharacterOfPosition(n.getStart(sf)).line+1;
    function add(name,n,{typeOnly=false,link=null,local=null}={}){
      if(local===name && !ts.isExportSpecifier(n))directNames.add(name);
      const value={file,name,line:loc(n),typeOnly,link,local};
      if(table.has(name)){const previous=table.get(name);duplicates.push({file,name,lines:[previous.line,value.line]});}
      else table.set(name,value);
    }
    const bindings=(n,cb)=>{
      if(ts.isIdentifier(n))cb(n.text,n);
      else for(const e of n.elements??[])if(ts.isBindingElement(e))bindings(e.name,cb);
    };
    const imports=new Map(), namespaces=new Map(), namespaceUses=new Map();
    for(const n of sf.statements){
      if(ts.isImportDeclaration(n)){
        const to=target(file,str(n.moduleSpecifier));
        if(!to)continue;
        const c=n.importClause;if(!c)continue;
        if(c.name){uses.push([to,"default"]);imports.set(c.name.text,[to,"default"]);}
        const b=c.namedBindings;
        if(b&&ts.isNamedImports(b))for(const e of b.elements){
          const name=e.propertyName?.text??e.name.text;uses.push([to,name]);imports.set(e.name.text,[to,name]);
        }
        else if(b&&ts.isNamespaceImport(b)){
          imports.set(b.name.text,[to,"*"]);
          namespaces.set(b.name.text,to);
          namespaceUses.set(b.name.text,new Set());
        }
      }
    }
    for(const n of sf.statements){
      if(ts.isExportDeclaration(n)){
        const to=target(file,str(n.moduleSpecifier));
        const c=n.exportClause;
        if(!c&&to){stars.push({from:file,to,line:loc(n),typeOnly:!!n.isTypeOnly});continue;}
        if(c&&ts.isNamespaceExport(c)){add(c.name.text,n,{link:to?[to,"*"]:null,typeOnly:!!n.isTypeOnly});continue;}
        if(c&&ts.isNamedExports(c))for(const e of c.elements){
          const original=e.propertyName?.text??e.name.text;
          add(e.name.text,e,{typeOnly:!!n.isTypeOnly||!!e.isTypeOnly,link:to?[to,original]:imports.get(original)??null,local:to?null:original});
        }
        continue;
      }
      if(ts.isExportAssignment(n)){add("default",n,{local:ts.isIdentifier(n.expression)?n.expression.text:null});continue;}
      if(!flag(n,ts.SyntaxKind.ExportKeyword))continue;
      const typeOnly=ts.isTypeAliasDeclaration(n)||ts.isInterfaceDeclaration(n);
      if(flag(n,ts.SyntaxKind.DefaultKeyword)){add("default",n,{local:n.name?.text??null,typeOnly});continue;}
      if(ts.isFunctionDeclaration(n) && !n.body && sf.statements.some(x=>ts.isFunctionDeclaration(x) && x.body && x.name?.text===n.name?.text))continue;
      if(ts.isVariableStatement(n)){
        for(const d of n.declarationList.declarations)bindings(d.name,(name,node)=>add(name,node,{local:name}));
      } else if(n.name&&ts.isIdentifier(n.name)) add(n.name.text,n,{local:n.name.text,typeOnly});
    }
    const defaultExport=sf.statements.find(n=>ts.isExportAssignment(n) && !n.isExportEquals);
    if(defaultExport && ts.isIdentifier(defaultExport.expression)){
      const name=defaultExport.expression.text;
      if(directNames.has(name))duplicateAliases.push({file,names:[name,"default"],lines:[table.get(name).line,loc(defaultExport)]});
    }
    function visit(n){
      // A local caller needs the function, even if no importer needs its export.
      if(ts.isCallExpression(n) && ts.isIdentifier(n.expression) && table.has(n.expression.text)){
        const item=table.get(n.expression.text);
        const decl=bindingsInFile.declaration(n.expression);
        if(decl && ts.isFunctionDeclaration(decl) && decl.parent===sf && flag(decl,ts.SyntaxKind.ExportKeyword) &&
           !ts.findAncestor(n,parent=>parent===decl)){
          (item.localCallLines??=[]).push(loc(n));
        }
      }
      if(ts.isIdentifier(n)&&namespaces.has(n.text)&&!ts.isNamespaceImport(n.parent) &&
          bindingsInFile.declaration(n)?.kind===ts.SyntaxKind.NamespaceImport){
        const parent=n.parent;
        const set=namespaceUses.get(n.text);
        if(ts.isPropertyAccessExpression(parent)&&parent.expression===n)set.add(parent.name.text);
        else if(ts.isElementAccessExpression(parent)&&parent.expression===n&&str(parent.argumentExpression)!==null)set.add(str(parent.argumentExpression));
        else if(ts.isQualifiedName(parent)&&parent.left===n)set.add(parent.right.text);
        else if(ts.isCallExpression(parent) && parent.arguments.includes(n)){
          opaque.push({file,line:loc(n),namespace:n.text});
        }else set.add("*");
      }
      if(ts.isPropertyAssignment(n)&&n.name.getText(sf).replace(/^["']|["']$/g,"")==="className"&&str(n.initializer)){
        const name=str(n.initializer),refs=runtimeClassNames.get(name)??[];
        refs.push({file,line:loc(n),reason:"runtime class name"});runtimeClassNames.set(name,refs);
      }
      if(ts.isCallExpression(n)&&(n.expression.kind===ts.SyntaxKind.ImportKeyword||n.expression.getText(sf)==="require")){
        const spec=str(bindingsInFile.unwrap(n.arguments[0]));const to=target(file,spec);
        if(to)uses.push([to,"*"]);else if(spec===null)unknown.push({file,line:loc(n),reason:"dynamic module consumption"});
      }
      if(ts.isImportTypeNode(n)&&ts.isLiteralTypeNode(n.argument)){
        const to=target(file,str(n.argument.literal));
        if(to)uses.push([to,n.qualifier&&ts.isIdentifier(n.qualifier)?n.qualifier.text:"*"]);
      }
      ts.forEachChild(n,visit);
    }
    visit(sf);
    for(const ref of opaque){
      if(namespaceUses.get(ref.namespace).size)continue;
      const to=namespaces.get(ref.namespace), refs=opaqueNamespaces.get(to)??[];
      refs.push(ref);
      opaqueNamespaces.set(to,refs);
    }
    for(const [name,to] of namespaces)for(const member of namespaceUses.get(name))uses.push([to,member]);
    // Vite, Wrangler, published entry APIs, and explicitly ignored/manual
    // entries may have consumers outside the static ESM graph.
    const proof=graph.used[file];
    if(/^playwright\.config\.[cm]?[jt]s$/.test(file)&&proof?.some(p=>p.why==="Playwright config"))uses.push([file,"default"]);
    if((proof?.length===1 && /manual|ignored|explicit entry|standard project entry/i.test(proof[0].why))||
       /Wrangler main|generated entry import|package entry|package binary/i.test(proof?.at(-1)?.why))uses.push([file,"*"]);
  }
  // Expand star re-exports until the finite graph reaches a fixed point.
  for(let changed=true;changed;){
    changed=false;
    for(const {from,to,line,typeOnly} of stars){
      const out=tables.get(from),input=tables.get(to);
      if(!out||!input)continue;
      for(const [name,item] of input)if(name!=="default"&&!out.has(name)){
        out.set(name,{file:from,name,line,typeOnly:typeOnly||item.typeOnly,link:[to,name],local:null});changed=true;
      }
    }
  }
  const seen=new Set();
  for(let i=0;i<uses.length;i++){
    const [file,name]=uses[i],k=key(file,name);
    if(seen.has(k))continue;seen.add(k);
    if(name==="*"){for(const e of tables.get(file)?.keys()??[])uses.push([file,e]);continue;}
    const record=tables.get(file)?.get(name);
    if(record?.link)uses.push(record.link);
  }
  const unusedExports=[],unusedTypes=[],nsExports=[],nsTypes=[],sameSymbolAliases=[];
  for(const [file,table] of tables){
    const group=new Map();
    for(const record of table.values()){
      if(record.local){const list=group.get(record.local)??[];list.push(record.name);group.set(record.local,list);}
      if(seen.has(key(file,record.name)))continue;
      const {name,line,typeOnly}=record;
      // A whole-object argument may be inspected by the callee. Keep these
      // candidates separate from ordinary unused exports and unknown key reads.
      const refs=opaqueNamespaces.get(file);
      if(refs){
        (typeOnly?nsTypes:nsExports).push({file,name,line,refs});
        continue;
      }
      const possibleRuntimeConsumers=runtimeClassNames.get(name);
      (typeOnly?unusedTypes:unusedExports).push({file,name,line,...(record.localCallLines?{localCallLines:record.localCallLines}:{}),...(possibleRuntimeConsumers?{possibleRuntimeConsumers}:{})});
    }
    for(const [symbol,names] of group)if(names.length>1)sameSymbolAliases.push({file,symbol,names});
  }
  return {unusedExports,unusedTypes,nsExports,nsTypes,duplicateAliases,duplicateExports:duplicates,sameSymbolAliases,unknown,coverage:"ESM declarations, named/default imports, re-export propagation, static namespace members and conservative namespace escape/dynamic import consumption; member-level and external package entry analysis pending"};
}
