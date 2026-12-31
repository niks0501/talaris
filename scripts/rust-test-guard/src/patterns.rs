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

impl Scan<'_> {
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
