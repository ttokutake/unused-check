import ts from "typescript";

const fsModules=["fs","node:fs","fs/promises","node:fs/promises"];
function imported(id,paths,name,modules) {
  if (!ts.isIdentifier(id)) return false;
  const d=paths.declaration(id);
  return d && ts.isImportSpecifier(d) && (d.propertyName??d.name).text===name &&
    modules.includes(ts.findAncestor(d,ts.isImportDeclaration)?.moduleSpecifier.text);
}

// A single unknown filename component. Keep the literal directory and suffix
// on both sides, including when a local constant supplies the inner template.
function pattern(arg,paths,depth=0) {
  if (depth>6) return;
  const n=paths.unwrap(arg);
  if (!n || !ts.isTemplateExpression(n) || n.templateSpans.length!==1) return;
  const span=n.templateSpans[0], inner=pattern(span.expression,paths,depth+1);
  const prefix=n.head.text+(inner?.prefix??"");
  const suffix=(inner?.suffix??"")+span.literal.text;
  if (/[\\/]/.test(suffix) || /^(?:\/|[a-z]+:)|\\|(?:^|\/)\.\.(?:\/|$)/i.test(prefix)) return;
  return {prefix,suffix};
}

function sameBinding(a,b,paths) {
  if (ts.isIdentifier(a) && ts.isIdentifier(b)) {
    const d=paths.declaration(a);
    return d && d===paths.declaration(b) && ts.isVariableDeclaration(d) && !!(d.parent.flags & ts.NodeFlags.Const);
  }
  if (!ts.isTemplateExpression(a) || !ts.isTemplateExpression(b) ||
      a.head.text!==b.head.text || a.templateSpans.length!==1 || b.templateSpans.length!==1) return false;
  const x=a.templateSpans[0], y=b.templateSpans[0];
  return x.literal.text===y.literal.text && ts.isIdentifier(x.expression) && sameBinding(x.expression,y.expression,paths);
}

function guard(call,paths) {
  for (let child=call;child.parent;child=child.parent) {
    const parent=child.parent;
    if (ts.isFunctionLike(parent)) break;
    const test=ts.isIfStatement(parent) && child===parent.thenStatement ? parent.expression :
      ts.isConditionalExpression(parent) && child===parent.whenTrue ? parent.condition : undefined;
    if (test && ts.isCallExpression(test) && test.arguments.length===1 &&
        imported(test.expression,paths,"existsSync",["node:fs","fs"]) &&
        sameBinding(call.arguments[0],test.arguments[0],paths)) return test;
  }
}

// Only follow a local factory's final shorthand return. The caller can still
// mutate the result, so this is a possible origin, never proof of file usage.
function returnedField(id,paths) {
  const d=paths.declaration(id);
  if (!d || !ts.isBindingElement(d) || !ts.isObjectBindingPattern(d.parent) ||
      d.initializer || d.dotDotDotToken || !ts.isVariableDeclaration(d.parent.parent) ||
      !(d.parent.parent.parent.flags & ts.NodeFlags.Const)) return;
  const factory=paths.unwrap(d.parent.parent.initializer);
  if (!factory || !ts.isCallExpression(factory) || !ts.isIdentifier(factory.expression)) return;
  const fn=paths.declaration(factory.expression);
  if (!fn || !ts.isFunctionDeclaration(fn) || fn.asteriskToken || fn.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword)) return;
  const last=fn.body?.statements.at(-1);
  if (!last || !ts.isReturnStatement(last) || !last.expression || !ts.isObjectLiteralExpression(last.expression)) return;
  const props=last.expression.properties;
  if (!props.every(ts.isShorthandPropertyAssignment)) return;
  const matches=props.filter(p=>p.name.text===(d.propertyName??d.name).text);
  if (matches.length===1) return matches[0].name;
}

