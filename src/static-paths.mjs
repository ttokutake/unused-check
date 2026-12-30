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
  return {unwrap,path,guardedRead,declaration};
}
