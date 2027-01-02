// CLI の各モードで試験が参照する JSON 項目。値の正否は実際の出力を使って検証する。
type Inputs=Record<string,string|Uint8Array>;
type AssetRef={file:string;line:number;kind:string};
type Finding={file:string;line:number|null;confidence:"high"|"review";category:string;detail:string;
  possibleReferences?:AssetRef[];binding?:Binding;usedLocally?:boolean;localUseLines?:number[]};
type Ignore={file:string;line:number;category:string;target:string;reason:string;review:boolean;matches:number};
type Output={file:string;specifier:string;output:string;writer:string;importLine?:number;buildStep?:number;status?:string;templateExport?:string;namedImportsMatch?:boolean};
type Report={scope?:string;schemaVersion:number;errors:number;findings:Finding[];ignores:Ignore[];possibleOutputs:Output[];
  referenceEvidence?:AssetRef[];gitIgnoredImports?:{file:string;specifier:string}[];cssDeferred?:Style[]};
type Style={file:string;line:number;name:string;kind:string;status:string;sources:{file:string;via?:string;line:number}[]};
type Imports={unusedDependencyCandidates:Record<string,string[]>;withoutStaticImport:Record<string,string[]>;
  optionalPeerDependencies:string[];unlisted:string[];subpaths:string[];unresolved:[string,string][];evidence:[string,string,string][]};
type Issue={file:string;name:string;owner?:string};
type Binding={name:string;kind:string;reason:string;scope:string;status:string;line:number;hasInitializer?:boolean;from?:string;selfReferences:number};
type Classification={name:string;classification:string};
type Usage={
  entries:{file:string;writer?:string}[];
  exports:(Classification & {line:number;sources:unknown[];importRoles:string[];localUseLines?:number[]})[];
  dependencies:(Classification & {group:string})[];
};
type Result={
  cssCandidates?:Style[];cssDeferred?:Style[];cssIgnores?:Ignore[];
  localCandidates?:(Binding & {detail:string})[];localIgnores?:Ignore[];
  untrackedReads:{file:string;line:number;target:string}[];
  unused:string[];roots:Record<string,string>;edges:[string,string,string][];
  unresolved:[string,number,string][];suppressed:[string,number,string][];diagnostics:string[];
  staticImports:Imports;workspaceImports:Record<string,Imports>;possibleOutputs:Output[];
  modules:{cycles:string[][];issues:Record<string,Issue[]> & {duplicates?:{file:string;names:string[]}[]}};catalogs:{catalog:string[];catalogReferences:string[]};
  possibleReferences?:Record<string,AssetRef[]>};
type Edit={name:string;line:number;byte:number;remove:string};
type Change={file:string;action:string;reason?:string;edits?:Edit[];entry?:string;class?:string;localUseLines?:number[]};
type RunCheck={
  (expected:number,flag:"--ci"|"--files",...args:string[]):Report;
  (expected:number,flag:"--preview"|"--autofix"): {applied:boolean;changes:Change[]};
  (expected:number,flag:`--preview-exports=${string}`|`--fix-exports=${string}`):{applied:boolean;edits:Edit[]};
  (expected:number,flag:"--css",...args:string[]):Result & {css:{definitions:Style[];classTokens:Style[];incomplete?:string[]}};
  (expected:number,flag:"--usage"):Result & {usage:Usage};
  (expected:number,flag:"--locals",...args:string[]):Result & {locals:Binding[]};
  (expected:number,...args:("--no-actions"|"--no-cloudflare"|`--condition=${string}`|"--verify-outputs"|"--strict-dynamic")[]):Result;
};
export type {Inputs,Report,Result,RunCheck};
