import ts from "typescript";

// Evaluate one literal row at a time so conditional suffixes stay correlated
// with the row. No property access on runtime objects and no target execution.
function value(node, env, paths, budget) {
  if (!node || --budget.left<0) return;
  if (ts.isIdentifier(node) && env.has(paths.declaration(node))) return env.get(paths.declaration(node));
  const n=paths.unwrap(node);
  if (!n) return;
  if (ts.isStringLiteralLike(n)) return n.text;
  if (ts.isIdentifier(n)) return env.get(paths.declaration(n));
  if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression)) {
    const row=env.get(paths.declaration(n.expression));
    if (row instanceof Map) return row.get(n.name.text);
  }
  if (ts.isBinaryExpression(n)) {
    const a=value(n.left,env,paths,budget), b=value(n.right,env,paths,budget);
    if (typeof a!=="string" || typeof b!=="string") return;
    if (n.operatorToken.kind===ts.SyntaxKind.EqualsEqualsEqualsToken) return a===b;
    if (n.operatorToken.kind===ts.SyntaxKind.PlusToken) return a+b;
  }
  if (ts.isConditionalExpression(n)) {
    const test=value(n.condition,env,paths,budget);
    if (typeof test==="boolean") return value(test?n.whenTrue:n.whenFalse,env,paths,budget);
  }
  if (ts.isTemplateExpression(n)) {
    let text=n.head.text;
    for (const part of n.templateSpans) {
      const v=value(part.expression,env,paths,budget);
      if (typeof v!=="string") return;
      text+=v+part.literal.text;
    }
    return text;
  }
}

function loopReads(loop,paths) {
  const list=loop.initializer;
  if (!ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const) || list.declarations.length!==1) return [];
  const binding=list.declarations[0];
  let array=loop.expression;
  while (ts.isAsExpression(array) || ts.isParenthesizedExpression(array)) array=array.expression;
  if (!ts.isArrayLiteralExpression(array) || array.elements.length>128) return [];
  const inputs=[];
  for (const row of array.elements) {
    const env=new Map();
    if (ts.isIdentifier(binding.name)) {
      // An unknown spread keeps the read unresolved even when other rows match.
      if (ts.isStringLiteralLike(row)) env.set(binding,row.text);
    } else if (ts.isArrayBindingPattern(binding.name) && ts.isArrayLiteralExpression(row)) {
      if (row.elements.some(ts.isSpreadElement)) return [];
      for (const [i,part] of binding.name.elements.entries()) {
        if (ts.isOmittedExpression(part)) continue;
        if (!ts.isIdentifier(part.name) || part.initializer || part.dotDotDotToken) return [];
        const cell=row.elements[i];
        if (cell && ts.isStringLiteralLike(cell)) env.set(part,cell.text);
      }
    } else return [];
    inputs.push(env);
  }
  return scanReads(loop.statement,inputs,paths);
}

export function finiteReads(call,paths) {
  if (ts.isForOfStatement(call)) return loopReads(call,paths);
  const access=call.expression, callback=call.arguments[0];
  if (!ts.isPropertyAccessExpression(access) || access.name.text!=="map" ||
      !ts.isArrayLiteralExpression(access.expression) || !callback || !ts.isArrowFunction(callback)) return [];
  const rows=access.expression.elements, param=callback.parameters[0];
  if (!param || !ts.isIdentifier(param.name) || rows.length>128 || !rows.length) return [];
  const inputs=[];
  for (const row of rows) {
    if (!ts.isObjectLiteralExpression(row)) return [];
    const fields=new Map();
    for (const p of row.properties) {
      if (!ts.isPropertyAssignment(p) || !p.name.text || !ts.isStringLiteralLike(p.initializer)) return [];
      fields.set(p.name.text,p.initializer.text);
    }
    inputs.push(new Map([[param,fields]]));
  }
  return scanReads(callback.body,inputs,paths);
}

function scanReads(body,inputs,paths) {
  const reads=[];
  let remaining=50000;
  function scan(node,env,via) {
    if (--remaining<0) return;
    if (ts.isFunctionLike(node) || ts.isIfStatement(node) || ts.isConditionalExpression(node) ||
        ts.isIterationStatement(node,false) || ts.isSwitchStatement(node)) return;
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken,
      ts.SyntaxKind.BarBarToken,ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) return;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.arguments.length) {
      const name=node.expression.text;
      const argument=value(node.arguments[0],env,paths,{left:64});
      if (typeof argument==="string") {
        if (["readFileSync","readFile","copyFileSync"].includes(name)) {
          const d=paths.declaration(node.expression);
          const source=d && ts.findAncestor(d,ts.isImportDeclaration);
          if (!d || (source && ["fs","node:fs","fs/promises","node:fs/promises"].includes(source.moduleSpecifier.text)))
            reads.push({call:node,via,target:argument,rowCount:inputs.length});
        } else if (!via) {
          const fn=paths.declaration(node.expression);
          if (fn && ts.isFunctionDeclaration(fn) && fn.body && fn.parameters.length===1 &&
              ts.isIdentifier(fn.parameters[0].name)) {
            scan(fn.body,new Map([[fn.parameters[0],argument]]),node);
          }
        }
      }
    }
    ts.forEachChild(node,child=>scan(child,env,via));
  }
  for (const env of inputs) scan(body,env);
  return remaining<0?[]:reads;
}
