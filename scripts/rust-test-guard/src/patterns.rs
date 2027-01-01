use quote::ToTokens;
use serde_json::{Value, json};
use syn::punctuated::Punctuated;
use syn::spanned::Spanned;
use syn::visit::{self, Visit};
use syn::{Attribute, Expr, Pat, Stmt, Token};

struct Scan<'a> {
    lines: Vec<&'a str>,
    scope: Vec<String>,
    entries: Vec<Value>,
}

fn production(attrs: &[Attribute]) -> bool {
    !super::has_cfg_test(attrs) && !super::has_test_attr(attrs)
}

fn call(expr: &Expr) -> bool {
    match expr {
        Expr::Call(_) | Expr::MethodCall(_) => true,
        Expr::Await(a) => call(&a.base),
        Expr::Paren(p) => call(&p.expr),
        _ => false,
    }
}

fn command_keys(sig: &syn::Signature) -> Vec<String> {
    sig.inputs
        .iter()
        .filter_map(|arg| {
            let syn::FnArg::Typed(arg) = arg else {
                return None;
            };
            if let syn::Type::Path(path) = arg.ty.as_ref()
                && path.path.segments.last().is_some_and(|segment| {
                    matches!(
                        segment.ident.to_string().as_str(),
                        "AppHandle" | "State" | "WebviewWindow" | "Window" | "Webview" | "Request"
                    )
                })
            {
                return None;
            }
            let Pat::Ident(param) = arg.pat.as_ref() else {
                return Some("<unsupported pattern>".into());
            };
            Some(param.ident.to_string().trim_start_matches("r#").to_owned())
        })
        .collect()
}

/// A command's error reaches a page, so only types that hold plain words may be one.
fn raw_command_error(output: &syn::ReturnType) -> bool {
    let syn::ReturnType::Type(_, ty) = output else {
        return false;
    };
    let syn::Type::Path(path) = ty.as_ref() else {
        return false;
    };
    let Some(result) = path.path.segments.last().filter(|s| s.ident == "Result") else {
        return false;
    };
    let syn::PathArguments::AngleBracketed(args) = &result.arguments else {
        return true;
    };
    !matches!(
        args.args.iter().nth(1),
        Some(syn::GenericArgument::Type(syn::Type::Path(error)))
            if error.path.segments.last().is_some_and(|s| s.ident == "Plain" || s.ident == "AskError")
    )
}

/// Field names that a page shows as words.
fn names_words(name: &str) -> bool {
    ["error", "message", "reason", "notice", "warning", "failure"].contains(&name)
        || ["_error", "_message", "_notice", "_warning", "_failure"]
            .iter()
            .any(|suffix| name.ends_with(suffix))
}

fn serialized(attrs: &[Attribute]) -> bool {
    attrs.iter().any(|attr| {
        attr.path().is_ident("derive") && mentions(attr.meta.to_token_stream(), &["Serialize"])
    })
}

fn skipped(attrs: &[Attribute]) -> bool {
    attrs.iter().any(|attr| {
        attr.path().is_ident("serde")
            && mentions(attr.meta.to_token_stream(), &["skip", "skip_serializing"])
    })
}

fn mentions(tokens: proc_macro2::TokenStream, names: &[&str]) -> bool {
    tokens.into_iter().any(|token| match token {
        proc_macro2::TokenTree::Ident(ident) => names.iter().any(|name| ident == name),
        proc_macro2::TokenTree::Group(group) => mentions(group.stream(), names),
        _ => false,
    })
}

impl Scan<'_> {
    fn words(&mut self, owner: &str, fields: &syn::Fields) {
        for field in fields {
            let Some(name) = &field.ident else {
                continue;
            };
            let text = mentions(field.ty.to_token_stream(), &["String", "str"]);
            if text && names_words(&name.to_string()) && !skipped(&field.attrs) {
                self.entries.push(json!({
                    "kind": "raw_words",
                    "id": format!("{owner}.{name}"),
                    "line": name.span().start().line,
                }));
            }
        }
    }

    fn function(&mut self, sig: &syn::Signature, block: &syn::Block, attrs: &[Attribute]) {
        self.scope.push(sig.ident.to_string());
        let line = sig.span().start().line;
        let lines = block.span().end().line + 1 - line;
        let id = self.scope.join("::");
        self.entries
            .push(json!({"kind":"function", "id":id, "line":line, "lines":lines}));
        for attr in attrs {
            if attr.path().to_token_stream().to_string() != "tauri :: command" {
                continue;
            }
            let snake = attr
                .meta
                .to_token_stream()
                .to_string()
                .contains("\"snake_case\"");
            self.entries.push(json!({"kind":"signature", "id":sig.ident.to_string(), "keys":command_keys(sig), "snake":snake}));
            if raw_command_error(&sig.output) {
                self.entries
                    .push(json!({"kind":"command_error", "id":id, "line":line}));
            }
            if sig.asyncness.is_none()
                && !matches!(&attr.meta, syn::Meta::List(list) if list.tokens.clone().into_iter().any(|token| matches!(token, proc_macro2::TokenTree::Ident(i) if i == "async")))
            {
                self.entries
                    .push(json!({"kind":"blocking", "id":id, "line":line}));
            }
        }
        self.visit_block(block);
        self.scope.pop();
    }
}

