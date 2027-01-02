// Interpret only closed literal rows, keeping each row's conditional values together.
use oxc_ast::{AstKind, ast::*};
use oxc_semantic::{Semantic, SymbolId};
use serde_json::Value;
use std::collections::HashMap;

type Row = HashMap<SymbolId, Value>;

fn symbol(sem: &Semantic, id: &IdentifierReference) -> Option<SymbolId> {
    sem.scoping()
        .get_reference(id.reference_id.get()?)
        .symbol_id()
}

fn value(sem: &Semantic, e: &Expression, row: &Row, budget: &mut usize) -> Option<Value> {
    *budget = budget.checked_sub(1)?;
    let v = match e.get_inner_expression() {
        Expression::StringLiteral(l) => Value::from(l.value.as_str()?),
        Expression::Identifier(id) => {
            let key = symbol(sem, id)?;
            if let Some(v) = row.get(&key) {
                return Some(v.clone());
            }
            let decl = sem.scoping().symbol_declaration(key);
            let AstKind::VariableDeclaration(d) = sem.nodes().parent_kind(decl) else {
                return None;
            };
            let AstKind::VariableDeclarator(var) = sem.nodes().kind(decl) else {
                return None;
            };
            if !d.kind.is_const()
                || !matches!(var.id, BindingPattern::BindingIdentifier(_))
                || var.span.end > id.span.start
            {
                return None;
            }
            value(sem, var.init.as_ref()?, row, budget)?
        }
        Expression::StaticMemberExpression(m) => {
            let Expression::Identifier(id) = &m.object else {
                return None;
            };
            row.get(&symbol(sem, id)?)?
                .get(m.property.name.as_str())?
                .clone()
        }
        Expression::BinaryExpression(b) => {
            let a = value(sem, &b.left, row, budget)?;
            let z = value(sem, &b.right, row, budget)?;
            match b.operator.as_str() {
                "+" => Value::from(format!("{}{}", a.as_str()?, z.as_str()?)),
                "===" => Value::from(a.as_str()? == z.as_str()?),
                _ => return None,
            }
        }
        Expression::ConditionalExpression(c) => {
            let cond = value(sem, &c.test, row, budget)?.as_bool()?;
            value(
                sem,
                if cond { &c.consequent } else { &c.alternate },
                row,
                budget,
            )?
        }
        Expression::TemplateLiteral(t) => {
            let mut text = String::new();
            for (i, q) in t.quasis.iter().enumerate() {
                text.push_str(q.value.cooked?.as_str()?);
                if let Some(part) = t.expressions.get(i) {
                    text.push_str(value(sem, part, row, budget)?.as_str()?)
                }
                if text.len() > 4096 {
                    return None;
                }
            }
            Value::from(text)
        }
        _ => return None,
    };
    if v.as_str().is_some_and(|s| s.len() > 4096) {
        return None;
    }
    Some(v)
}

fn bind(row: &mut Row, b: &BindingPattern, cell: &ArrayExpressionElement) -> Option<()> {
    let key = b.get_binding_identifier()?.symbol_id.get()?;
    if let ArrayExpressionElement::StringLiteral(l) = cell {
        row.insert(key, Value::from(l.value.as_str()?));
    }
    Some(())
}

