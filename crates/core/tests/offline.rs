//! Intent: 100% offline. The built dependency graph holds no network client.

use std::process::Command;

#[test]
fn no_http_or_tls_client_is_linked() {
    let output = Command::new(env!("CARGO"))
        .args(["tree", "--offline", "--locked", "--edges", "normal,build"])
        .args([
            "--prefix",
            "none",
            "--format",
            "{p}",
            "--package",
            "talaris-core",
        ])
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let tree = String::from_utf8(output.stdout).unwrap();
    let names: Vec<&str> = tree
        .lines()
        .filter_map(|line| line.split_whitespace().next())
        .collect();
    assert!(names.contains(&"symphonia"), "unexpected tree: {tree}");
    let banned = [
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
        "tokio",
        "tungstenite",
        "ureq",
        "winhttp",
        "wininet",
    ];
    let found: Vec<&&str> = banned.iter().filter(|name| names.contains(name)).collect();
    assert!(found.is_empty(), "network crates linked: {found:?}");
}
