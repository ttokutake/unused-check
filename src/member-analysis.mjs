import { readFileSync,realpathSync } from "node:fs";
import {resolve,relative,sep} from "node:path";
import ts from "typescript";

const sourcePattern=/\.[cm]?[jt]sx?$/i;
const exported=n=>n.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword);

// TypeScript's semantic symbols correctly distinguish shadowed local names,
// imported aliases and member references. No source module is executed.
export function analyzeMembers(root,graph){
  root=realpathSync(root);
  const files=Object.keys(graph.used).filter(p=>sourcePattern.test(p));
  const permitted=new Set(files.map(p=>resolve(root,p)));
  const options={target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Bundler,allowJs:true,noEmit:true,skipLibCheck:true,noLib:true,types:[]};
  const host=ts.createCompilerHost(options);
  // Limit reads to the known tracked source set. External dependency types
  // are intentionally not needed by this analyzer.
  host.fileExists=p=>permitted.has(resolve(p));
  host.readFile=p=>permitted.has(resolve(p))?readFileSync(p,"utf8"):undefined;
  host.directoryExists=p=>[...permitted].some(f=>f.startsWith(resolve(p)+sep));
  host.realpath=p=>resolve(p);
  host.getSourceFile=(p,lang)=>{const source=host.readFile(p);return source===undefined?undefined:ts.createSourceFile(p,source,lang,true);};
  host.resolveModuleNames=(names,containing)=>names.map(name=>{
    const file=relative(root,containing).split(sep).join("/");
    const targets=graph.localModules?.[file]?.[name];
    if(targets?.length===0)return;
    const mapped=targets?.find(p=>sourcePattern.test(p));
    if(mapped&&permitted.has(resolve(root,mapped))){
      const path=resolve(root,mapped);
      const extension=path.endsWith(".tsx")?ts.Extension.Tsx:path.endsWith(".jsx")?ts.Extension.Jsx:path.endsWith(".mjs")?ts.Extension.Mjs:path.endsWith(".mts")?ts.Extension.Mts:path.endsWith(".cjs")?ts.Extension.Cjs:path.endsWith(".cts")?ts.Extension.Cts:path.endsWith(".js")?ts.Extension.Js:ts.Extension.Ts;
      return {resolvedFileName:path,extension,isExternalLibraryImport:false};
    }
    return ts.resolveModuleName(name,containing,options,host).resolvedModule;
  });
  const program=ts.createProgram([...permitted],options,host),checker=program.getTypeChecker();
  const owners=new Map(),members=new Map(),used=new Set(),openOwners=new Set();
  const sym=node=>{let s=checker.getSymbolAtLocation(node);if(s&&(s.flags&ts.SymbolFlags.Alias))try{s=checker.getAliasedSymbol(s);}catch{}return s;};
  const fileOf=sf=>relative(root,sf.fileName).split(sep).join("/");
  for(const sf of program.getSourceFiles())for(const n of sf.statements){
    if(!exported(n))continue;
    if(ts.isEnumDeclaration(n)||ts.isModuleDeclaration(n)&&ts.isIdentifier(n.name)){
      const owner=sym(n.name);if(!owner)continue;
      const kind=ts.isEnumDeclaration(n)?"enum":"namespace";
      owners.set(owner,{file:fileOf(sf),name:n.name.text,kind});
      if(ts.isEnumDeclaration(n)){
        for(const member of n.members){
          const symbol=sym(member.name);if(symbol)members.set(symbol,{owner,node:member.name,name:member.name.getText(sf).replace(/^["']|["']$/g,""),line:sf.getLineAndCharacterOfPosition(member.name.getStart(sf)).line+1});
        }
      }else if(n.body&&ts.isModuleBlock(n.body)){
        for(const stmt of n.body.statements)if(exported(stmt)){
          const names=ts.isVariableStatement(stmt)?stmt.declarationList.declarations.map(d=>d.name):[stmt.name];
          for(const name of names)if(name&&ts.isIdentifier(name)){
            const symbol=sym(name);if(symbol)members.set(symbol,{owner,node:name,name:name.text,line:sf.getLineAndCharacterOfPosition(name.getStart(sf)).line+1});
          }
        }
      }
      const proof=graph.used[fileOf(sf)];
      if(/package entry|package binary|Wrangler main|manual|ignored/i.test(proof?.at(-1)?.why))openOwners.add(owner);
    }
  }
  function visit(n){
    if(ts.isIdentifier(n)||ts.isStringLiteralLike(n)){
      const s=sym(n);
      if(s){
        const m=members.get(s);
        if(m&&n!==m.node)used.add(s);
        if(owners.has(s)){
          const parent=n.parent;
          const declaration=parent?.name===n&&(ts.isEnumDeclaration(parent)||ts.isModuleDeclaration(parent));
          const staticAccess=(ts.isPropertyAccessExpression(parent)&&parent.expression===n)||(ts.isElementAccessExpression(parent)&&parent.expression===n&&ts.isStringLiteralLike(parent.argumentExpression))||(ts.isQualifiedName(parent)&&parent.left===n);
          const importOrExport=ts.isImportSpecifier(parent)||ts.isExportSpecifier(parent)||ts.isImportClause(parent)||ts.isNamespaceImport(parent);
          const typePosition=ts.isTypeReferenceNode(parent)&&parent.typeName===n;
          if(!declaration&&!staticAccess&&!importOrExport&&!typePosition)openOwners.add(s);
        }
      }
    }
    ts.forEachChild(n,visit);
  }
  for(const sf of program.getSourceFiles())visit(sf);
  const enumMembers=[],namespaceMembers=[];
  for(const [symbol,m] of members){
    if(used.has(symbol)||openOwners.has(m.owner))continue;
    const {file,name,kind}=owners.get(m.owner);
    (kind==="enum"?enumMembers:namespaceMembers).push({file,owner:name,name:m.name,line:m.line});
  }
  return {enumMembers,namespaceMembers,coverage:"semantic TypeScript symbols for top-level exported enum and namespace members; dynamic value consumption preserves all member exports"};
}
