# Third-party notices

Traces Code is released under the MIT License (see `LICENSE`). Its binaries contain third-party software under
its own licenses:

| Component | License | Where |
| --- | --- | --- |
| [OpenCode](https://github.com/anomalyco/opencode), which Traces Code is a fork of | MIT | Its license text is in `LICENSE`, after ours. |
| The [Bun](https://bun.sh) runtime, embedded by `bun build --compile` | MIT, with parts under other licenses, notably JavaScriptCore and WebKit (LGPL-2) | [Bun's license](https://github.com/oven-sh/bun/blob/main/LICENSE.md) |
| npm packages OpenCode depends on, bundled into the binary | Each package's own license | Listed in upstream's `bun.lock` at the commit pinned in [`apps/agent/upstream.json`](https://github.com/traces-host/traces.host/blob/main/apps/agent/upstream.json) |
| traces.host packages bundled into the binary (`@traces-host/agent-core` and the workspace packages it inlines) | MIT | [github.com/traces-host/traces.host](https://github.com/traces-host/traces.host) |
| [zod](https://github.com/colinhacks/zod), inlined into `@traces-host/agent-core` | MIT | Copyright (c) 2025 Colin McDonnell |

The bundled models.dev catalog snapshot comes from [models.dev](https://github.com/anomalyco/models.dev) (MIT).