function directoryOrigin(node,paths,githubActions,depth=0) {
  if (!node || depth>6) return;
  const n=paths.unwrap(node);
  if (!n) return;
  if (ts.isIdentifier(n)) return directoryOrigin(returnedField(n,paths),paths,githubActions,depth+1);
  if (githubActions && ts.isPropertyAccessExpression(n) && n.name.text==="RUNNER_TEMP" &&
      ts.isPropertyAccessExpression(n.expression) && n.expression.name.text==="env" &&
      ts.isIdentifier(n.expression.expression) && n.expression.expression.text==="process" &&
      !paths.declaration(n.expression.expression)) return {kind:"RUNNER_TEMP",node:n};
  if (!ts.isCallExpression(n)) return;
  if (imported(n.expression,paths,"mkdtempSync",["fs","node:fs"])) return {kind:"mkdtempSync",node:n};
  if (imported(n.expression,paths,"join",["path","node:path"])) return directoryOrigin(n.arguments[0],paths,githubActions,depth+1);
}

function playwrightOrigin(value,paths) {
  const awaited=ts.isAwaitExpression(value);
  const call=awaited?value.expression:value;
  if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return;
  const {name,expression}=call.expression;
  let param=ts.isIdentifier(expression) && paths.declaration(expression);
  if (name.text==="path" && awaited && !call.arguments.length) {
    const file=paths.unwrap(expression);
    if (!file || !ts.isAwaitExpression(file)) return;
    const event=paths.unwrap(file.expression);
    if (!event || !ts.isCallExpression(event) || !ts.isPropertyAccessExpression(event.expression) ||
        event.expression.name.text!=="waitForEvent" || !ts.isIdentifier(event.expression.expression) ||
        !event.arguments[0] || !ts.isStringLiteralLike(event.arguments[0]) || event.arguments[0].text!=="download") return;
    const page=paths.declaration(event.expression.expression);
    if (!page || !ts.isBindingElement(page) || (page.propertyName??page.name).text!=="page" ||
        !ts.isObjectBindingPattern(page.parent)) return;
    param=page.parent.parent;
  } else if (name.text!=="outputPath") return;
  if (!param || !ts.isParameter(param) || !ts.isArrowFunction(param.parent)) return;
  const fn=param.parent, test=fn.parent;
  if (fn.parameters[name.text==="path"?0:1]===param && ts.isCallExpression(test) &&
      test.arguments.at(-1)===fn && imported(test.expression,paths,"test",["@playwright/test"]))
    return {kind:name.text==="path"?"Playwright download":"Playwright outputPath",node:fn};
}

// Match only a known environment field. Never look up its runtime value.
function environmentField(node,paths) {
  let n=paths.unwrap(node);
  if (!n) return;
  let key,base;
  if (ts.isPropertyAccessExpression(n)) {
    key=n.name.text;
    base=n.expression;
  } else if (ts.isIdentifier(n)) {
    const d=paths.declaration(n);
    if (!d || !ts.isBindingElement(d) || d.initializer || d.dotDotDotToken ||
        !ts.isObjectBindingPattern(d.parent) || !ts.isVariableDeclaration(d.parent.parent) ||
        !(d.parent.parent.parent.flags & ts.NodeFlags.Const)) return;
    base=d.parent.parent.initializer;
    key=(d.propertyName??d.name).text;
    n=d;
  }
  if (!base || !["GITHUB_EVENT_PATH","RUNNER_TEMP"].includes(key)) return;
  if (ts.isPropertyAccessExpression(base) && base.name.text==="env" &&
      ts.isIdentifier(base.expression) && base.expression.text==="process" && !paths.declaration(base.expression))
    return {kind:key,node:n};
  if (key==="RUNNER_TEMP" && ts.isIdentifier(base)){
    const param=paths.declaration(base);
    if (param && ts.isParameter(param)) return {kind:"RUNNER_TEMP parameter",node:n};
  }
}

function joinBase(value,paths) {
  if (value && ts.isCallExpression(value) && imported(value.expression,paths,"join",["path","node:path"]))
    return paths.unwrap(value.arguments[0]);
}

