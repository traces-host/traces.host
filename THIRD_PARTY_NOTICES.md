# Third-party notices

The traces.host source code is released under the MIT License (see [LICENSE](./LICENSE)).
Some files are generated from, or ship with, third-party material under its own license. The
full notices live next to the code they cover:

| Notice file | Covers |
|---|---|
| [`packages/redact/THIRD_PARTY_NOTICES.md`](./packages/redact/THIRD_PARTY_NOTICES.md) | Secret-detection rules and test examples ported from betterleaks (MIT) |
| [`packages/pricing/THIRD_PARTY_NOTICES.md`](./packages/pricing/THIRD_PARTY_NOTICES.md) | Model price data generated from LiteLLM and models.dev (both MIT) |
| [`packages/cli/THIRD_PARTY_NOTICES.md`](./packages/cli/THIRD_PARTY_NOTICES.md) | Everything bundled into the published `@traces-host/cli` package: betterleaks, libphonenumber-js and fzstd (all MIT) |

## npm dependencies

Dependencies installed from npm (see each `package.json` and `pnpm-lock.yaml`) are not
vendored in this repository. Each one is distributed under its own license, which is included
in its package in `node_modules`.

## NER models

The optional local NER backends in `packages/redact-ner` download model files from Hugging Face
at runtime; the model weights are not part of this repository or the CLI package. Each model is
used under the license on its model card:

- [`Xenova/bert-base-NER`](https://huggingface.co/Xenova/bert-base-NER)
- [`openai/privacy-filter`](https://huggingface.co/openai/privacy-filter)

## Published traces

Traces published on traces.host are dedicated to the public domain under
[CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/). That covers trace content only,
not this source code.
