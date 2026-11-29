import type { DevicePrompt } from "../api/oauth.js";
import { fetchMe, login } from "../core/auth.js";
import type { CliContext } from "../core/context.js";
import { StatusLine } from "../util/prompt.js";
import { err, out } from "../util/style.js";

export async function openUrl(url: string): Promise<boolean> {
  try {
    const { default: open } = await import("open");
    const child = await open(url, { wait: false });
    child.on?.("error", () => {});
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

export function printDevicePrompt(p: DevicePrompt, opened: boolean | null): void {
  const url = p.verificationUriComplete ?? p.verificationUri;
  process.stderr.write(
    `\n  Your one-time code: ${err.bold(p.userCode)}\n\n` +
      (opened
        ? `  Opened ${err.cyan(url)} in your browser.\n`
        : `  Open ${err.cyan(url)} to approve this device.\n`) +
      (p.verificationUriComplete ? "" : `  Enter the code above when asked.\n`) +
      `  The code expires in ${Math.round(p.expiresInSec / 60)} minutes.\n\n`,
  );
}

export async function runLogin(ctx: CliContext, opts: { browser: boolean }): Promise<void> {
  if (ctx.auth.envToken()) {
    process.stderr.write(
      err.yellow("Note: TRACES_TOKEN is set and takes precedence over a stored login.\n"),
    );
  }
  const status = new StatusLine();
  const result = await login({
    client: ctx.client,
    auth: ctx.auth,
    onPrompt: async (p) => {
      const opened = opts.browser
        ? await openUrl(p.verificationUriComplete ?? p.verificationUri)
        : null;
      printDevicePrompt(p, opened);
      status.start("Waiting for approval in the browser…");
    },
  }).finally(() => status.stop());
  let who = "";
  try {
    const me = await fetchMe(ctx.client);
    await ctx.state.update((s) => {
      s.githubUsername = me.username;
    });
    who = ` as ${out.bold(`@${me.username}`)}`;
  } catch {
    // Login succeeded even if /me isn't reachable right now.
  }
  const where = result.backend === "keychain" ? "the OS keychain" : ctx.paths.credentials;
  process.stdout.write(`${out.green("✓")} Logged in${who}. Credentials stored in ${where}.\n`);
}

export async function runLogout(ctx: CliContext): Promise<void> {
  const r = await ctx.auth.logout();
  if (!r.hadCredentials) process.stdout.write("Not logged in.\n");
  else {
    let note = "";
    if (r.kind === "oauth")
      note = r.revoked
        ? " Token revoked."
        : " (Could not reach the server to revoke the token; it expires on its own.)";
    if (r.kind === "api_key")
      note = ` Revoke the API key at ${ctx.client.webUrl("/settings/tokens")} if you no longer need it.`;
    process.stdout.write(`${out.green("✓")} Logged out.${note}\n`);
  }
  if (ctx.auth.envToken())
    process.stderr.write(err.yellow("TRACES_TOKEN is still set in your environment.\n"));
}

export async function runWhoami(ctx: CliContext, opts: { json?: boolean }): Promise<void> {
  const st = await ctx.auth.status();
  const me = await fetchMe(ctx.client);
  await ctx.state.update((s) => {
    s.githubUsername = me.username;
  });
  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify({ ...me, authSource: st.source, api: ctx.apiBase }, null, 2)}\n`,
    );
    return;
  }
  const source =
    st.source === "env"
      ? "TRACES_TOKEN"
      : st.source === "keychain"
        ? "OS keychain"
        : st.source === "file"
          ? ctx.paths.credentials
          : "?";
  process.stdout.write(
    `${out.bold(`@${me.username}`)}${me.displayName ? ` (${me.displayName})` : ""}\n` +
      `  reputation  ${me.reputation}\n` +
      `  role        ${me.role}\n` +
      `  can vote    ${me.canVote ? "yes" : "no"}\n` +
      `  server      ${ctx.apiBase}\n` +
      `  auth        ${source}\n`,
  );
}