function callerOrigins(value,paths,lineOf) {
  const base=joinBase(value,paths);
  if (!base || !ts.isIdentifier(base)) return [];
  const param=paths.declaration(base);
  if (!param || !ts.isParameter(param) || param.dotDotDotToken || !ts.isFunctionDeclaration(param.parent)) return [];
  const fn=param.parent, index=fn.parameters.indexOf(param), results=[];
  function visit(n) {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text===fn.name?.text &&
        paths.declaration(n.expression)===fn && !n.arguments.some(ts.isSpreadElement)) {
      const dir=joinBase(paths.unwrap(n.arguments[index]),paths);
      const source=dir && environmentField(dir,paths);
      if (source?.kind.startsWith("RUNNER_TEMP"))
        results.push({kind:source.kind,line:lineOf(source.node),callLine:lineOf(n)});
    }
    ts.forEachChild(n,visit);
  }
  visit(fn.getSourceFile());
  return results;
}

// Literal arguments remain relative to the process cwd, which can change.
// Record call sites without adding graph edges to similarly named source files.
function literalArguments(value,paths,lineOf) {
  if (!ts.isIdentifier(value)) return [];
  const param=paths.declaration(value);
  if (!param || !ts.isParameter(param) || param.dotDotDotToken || !ts.isArrowFunction(param.parent)) return [];
  const fn=param.parent, binding=fn.parent;
  if (!ts.isVariableDeclaration(binding) || !ts.isIdentifier(binding.name) ||
      !(binding.parent.flags & ts.NodeFlags.Const)) return [];
  const index=fn.parameters.indexOf(param), results=[];
  function visit(n) {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text===binding.name.text &&
        paths.declaration(n.expression)===binding && !n.arguments.some(ts.isSpreadElement)) {
      const arg=n.arguments[index];
      if (arg && ts.isStringLiteralLike(arg) && /^(?!\/)[\w./-]+\.[a-z0-9]+$/i.test(arg.text))
        results.push({line:lineOf(n),argument:arg.text});
    }
    ts.forEachChild(n,visit);
  }
  visit(fn.getSourceFile());
  return results;
}

export function runtimeReads(githubActions) {
  const writers=[], readers=[];
  function record(call,paths,file,lineOf,detail) {
    const name=call.expression.text;
    if (!imported(call.expression,paths,name,fsModules) || (!detail && call.arguments.length<2)) return;
    const arg=call.arguments[0], shape=pattern(arg,paths);
    if (shape?.prefix.includes("/") && shape.suffix) {
      if (detail) readers.push({detail,shape});
      else writers.push({file,line:lineOf(call),operation:name,shape});
    }
    if (!detail) return;
    const check=guard(call,paths);
    if (check) detail.existsSyncLine=lineOf(check);
    const value=paths.unwrap(arg);
    if (!value) return;
    const origin=directoryOrigin(value,paths,githubActions)??playwrightOrigin(value,paths)??(githubActions?environmentField(value,paths):undefined);
    if (!origin && ts.isIdentifier(value)) {
      const args=literalArguments(value,paths,lineOf);
      if (args.length) detail.possibleArguments=args;
    }
    if (!origin && githubActions) {
      const callers=callerOrigins(value,paths,lineOf);
      if (callers.length) detail.possibleCallers=callers;
    }
    if (origin) detail.runtimeOrigin={kind:origin.kind,line:lineOf(origin.node)};
  }
  function connect(used) {
    for (const {detail,shape} of readers) {
      const matches=writers.filter(({file,shape:w})=>used.has(file) &&
        shape.prefix.lastIndexOf("/")===w.prefix.lastIndexOf("/") &&
        (shape.prefix.startsWith(w.prefix)||w.prefix.startsWith(shape.prefix)) &&
        (shape.suffix.endsWith(w.suffix)||w.suffix.endsWith(shape.suffix)));
      if (matches.length) detail.possibleWriters=matches;
    }
  }
  return {record,connect};
}
