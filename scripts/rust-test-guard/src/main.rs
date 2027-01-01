mod patterns;
use std::io::{self, Read, Write};
use std::process::ExitCode;

use quote::ToTokens;
use serde_json::{Value, json};
use syn::meta::ParseNestedMeta;
use syn::{Attribute, ImplItem, Item, Meta};

#[derive(Debug)]
struct Entry {
    id: String,
    kind: &'static str,
    attrs: String,
    syntax: String,
}

fn is_doc_attr(attr: &Attribute) -> bool {
    attr.path().is_ident("doc")
}

fn attr_is_test_marker(path: &syn::Path) -> bool {
    let segments: Vec<String> = path.segments.iter().map(|s| s.ident.to_string()).collect();
    matches!(
        segments
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>()
            .as_slice(),
        ["test"] | ["rstest"] | [.., "test"]
    )
}

fn meta_has_cfg_test(meta: &Meta) -> bool {
    match meta {
        Meta::Path(path) => path.is_ident("test"),
        Meta::List(list) => {
            if list.path.is_ident("not") {
                return false;
            }
            if !list.path.is_ident("all") && !list.path.is_ident("any") {
                return false;
            }
            let mut found = false;
            let _ = list.parse_nested_meta(|nested| {
                if nested_meta_has_cfg_test(&nested) {
                    found = true;
                }
                Ok(())
            });
            found
        }
        Meta::NameValue(_) => false,
    }
}

fn nested_meta_has_cfg_test(meta: &ParseNestedMeta<'_>) -> bool {
    if meta.path.is_ident("test") {
        return true;
    }
    if meta.path.is_ident("not") {
        let _ = meta.parse_nested_meta(|_| Ok(()));
        return false;
    }
    if meta.path.is_ident("all") || meta.path.is_ident("any") {
        let mut found = false;
        let _ = meta.parse_nested_meta(|inner| {
            if nested_meta_has_cfg_test(&inner) {
                found = true;
            }
            Ok(())
        });
        return found;
    }
    if meta.input.peek(syn::token::Paren) {
        let _ = meta.parse_nested_meta(|_| Ok(()));
    } else if meta.input.peek(syn::Token![=]) {
        let _: Result<syn::Expr, _> = meta.value().and_then(|v| v.parse());
    }
    false
}

fn is_cfg_test_attr(attr: &Attribute) -> bool {
    if !attr.path().is_ident("cfg") {
        return false;
    }
    let mut found = false;
    let _ = attr.parse_nested_meta(|nested| {
        if nested_meta_has_cfg_test(&nested) {
            found = true;
        }
        Ok(())
    });
    if !found
        && let Meta::List(list) = &attr.meta
        && let Ok(inner) = list.parse_args::<Meta>()
    {
        return meta_has_cfg_test(&inner);
    }
    found
}

fn cfg_attr_has_test(attr: &Attribute) -> bool {
    if !attr.path().is_ident("cfg_attr") {
        return false;
    }
    let mut found = false;
    let mut index = 0usize;
    let _ = attr.parse_nested_meta(|nested| {
        if index > 0 && attr_is_test_marker(&nested.path) {
            found = true;
        }
        index += 1;
        if nested.input.peek(syn::token::Paren) {
            let _ = nested.parse_nested_meta(|_| Ok(()));
        } else if nested.input.peek(syn::Token![=]) {
            let _: Result<syn::Expr, _> = nested.value().and_then(|v| v.parse());
        }
        Ok(())
    });
    found
}

fn has_test_attr(attrs: &[Attribute]) -> bool {
    attrs
        .iter()
        .any(|a| attr_is_test_marker(a.path()) || cfg_attr_has_test(a))
}

fn has_cfg_test(attrs: &[Attribute]) -> bool {
    attrs.iter().any(is_cfg_test_attr)
}

fn normalized_attrs(attrs: &[Attribute]) -> String {
    let mut out = String::new();
    for attr in attrs {
        if is_doc_attr(attr) {
            continue;
        }
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(&attr.to_token_stream().to_string());
    }
    out
}