fn rows(sem: &Semantic, call: &CallExpression) -> Option<Vec<Row>> {
    for ancestor in sem.nodes().ancestor_kinds(call.node_id.get()) {
        match ancestor {
            AstKind::ForOfStatement(loop_) => {
                let ForStatementLeft::VariableDeclaration(d) = &loop_.left else {
                    return None;
                };
                let Expression::ArrayExpression(array) = loop_.right.get_inner_expression() else {
                    return None;
                };
                if !d.kind.is_const() || array.elements.len() > 128 {
                    return None;
                }
                let pattern = &d.declarations.first()?.id;
                let mut result = vec![];
                for item in &array.elements {
                    let mut row = Row::new();
                    match (pattern, item) {
                        (
                            BindingPattern::ArrayPattern(p),
                            ArrayExpressionElement::ArrayExpression(cells),
                        ) => {
                            if cells
                                .elements
                                .iter()
                                .any(|e| matches!(e, ArrayExpressionElement::SpreadElement(_)))
                            {
                                return None;
                            }
                            for (i, slot) in p.elements.iter().enumerate() {
                                if let Some(b) = slot.as_binding_pattern() {
                                    bind(&mut row, b, cells.elements.get(i)?)?
                                }
                            }
                        }
                        (BindingPattern::BindingIdentifier(_), _) => bind(&mut row, pattern, item)?,
                        _ => return None,
                    }
                    result.push(row);
                }
                return Some(result);
            }
            AstKind::ArrowFunctionExpression(cb) => {
                let AstKind::CallExpression(map) = sem.nodes().parent_kind(cb.node_id.get()) else {
                    return None;
                };
                let Expression::StaticMemberExpression(m) = &map.callee else {
                    return None;
                };
                let Expression::ArrayExpression(array) = &m.object else {
                    return None;
                };
                if m.property.name != "map"
                    || array.elements.len() > 128
                    || !matches!(map.arguments.first(),Some(Argument::ArrowFunctionExpression(a)) if a.span==cb.span)
                {
                    return None;
                }
                let key = cb
                    .params
                    .items
                    .first()?
                    .pattern
                    .get_binding_identifier()?
                    .symbol_id
                    .get()?;
                let mut result = vec![];
                for item in &array.elements {
                    let ArrayExpressionElement::ObjectExpression(object) = item else {
                        return None;
                    };
                    let mut fields = serde_json::Map::new();
                    for prop in &object.properties {
                        let ObjectPropertyKind::ObjectProperty(p) = prop else {
                            return None;
                        };
                        let PropertyKey::StaticIdentifier(name) = &p.key else {
                            return None;
                        };
                        let Expression::StringLiteral(l) = &p.value else {
                            return None;
                        };
                        fields.insert(name.name.to_string(), Value::from(l.value.as_str()?));
                    }
                    result.push(Row::from([(key, Value::Object(fields))]));
                }
                return Some(result);
            }
            AstKind::Function(_)
            | AstKind::IfStatement(_)
            | AstKind::ConditionalExpression(_)
            | AstKind::LogicalExpression(_)
            | AstKind::SwitchStatement(_)
            | AstKind::ForStatement(_)
            | AstKind::WhileStatement(_) => return None,
            _ => {}
        }
    }
    None
}

pub fn paths(sem: &Semantic, call: &CallExpression) -> Option<Vec<String>> {
    let arg = call.arguments.first()?.as_expression()?;
    let inputs = rows(sem, call)?;
    if inputs.is_empty() {
        return None;
    }
    inputs
        .iter()
        .map(|row| Some(value(sem, arg, row, &mut 64)?.as_str()?.to_owned()))
        .collect()
}

// A single local helper whose first statement copies its parameter from a template.
// Retain the warning in the helper itself since other callers may exist.
pub fn helper(sem: &Semantic, call: &CallExpression) -> Option<Vec<String>> {
    let Expression::Identifier(id) = &call.callee else {
        return None;
    };
    let AstKind::Function(fun) = sem
        .nodes()
        .kind(sem.scoping().symbol_declaration(symbol(sem, id)?))
    else {
        return None;
    };
    let [param] = fun.params.items.as_slice() else {
        return None;
    };
    let key = param.pattern.get_binding_identifier()?.symbol_id.get()?;
    let Statement::ExpressionStatement(stmt) = fun.body.as_ref()?.statements.first()? else {
        return None;
    };
    let Expression::CallExpression(copy) = &stmt.expression else {
        return None;
    };
    let Expression::Identifier(callee) = &copy.callee else {
        return None;
    };
    let decl = sem.scoping().symbol_declaration(symbol(sem, callee)?);
    let AstKind::ImportSpecifier(binding) = sem.nodes().kind(decl) else {
        return None;
    };
    let AstKind::ImportDeclaration(import) = sem.nodes().parent_kind(decl) else {
        return None;
    };
    if binding.imported.name() != "copyFileSync"
        || !matches!(import.source.value.as_str(), Some("node:fs" | "fs"))
    {
        return None;
    }
    let arg = copy.arguments.first()?.as_expression()?;
    paths(sem, call)?
        .into_iter()
        .map(|path| {
            Some(
                value(sem, arg, &Row::from([(key, Value::from(path))]), &mut 64)?
                    .as_str()?
                    .to_owned(),
            )
        })
        .collect()
}
