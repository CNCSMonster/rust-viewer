# Third-party notices

| Component | Version | Included material | License notice |
| --- | --- | --- | --- |
| [KaTeX](https://www.npmjs.com/package/katex/v/0.18.11) | 0.18.11 | JavaScript, CSS and fonts | [MIT](static/vendor/LICENSE-katex) |
| [Mermaid](https://www.npmjs.com/package/mermaid/v/12.2.0) | 12.2.0 | Bundled JavaScript | [MIT](static/vendor/LICENSE-mermaid) |
| [github-slugger](https://www.npmjs.com/package/github-slugger/v/2.0.0) | 2.0.0 | Generated Unicode ranges in `src/slugger_ranges.rs` | [ISC](src/LICENSE-github-slugger), also retained in the generated source |

The [Mermaid bundled dependency notices](static/vendor/MERMAID-THIRD-PARTY-NOTICES.txt) identify the dependency versions from the upstream source map and preserve their notices.

The bundled `elkjs` component is available in source form under EPL-2.0. Obtain the [elkjs 0.9.3 source and build instructions](https://github.com/kieler/elkjs/tree/a8304cf79fde75bc2ab1a89d28320f53f8637436). For the separate Eclipse ELK checkout, the [elkjs release notes](https://github.com/kieler/elkjs/releases/tag/0.9.3) identify [ELK 0.9.1](https://github.com/eclipse-elk/elk/tree/v0.9.1) and the additional [port-placement change, PR #955](https://github.com/eclipse-elk/elk/pull/955/files). Mermaid's source map contains the same `elk.bundled.js` as the tagged elkjs release.