fn strip_doc_attrs(attrs: &mut Vec<Attribute>) {
    attrs.retain(|a| !is_doc_attr(a));
}

fn normalized_item_tokens(item: &Item) -> String {
    let mut cloned = item.clone();
    match &mut cloned {
        Item::Const(i) => strip_doc_attrs(&mut i.attrs),
        Item::Enum(i) => strip_doc_attrs(&mut i.attrs),
        Item::ExternCrate(i) => strip_doc_attrs(&mut i.attrs),
        Item::Fn(i) => strip_doc_attrs(&mut i.attrs),
        Item::ForeignMod(i) => strip_doc_attrs(&mut i.attrs),
        Item::Impl(i) => strip_doc_attrs(&mut i.attrs),
        Item::Macro(i) => strip_doc_attrs(&mut i.attrs),
        Item::Mod(i) => strip_doc_attrs(&mut i.attrs),
        Item::Static(i) => strip_doc_attrs(&mut i.attrs),
        Item::Struct(i) => strip_doc_attrs(&mut i.attrs),
        Item::Trait(i) => strip_doc_attrs(&mut i.attrs),
        Item::TraitAlias(i) => strip_doc_attrs(&mut i.attrs),
        Item::Type(i) => strip_doc_attrs(&mut i.attrs),
        Item::Union(i) => strip_doc_attrs(&mut i.attrs),
        Item::Use(i) => strip_doc_attrs(&mut i.attrs),
        _ => {}
    }
    cloned.to_token_stream().to_string()
}

fn joined_id(scope: &[String], segment: &str) -> String {
    if scope.is_empty() {
        segment.to_string()
    } else {
        let mut s = scope.join("::");
        s.push_str("::");
        s.push_str(segment);
        s
    }
}

fn collect_impl_items(scope: &[String], imp: &syn::ItemImpl, entries: &mut Vec<Entry>) {
    let self_ty = imp.self_ty.to_token_stream().to_string().replace(' ', "");
    let impl_label = match &imp.trait_ {
        Some((_, path, _)) => {
            let trait_name = path.to_token_stream().to_string().replace(' ', "");
            format!("impl::{trait_name}::{self_ty}")
        }
        None => format!("impl::{self_ty}"),
    };
    let impl_id = joined_id(scope, &impl_label);
    let header_syntax = format!(
        "{}{}{}{}{}",
        imp.unsafety.map(|_| "unsafe ").unwrap_or(""),
        "impl",
        imp.generics.to_token_stream(),
        imp.trait_
            .as_ref()
            .map(|(bang, path, _)| format!(
                "{}{} for ",
                bang.map(|_| "!").unwrap_or(""),
                path.to_token_stream()
            ))
            .unwrap_or_default(),
        imp.self_ty.to_token_stream(),
    );
    entries.push(Entry {
        id: impl_id.clone(),
        kind: "test_helper",
        attrs: normalized_attrs(&imp.attrs),
        syntax: header_syntax,
    });
    for member in &imp.items {
        match member {
            ImplItem::Fn(f) => {
                let mut cloned = f.clone();
                strip_doc_attrs(&mut cloned.attrs);
                entries.push(Entry {
                    id: format!("{impl_id}::fn::{}", f.sig.ident),
                    kind: if has_test_attr(&f.attrs) {
                        "test"
                    } else {
                        "test_helper"
                    },
                    attrs: normalized_attrs(&f.attrs),
                    syntax: cloned.to_token_stream().to_string(),
                });
            }
            ImplItem::Const(c) => {
                let mut cloned = c.clone();
                strip_doc_attrs(&mut cloned.attrs);
                entries.push(Entry {
                    id: format!("{impl_id}::const::{}", c.ident),
                    kind: "test_helper",
                    attrs: normalized_attrs(&c.attrs),
                    syntax: cloned.to_token_stream().to_string(),
                });
            }
            ImplItem::Type(t) => {
                let mut cloned = t.clone();
                strip_doc_attrs(&mut cloned.attrs);
                entries.push(Entry {
                    id: format!("{impl_id}::type::{}", t.ident),
                    kind: "test_helper",
                    attrs: normalized_attrs(&t.attrs),
                    syntax: cloned.to_token_stream().to_string(),
                });
            }
            ImplItem::Macro(m) => {
                let mut cloned = m.clone();
                strip_doc_attrs(&mut cloned.attrs);
                let name = m.mac.path.to_token_stream().to_string().replace(' ', "");
                entries.push(Entry {
                    id: format!("{impl_id}::macro::{name}"),
                    kind: "test_helper",
                    attrs: normalized_attrs(&m.attrs),
                    syntax: cloned.to_token_stream().to_string(),
                });
            }
            _ => {}
        }
    }
}

