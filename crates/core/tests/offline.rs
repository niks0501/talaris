//! Intent: Talaris opens no internet connection of its own. The built dependency
//! graph of the whole app, the desktop shell included, holds no network client.

use std::process::Command;

const BANNED: [&str; 19] = [
    "attohttpc",
    "curl",
    "curl-sys",
    "h2",
    "hyper",
    "isahc",
    "minreq",
    "native-tls",
    "openssl",
    "openssl-sys",
    "quinn",
    "reqwest",
    "rustls",
    "schannel",
    "surf",
    "tungstenite",
    "ureq",
    "winhttp",
    "wininet",
];

fn linked(package: &str) -> Vec<String> {
    let output = Command::new(env!("CARGO"))
        .args(["tree", "--offline", "--locked", "--edges", "normal,build"])
        .args(["--prefix", "none", "--format", "{p}", "--package", package])
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .filter_map(|line| line.split_whitespace().next())
        .map(str::to_string)
        .collect()
}

#[test]
fn no_http_or_tls_client_is_linked() {
    // The desktop shell's own framework brings tokio, so only the core is held
    // to having no async runtime at all.
    for (package, proof, also) in [
        ("talaris-core", "symphonia", Some("tokio")),
        ("talaris-desktop", "tauri", None),
    ] {
        let names = linked(package);
        assert!(
            names.iter().any(|n| n == proof),
            "unexpected tree: {names:?}"
        );
        let found: Vec<&str> = BANNED
            .into_iter()
            .chain(also)
            .filter(|banned| names.iter().any(|n| n == banned))
            .collect();
        assert!(
            found.is_empty(),
            "network crates linked into {package}: {found:?}"
        );
    }
}
