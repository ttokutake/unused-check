import ts from "typescript";

function field(object,key) {
  if (!object || !ts.isObjectLiteralExpression(object)) return;
  const matches=object.properties.filter(p=>p.name?.text===key);
  if (matches.length!==1 || object.properties.some(p=>ts.isSpreadAssignment(p))) return;
  return matches[0].initializer;
}

// Only bind a class to the entry that supplied this worker's module contents.
// Never infer a consumer from an unrelated className string or sibling worker.
export function workerBindings(node,paths) {
  if (!ts.isNewExpression(node) || node.expression.getText()!=="Miniflare") return [];
  let options=node.arguments?.[0];
  if (options && ts.isCallExpression(options) && options.expression.getText()==="convertV4MiniflareOptions")
    options=options.arguments[0];
  const workers=field(options,"workers");
  const result=[];
  for (const worker of workers && ts.isArrayLiteralExpression(workers)?workers.elements:[options]) {
    const bindings=field(worker,"durableObjects"), modules=field(worker,"modules");
    if (!bindings || !ts.isObjectLiteralExpression(bindings) || !modules ||
        !ts.isArrayLiteralExpression(modules) || modules.elements.length!==1) continue;
    const contents=field(modules.elements[0],"contents");
    if (!contents || !ts.isPropertyAccessExpression(contents) || contents.name.text!=="code") continue;
    const item=contents.expression;
    if (!ts.isElementAccessExpression(item) || item.argumentExpression.getText()!=="0") continue;
    const output=item.expression;
    if (!ts.isPropertyAccessExpression(output) || output.name.text!=="output" ||
        !ts.isIdentifier(output.expression)) continue;
    const init=paths.unwrap(output.expression);
    if (!init || !ts.isAwaitExpression(init) || !ts.isCallExpression(init.expression)) continue;
    const build=init.expression;
    if (!ts.isIdentifier(build.expression)) continue;
    const decl=paths.declaration(build.expression);
    if (!decl || !ts.isImportSpecifier(decl) || (decl.propertyName??decl.name).text!=="build" ||
        ts.findAncestor(decl,ts.isImportDeclaration)?.moduleSpecifier.text!=="vite") continue;
    const ssr=field(field(build.arguments[0],"build"),"ssr");
    const entry=paths.path(ssr);
    if (!entry) continue;
    for (const binding of bindings.properties) {
      const target=binding.initializer;
      const name=field(target,"className");
      if (name && ts.isStringLiteralLike(name) && !field(target,"scriptName"))
        result.push({entry,name:name.text,binding:binding.name.text});
    }
  }
  return result;
}
