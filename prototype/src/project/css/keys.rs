// 型のキーは表示され得る名前の上限。実行時の値や表示頻度は推測しない。
use super::*;
use oxc_ast::ast::*;
use oxc_semantic::Semantic;
use oxc_syntax::operator::BinaryOperator;

pub(super) struct Pending {
    file: String,
    alias: String,
    line: usize,
    excluded: BTreeSet<String>,
}

fn keys(sem: &Semantic, alias: &TSTypeAliasDeclaration) -> Option<Vec<String>> {
    let TSType::TSTypeOperatorType(op) = &alias.type_annotation else {
        return None;
    };
    if op.operator != TSTypeOperatorOperator::Keyof {
        return None;
    }
    let TSType::TSTypeQuery(q) = &op.type_annotation else {
        return None;
    };
    let TSTypeQueryExprName::IdentifierReference(id) = &q.expr_name else {
        return None;
    };
    // Record<string, ...> など、初期値よりも広い型を列挙しない。
    if !matches!(proof::binding(sem,id)?,AstKind::VariableDeclarator(v) if v.type_annotation.is_none())
    {
        return None;
    }
    let Expression::ObjectExpression(obj) = proof::init(sem, id)? else {
        return None;
    };
    obj.properties
        .iter()
        .map(|p| {
            let ObjectPropertyKind::ObjectProperty(p) = p else {
                return None;
            };
            let name = p.key.static_name()?.as_str()?.to_string();
            (!p.key.is_computed() && !name.contains(char::is_whitespace)).then_some(name)
        })
        .collect()
}

// const {field} = props → 引数の型 → ローカルの型リテラル → import した型。
fn typed(
    sem: &Semantic,
    id: &IdentifierReference,
    targets: &BTreeMap<String, String>,
    line: usize,
) -> Option<Pending> {
    let AstKind::VariableDeclarator(v) = proof::binding(sem, id)? else {
        return None;
    };
    if !matches!(sem.nodes().parent_kind(v.node_id.get()),AstKind::VariableDeclaration(d) if d.kind.is_const())
    {
        return None;
    }
    let BindingPattern::ObjectPattern(pattern) = &v.id else {
        return None;
    };
    let field = pattern
        .properties
        .iter()
        .find(|p| matches!(&p.value,BindingPattern::BindingIdentifier(i) if i.name==id.name))?;
    let Expression::Identifier(props) = v.init.as_ref()? else {
        return None;
    };
    let AstKind::FormalParameter(param) = proof::binding(sem, props)? else {
        return None;
    };
    let TSType::TSTypeReference(ty) = &param.type_annotation.as_ref()?.type_annotation else {
        return None;
    };
    let TSTypeName::IdentifierReference(local) = &ty.type_name else {
        return None;
    };
    let AstKind::TSTypeAliasDeclaration(decl) = proof::binding(sem, local)? else {
        return None;
    };
    let TSType::TSTypeLiteral(fields) = &decl.type_annotation else {
        return None;
    };
    let name = field.key.static_name()?;
    let prop = fields.members.iter().find_map(|m| match m {
        TSSignature::TSPropertySignature(p) if p.key.is_specific_static_name(name.as_str()?) => {
            Some(p)
        }
        _ => None,
    })?;
    let TSType::TSTypeReference(t) = &prop.type_annotation.as_ref()?.type_annotation else {
        return None;
    };
    let TSTypeName::IdentifierReference(remote) = &t.type_name else {
        return None;
    };
    let AstKind::ImportSpecifier(spec) = proof::binding(sem, remote)? else {
        return None;
    };
    let AstKind::ImportDeclaration(import) = sem.nodes().parent_kind(spec.node_id.get()) else {
        return None;
    };
    let file = targets.get(import.source.value.as_str()?)?.clone();
    let mut excluded = BTreeSet::new();
    for ancestor in sem.nodes().ancestor_kinds(id.node_id.get()) {
        if matches!(
            ancestor,
            AstKind::Function(_) | AstKind::ArrowFunctionExpression(_)
        ) {
            break;
        }
        if let AstKind::LogicalExpression(l) = ancestor
            && l.operator == LogicalOperator::And
            && l.right.span().contains_inclusive(id.span)
        {
            // a && state !== "x" && <...> の左辺も短絡評価の条件に含める。
            let mut guard = l.left.without_parentheses();
            while let Expression::LogicalExpression(part) = guard
                && part.operator == LogicalOperator::And
            {
                guard = part.right.without_parentheses();
            }
            if let Expression::BinaryExpression(b) = guard
                && b.operator == BinaryOperator::StrictInequality
                && let Expression::Identifier(i) = &b.left
                && sem
                    .scoping()
                    .get_reference(i.reference_id.get()?)
                    .symbol_id()
                    == sem
                        .scoping()
                        .get_reference(id.reference_id.get()?)
                        .symbol_id()
                && let Expression::StringLiteral(s) = &b.right
            {
                excluded.insert(s.value.as_str()?.to_owned());
            }
        }
    }
    Some(Pending {
        file,
        alias: spec.imported.name().to_string(),
        line,
        excluded,
    })
}

impl Facts {
    pub(in crate::project) fn typed_class(
        &mut self,
        node: AstKind,
        sem: &Semantic,
        targets: &BTreeMap<String, String>,
        line: usize,
    ) -> bool {
        match node {
            AstKind::ExportDeclaration(e)
                if let Declaration::TSTypeAliasDeclaration(t) = &e.declaration
                    && matches!(
                        sem.nodes().parent_kind(e.node_id.get()),
                        AstKind::Program(_)
                    ) =>
            {
                if let Some(names) = keys(sem, t) {
                    self.keys.insert(t.id.name.to_string(), (names, line));
                }
            }
            AstKind::JSXAttribute(a)
                if matches!(&a.name,JSXAttributeName::Identifier(i) if i.name=="className")
                    && let Some(JSXAttributeValue::ExpressionContainer(c)) = &a.value
                    && let JSXExpression::TemplateLiteral(t) = &c.expression
                    && let [Expression::Identifier(id)] = t.expressions.as_slice()
                    && let [left, right] = t.quasis.as_slice()
                    && let Some(prefix) = left.value.cooked.as_ref().and_then(|x| x.as_str())
                    && let Some(suffix) = right.value.cooked.as_ref().and_then(|x| x.as_str())
                    && (prefix.is_empty() || prefix.ends_with(char::is_whitespace))
                    && (suffix.is_empty() || suffix.starts_with(char::is_whitespace))
                    && let Some(pending) = typed(sem, id, targets, line) =>
            {
                self.reference("class", prefix, line, "JSX");
                self.reference("class", suffix, line, "JSX");
                self.pending.push(pending);
                return true;
            }
            _ => {}
        }
        false
    }

    pub(super) fn resolve_keys(
        &self,
        file: &str,
        facts: &BTreeMap<String, Facts>,
        refs: &mut BTreeMap<Name, Vec<Value>>,
        dynamic: &mut Vec<Value>,
    ) {
        for p in &self.pending {
            if let Some((names, line)) = facts.get(&p.file).and_then(|f| f.keys.get(&p.alias)) {
                for name in names.iter().filter(|n| !p.excluded.contains(*n)) {
                    refs.entry(("class",name.clone())).or_default().push(json!({"file":file,"line":p.line,"via":"JSX keyof","typeFile":p.file,"typeLine":line,"type":p.alias}));
                }
            } else {
                dynamic.push(json!({"file":file,"line":p.line}));
            }
        }
    }
}