impl<'ast> Visit<'ast> for Scan<'_> {
    fn visit_item_mod(&mut self, item: &'ast syn::ItemMod) {
        if production(&item.attrs) {
            self.scope.push(item.ident.to_string());
            visit::visit_item_mod(self, item);
            self.scope.pop();
        }
    }

    fn visit_item_struct(&mut self, item: &'ast syn::ItemStruct) {
        if production(&item.attrs) && serialized(&item.attrs) {
            self.words(&item.ident.to_string(), &item.fields);
        }
    }

    fn visit_item_enum(&mut self, item: &'ast syn::ItemEnum) {
        if production(&item.attrs) && serialized(&item.attrs) {
            for variant in &item.variants {
                let owner = format!("{}::{}", item.ident, variant.ident);
                self.words(&owner, &variant.fields);
            }
        }
    }

    fn visit_item_impl(&mut self, item: &'ast syn::ItemImpl) {
        if production(&item.attrs) {
            self.scope.push(item.self_ty.to_token_stream().to_string());
            visit::visit_item_impl(self, item);
            self.scope.pop();
        }
    }

    fn visit_item_fn(&mut self, item: &'ast syn::ItemFn) {
        if production(&item.attrs) {
            self.function(&item.sig, &item.block, &item.attrs);
        }
    }

    fn visit_impl_item_fn(&mut self, item: &'ast syn::ImplItemFn) {
        if production(&item.attrs) {
            self.function(&item.sig, &item.block, &item.attrs);
        }
    }

    fn visit_trait_item_fn(&mut self, item: &'ast syn::TraitItemFn) {
        if production(&item.attrs)
            && let Some(block) = &item.default
        {
            self.function(&item.sig, block, &item.attrs);
        }
    }

    fn visit_stmt(&mut self, stmt: &'ast Stmt) {
        let ignored = match stmt {
            Stmt::Local(local) if matches!(local.pat, Pat::Wild(_)) => {
                local.init.as_ref().is_some_and(|init| call(&init.expr))
            }
            Stmt::Expr(Expr::MethodCall(method), Some(_)) => {
                method.method == "ok" && method.args.is_empty()
            }
            _ => false,
        };
        if ignored {
            let line = stmt.span().start().line;
            let reason = line
                .checked_sub(2)
                .and_then(|i| self.lines.get(i))
                .and_then(|s| s.trim().strip_prefix("// reason:"))
                .is_some_and(|s| !s.trim().is_empty());
            if !reason {
                let id = format!("{}:{}", self.scope.join("::"), stmt.to_token_stream());
                self.entries
                    .push(json!({"kind":"discard", "id":id, "line":line}));
            }
        }
        visit::visit_stmt(self, stmt);
    }

    fn visit_macro(&mut self, mac: &'ast syn::Macro) {
        if mac
            .path
            .segments
            .last()
            .is_some_and(|s| s.ident == "generate_handler")
            && let Ok(paths) =
                mac.parse_body_with(Punctuated::<syn::Path, Token![,]>::parse_terminated)
        {
            for path in paths {
                if let Some(name) = path.segments.last() {
                    self.entries
                        .push(json!({"kind":"registered", "id":name.ident.to_string()}));
                }
            }
        }
    }
}

pub fn scan(key: &str, source: &str) -> Result<Vec<Value>, String> {
    let file =
        syn::parse_file(source).map_err(|e| format!("{key}:{}: {e}", e.span().start().line))?;
    let mut scan = Scan {
        lines: source.lines().collect(),
        scope: Vec::new(),
        entries: Vec::new(),
    };
    if production(&file.attrs) {
        scan.visit_file(&file);
    }
    Ok(scan.entries)
}
