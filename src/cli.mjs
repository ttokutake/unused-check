#!/usr/bin/env node
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { analyze } from "./graph.mjs";
import { analyzeImports } from "./js-analysis.mjs";
import { analyzeExports } from "./export-analysis.mjs";
import { analyzeDependencies } from "./dependency-analysis.mjs";
import { analyzeMembers } from "./member-analysis.mjs";
const args=process.argv.slice(2), root=process.cwd();
try {
  const configFile=resolve(root,".unused-check.json");
  const config=existsSync(configFile)?JSON.parse(readFileSync(configFile,"utf8")):{};
  const result=analyze(root,config);
  const modules=analyzeImports(root,result);
  console.log(JSON.stringify({assets:result, modules, exports:analyzeExports(root,result), dependencies:analyzeDependencies(root,result,modules), members:analyzeMembers(root,result)},null,2));
  // Intentionally opt-in until real repository qualification is complete.
  if(args.includes("--strict-assets")&&(result.unusedSuspects.length||result.diagnostics.length))process.exitCode=1;
  if(args.includes("--strict-dynamic")&&result.unresolved.length)process.exitCode=1;
}catch(e){console.error(e.message);process.exitCode=2;}