fn collect_items(
    items: &[Item],
    scope: &mut Vec<String>,
    in_test_context: bool,
    entries: &mut Vec<Entry>,
) {
    for item in items {
        match item {
            Item::Mod(m) => {
                let mod_is_test = in_test_context || has_cfg_test(&m.attrs);
                let mod_name = m.ident.to_string();
                let mod_id = joined_id(scope, &mod_name);
                if mod_is_test {
                    let header_syntax = format!(
                        "{}{}mod {}",
                        m.vis.to_token_stream(),
                        m.unsafety.map(|_| "unsafe ").unwrap_or(""),
                        m.ident
                    );
                    entries.push(Entry {
                        id: mod_id,
                        kind: if m.content.is_some() {
                            "test_mod"
                        } else {
                            "test_mod_decl"
                        },
                        attrs: normalized_attrs(&m.attrs),
                        syntax: header_syntax,
                    });
                }
                if let Some((_, children)) = &m.content {
                    scope.push(mod_name);
                    collect_items(children, scope, mod_is_test, entries);
                    scope.pop();
                }
            }
            Item::Fn(f) => {
                let is_test = has_test_attr(&f.attrs);
                if is_test || in_test_context || has_cfg_test(&f.attrs) {
                    entries.push(Entry {
                        id: joined_id(scope, &format!("fn::{}", f.sig.ident)),
                        kind: if is_test { "test" } else { "test_helper" },
                        attrs: normalized_attrs(&f.attrs),
                        syntax: normalized_item_tokens(item),
                    });
                }
            }
            Item::Impl(imp) => {
                if in_test_context || has_cfg_test(&imp.attrs) {
                    collect_impl_items(scope, imp, entries);
                }
            }
            Item::Struct(s) => {
                if in_test_context || has_cfg_test(&s.attrs) {
                    entries.push(Entry {
                        id: joined_id(scope, &format!("struct::{}", s.ident)),
                        kind: "test_helper",
                        attrs: normalized_attrs(&s.attrs),
                        syntax: normalized_item_tokens(item),
                    });
                }
            }
            Item::Enum(e) => {
                if in_test_context || has_cfg_test(&e.attrs) {
                    entries.push(Entry {
                        id: joined_id(scope, &format!("enum::{}", e.ident)),
                        kind: "test_helper",
                        attrs: normalized_attrs(&e.attrs),
                        syntax: normalized_item_tokens(item),
                    });
                }
            }
            Item::Trait(t) => {
                if in_test_context || has_cfg_test(&t.attrs) {
                    entries.push(Entry {
                        id: joined_id(scope, &format!("trait::{}", t.ident)),
                        kind: "test_helper",
                        attrs: normalized_attrs(&t.attrs),
                        syntax: normalized_item_tokens(item),
                    });
                }
            }
            Item::Const(c) => {
                if in_test_context || has_cfg_test(&c.attrs) {
                    entries.push(Entry {
                        id: joined_id(scope, &format!("const::{}", c.ident)),
                        kind: "test_helper",
                        attrs: normalized_attrs(&c.attrs),
                        syntax: normalized_item_tokens(item),
                    });
                }
            }
            Item::Static(s) => {
                if in_test_context || has_cfg_test(&s.attrs) {
                    entries.push(Entry {
                        id: joined_id(scope, &format!("static::{}", s.ident)),
                        kind: "test_helper",
                        attrs: normalized_attrs(&s.attrs),
                        syntax: normalized_item_tokens(item),
                    });
                }
            }
            Item::Type(t) => {
                if in_test_context || has_cfg_test(&t.attrs) {
                    entries.push(Entry {
                        id: joined_id(scope, &format!("type::{}", t.ident)),
                        kind: "test_helper",
                        attrs: normalized_attrs(&t.attrs),
                        syntax: normalized_item_tokens(item),
                    });
                }
            }
            Item::Macro(m) if in_test_context || has_cfg_test(&m.attrs) => {
                let name = match &m.ident {
                    Some(ident) => ident.to_string(),
                    None => m.mac.path.to_token_stream().to_string().replace(' ', ""),
                };
                entries.push(Entry {
                    id: joined_id(scope, &format!("macro::{name}")),
                    kind: "test_helper",
                    attrs: normalized_attrs(&m.attrs),
                    syntax: normalized_item_tokens(item),
                });
            }
            _ => {}
        }
    }
}

