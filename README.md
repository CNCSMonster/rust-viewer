# rust-viewer

A local web viewer for a directory of Markdown and HTML documents. Browse the directory tree, search documents, and read with an optional outline or distraction-free layout. Mermaid diagrams and KaTeX math are rendered in the browser with bundled assets.

## Quick start

From the repository root, with Rust and Cargo installed:

```sh
cargo build --release --locked
./target/release/rust-viewer /path/to/notes
```

Open <http://127.0.0.1:4321/>. The server listens on loopback by default. To change the port, pass it after the directory. Use `--bind <IP-address>` to select a different listening address. The viewer does not provide user authentication; keep it on loopback unless you control access to the server and the documents it serves.

## Development checks

```sh
cargo test --locked
node --check static/app.js
node --test tests/*.test.cjs
```

## Third-party components

See [third-party notices](THIRD_PARTY_NOTICES.md) for bundled assets and generated tables. Rust dependencies are pinned in `Cargo.lock`.
