import {posix} from "node:path";
import ts from "typescript";

// Bind one parsed file in memory. Never load project imports or run config code.
export function staticPaths(sf) {
  let checker;
  function declaration(id) {
    if (!checker) {
      const options={allowJs:true,noLib:true,noResolve:true};
      const host=ts.createCompilerHost(options);
      host.getSourceFile=name=>name===sf.fileName ? sf : undefined;
      checker=ts.createProgram([sf.fileName],options,host).getTypeChecker();
    }
    const symbol=ts.isShorthandPropertyAssignment(id.parent)
      ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id);
    return symbol?.declarations?.length===1 ? symbol.declarations[0] : undefined;
  }
  function unwrap(node,depth=0) {
    if (!node || depth>16) return undefined;
    if (ts.isParenthesizedExpression(node)||ts.isAsExpression(node)||ts.isSatisfiesExpression(node))
      return unwrap(node.expression,depth+1);
    if (ts.isIdentifier(node)) {
      const d=declaration(node);
      if (d && ts.isVariableDeclaration(d) && (d.parent.flags & ts.NodeFlags.Const) && d.getStart()<node.getStart())
        return unwrap(d.initializer,depth+1);
    }
    return node;
  }
  function path(node,depth=0,budget={left:128}) {
    if (depth>16 || --budget.left<0) return;
    const n=unwrap(node);
    if (!n) return;
    if (ts.isStringLiteralLike(n)) return n.text;
    if (ts.isIdentifier(n) && n.text==="__dirname" && !declaration(n)) return posix.dirname(sf.fileName);
    if (ts.isNewExpression(n) && n.expression.getText(sf)==="URL" && n.arguments?.[1]?.getText(sf)==="import.meta.url") {
      const rel=path(n.arguments[0],depth+1,budget);
      if (rel?.startsWith(".")) return posix.join(posix.dirname(sf.fileName),rel);
    }
    if (!ts.isCallExpression(n)) return;
    const name=n.expression.getText(sf);
    if (name==="process.cwd" && !declaration(n.expression.expression)) return ".";
    if (name==="fileURLToPath" && n.arguments[0] && ts.isNewExpression(n.arguments[0])) return path(n.arguments[0],depth+1,budget);
    if (!/^(?:path\.)?(resolve|join)$/.test(name)) return;
    const id=ts.isIdentifier(n.expression)?n.expression:n.expression.expression;
    const d=declaration(id);
    const imp=d && ts.findAncestor(d,ts.isImportDeclaration);
    if (!imp || !["path","node:path"].includes(imp.moduleSpecifier.text)) return;
    if (n.arguments.length>budget.left) return;
    const parts=n.arguments.map(arg=>path(arg,depth+1,budget));
    if (parts.length && parts.every(p=>typeof p==="string" && !/^(?:\/|[A-Za-z]:|\\)/.test(p)))
      return posix.join(...parts);
  }
  function guardedRead(call) {
    const arg=call.arguments[0];
    if (!ts.isIdentifier(arg)) return false;
    const binding=declaration(arg);
    if (!binding || !ts.isVariableDeclaration(binding) || !(binding.parent.flags & ts.NodeFlags.Const)) return false;
    for (let child=call; child.parent; child=child.parent) {
      const parent=child.parent;
      if (ts.isFunctionLike(parent)) break;
      if (!ts.isConditionalExpression(parent) || child!==parent.whenTrue) continue;
      const test=parent.condition;
      if (!ts.isCallExpression(test) || test.expression.getText(sf)!=="existsSync" ||
          !test.arguments[0] || !ts.isIdentifier(test.arguments[0]) || declaration(test.arguments[0])!==binding) continue;
      const d=declaration(test.expression);
      const imp=d && ts.findAncestor(d,ts.isImportDeclaration);
      return !!imp && ["node:fs","fs"].includes(imp.moduleSpecifier.text) && !d.propertyName;
    }
    return false;
  }
  function templatePrefix(node) {
    if (!node || !ts.isTemplateExpression(node)) return;
    let prefix=node.head.text;
    for (const span of node.templateSpans) {
      const part=unwrap(span.expression);
      if (!part || !ts.isStringLiteralLike(part)) break;
      prefix+=part.text+span.literal.text;
    }
    return prefix;
  }
  // Follow the same Dirent parameter through a single map callback.
  function directoryRead(node) {
    if (!node) return;
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text==="replaceAll" && node.arguments.length===2 &&
        node.arguments.every(ts.isStringLiteral) && node.arguments[0].text==="\\" && node.arguments[1].text==="/")
      node=node.expression.expression;
    if (!ts.isTemplateExpression(node) || node.head.text || node.templateSpans.length!==2) return;
    const [a,b]=node.templateSpans;
    if (a.literal.text!=="/" || b.literal.text) return;
    const parent=a.expression, name=b.expression;
    if (!ts.isPropertyAccessExpression(parent) || !ts.isPropertyAccessExpression(name) ||
        parent.name.text!=="parentPath" || name.name.text!=="name" ||
        !ts.isIdentifier(parent.expression) || !ts.isIdentifier(name.expression)) return;
    const param=declaration(parent.expression);
    if (!param || param!==declaration(name.expression) || !ts.isParameter(param) ||
        !ts.isArrowFunction(param.parent) || param.parent.parameters[0]!==param) return;
    const map=param.parent.parent;
    if (!ts.isCallExpression(map) || map.arguments[0]!==param.parent ||
        !ts.isPropertyAccessExpression(map.expression) || map.expression.name.text!=="map") return;
    let call=unwrap(map.expression.expression);
    if (call && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) &&
        call.expression.name.text==="filter") call=unwrap(call.expression.expression);
    if (!call || !ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) return;
    const d=declaration(call.expression);
    if (!d || !ts.isImportSpecifier(d) || (d.propertyName??d.name).text!=="readdirSync" ||
        !["fs","node:fs"].includes(ts.findAncestor(d,ts.isImportDeclaration)?.moduleSpecifier.text)) return;
    const options=call.arguments[1];
    if (!options || !ts.isObjectLiteralExpression(options) ||
        !options.properties.every(p=>ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name)) ||
        options.properties.filter(p=>p.name.text==="withFileTypes").at(-1)?.initializer.kind!==ts.SyntaxKind.TrueKeyword) return;
    return path(call.arguments[0]);
  }
  return {unwrap,path,guardedRead,declaration,templatePrefix,directoryRead};
}