fn parse_source(key: &str, source: &str) -> Result<Vec<Entry>, String> {
    let file = syn::parse_file(source).map_err(|err| {
        let start = err.span().start();
        format!(
            "{key}:{}:{}: Rust parse error: {err}",
            start.line, start.column
        )
    })?;
    let mut scope = Vec::new();
    let mut entries = Vec::new();
    collect_items(&file.items, &mut scope, false, &mut entries);
    Ok(entries)
}

fn run() -> Result<(), String> {
    let mut input = String::new();
    io::stdin()
        .read_to_string(&mut input)
        .map_err(|err| format!("failed to read stdin: {err}"))?;
    let parsed: Value =
        serde_json::from_str(&input).map_err(|err| format!("invalid JSON request: {err}"))?;
    let items = parsed
        .as_array()
        .ok_or_else(|| "expected a JSON array of { key, source } objects".to_string())?;

    let mut out_items = Vec::with_capacity(items.len());
    for entry in items {
        let key = entry
            .get("key")
            .and_then(Value::as_str)
            .ok_or_else(|| "each request entry must include a string 'key'".to_string())?;
        let source = entry
            .get("source")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("{key}: request entry must include a string 'source'"))?;
        if entry.get("patterns") == Some(&Value::Bool(true)) {
            out_items.push(match patterns::scan(key, source) {
                Ok(entries) => json!({"key": key, "entries": entries}),
                Err(error) => json!({"key": key, "error": error}),
            });
            continue;
        }
        // Each source reports its own parse error, so a caller can still judge the others.
        let extracted = match parse_source(key, source) {
            Ok(entries) => entries,
            Err(error) => {
                out_items.push(json!({"key": key, "error": error}));
                continue;
            }
        };
        let json_entries: Vec<Value> = extracted
            .into_iter()
            .map(|e| {
                json!({
                    "id": e.id,
                    "kind": e.kind,
                    "attrs": e.attrs,
                    "syntax": e.syntax,
                })
            })
            .collect();
        out_items.push(json!({
            "key": key,
            "entries": json_entries,
        }));
    }

    let output = serde_json::to_string(&json!({ "items": out_items }))
        .map_err(|err| format!("failed to encode JSON response: {err}"))?;
    let mut stdout = io::stdout().lock();
    stdout
        .write_all(output.as_bytes())
        .map_err(|err| format!("failed to write stdout: {err}"))?;
    stdout
        .write_all(b"\n")
        .map_err(|err| format!("failed to write trailing newline: {err}"))?;
    Ok(())
}

fn main() -> ExitCode {
    if let Err(err) = run() {
        let _ = writeln!(io::stderr(), "{err}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}
