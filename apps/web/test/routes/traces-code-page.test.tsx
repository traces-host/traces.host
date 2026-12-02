import type { TestContext } from "@traces-host/core-server/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import TracesCodePage from "@/app/code/page";
import { setServicesForTesting } from "@/server/context";
import { setErrorReportersForTesting } from "@/server/error-sink";
import { createUser, setup, teardown } from "../helpers";
import { recordingReporter } from "../mocks/reporter";

/** Server-render tests of /code, with the earn rates read from an in-memory database. */

let t: TestContext;
beforeEach(async () => {
  t = await setup();
});
afterEach(async () => {
  await teardown(t);
});

const render = async () => renderToStaticMarkup(await TracesCodePage());

async function setTerms(patch: {
  creditInputUsdPerMtok?: number | null;
  creditOutputUsdPerMtok?: number | null;
  creditMaxPerTraceUsd?: number | null;
  creditMaxPerWeekUsd?: number | null;
  creditMaxBalanceUsd?: number | null;
}) {
  const root = await createUser(t, "root", { admin: true });
  await t.services.inferenceAdmin.updateSettings({ userId: root.id, role: "admin" }, patch);
}

/** The "What you earn" section's markup, up to the next section. */
function earnSection(html: string): string {
  const m = /<section aria-labelledby="earn".*?<\/section>/s.exec(html);
  expect(m).not.toBeNull();
  return m![0];
}

/** Per table in the section (rates, then limits): [row label, amount cell] per row. */
function earnTables(section: string): [string, string][][] {
  return [...section.matchAll(/<table.*?<\/table>/gs)].map((t) =>
    [...t[0].matchAll(/<tr><th scope="row"[^>]*>(.*?)<\/th>.*?<\/td><td[^>]*>(.*?)<\/td>/g)].map(
      (m) => [m[1]!, m[2]!.replace(/<[^>]+>/g, "")],
    ),
  );
}

describe("/code", () => {
  it("renders the install command, the sign-in flow and the links people need", async () => {
    const html = await render();
    expect(html).toContain("<h1");
    expect(html).toContain("npm install -g @traces-host/code");
    expect(html).toContain("npm install -g @traces-host/code@latest");
    expect(html).toContain("npx @traces-host/cli upload &lt;session id&gt;");
    expect(html).toContain("Sign in with traces.host");
    for (const href of [
      "#earn",
      "/settings/usage",
      "/docs/cli",
      "/explore?agent=traces-code",
      "/terms",
      "/privacy",
      "/disclaimer",
      "https://www.npmjs.com/package/@traces-host/code",
      "https://github.com/traces-host/traces.host/tree/main/apps/agent",
    ]) {
      expect(html).toContain(`href="${href}"`);
    }
  });

  it("shows the admin-set rates and caps in two tables, exactly", async () => {
    await setTerms({
      creditInputUsdPerMtok: 0.075,
      creditOutputUsdPerMtok: 15,
      creditMaxPerTraceUsd: 5,
      creditMaxPerWeekUsd: 20.5,
      creditMaxBalanceUsd: 0.125,
    });
    const section = earnSection(await render());
    expect(section).toContain("What you earn");
    expect(earnTables(section)).toEqual([
      [
        ["Input", "$0.075"],
        ["Output", "$15.00"],
      ],
      [
        ["Per session", "$5.00"],
        ["Per week", "$20.50"],
        ["Balance", "$0.125"],
      ],
    ]);
  });

  it("shows Nothing for a blank or 0 rate and No limit for a blank cap", async () => {
    await setTerms({
      creditInputUsdPerMtok: null,
      creditOutputUsdPerMtok: 2.5,
      creditMaxPerWeekUsd: 10,
    });
    expect(earnTables(earnSection(await render()))).toEqual([
      [
        ["Input", "Nothing"],
        ["Output", "$2.50"],
      ],
      [
        ["Per session", "No limit"],
        ["Per week", "$10.00"],
        ["Balance", "No limit"],
      ],
    ]);
  });

  it("says earning is off, without tables, when both rates are blank or 0", async () => {
    const before = earnSection(await render()); // fresh settings: everything null
    expect(before).toContain("Earning credit is turned off right now");
    expect(before).not.toContain("<table");
    await setTerms({
      creditInputUsdPerMtok: 0,
      creditOutputUsdPerMtok: 0,
      creditMaxPerTraceUsd: 5,
    });
    const after = earnSection(await render());
    expect(after).toContain("Earning credit is turned off right now");
    expect(after).not.toContain("<table");
  });

  it("still renders the page when the rates can't be read", async () => {
    const reporter = recordingReporter();
    setErrorReportersForTesting({ server: reporter, client: recordingReporter() });
    setServicesForTesting({
      ...t.services,
      credit: {
        ...t.services.credit,
        earnTerms: async () => {
          throw new Error("db down");
        },
      },
    });
    const html = await render();
    expect(html).toContain("npm install -g @traces-host/code");
    const section = earnSection(html);
    expect(section).toContain("The current rates can&#x27;t be shown right now");
    expect(section).not.toContain("<table");
    expect(reporter.logs).toHaveLength(1);
    expect(reporter.logs[0]).toMatchObject({ msg: "[code] earn terms lookup failed" });
    expect(reporter.logs[0]?.err).toMatchObject({ message: "db down" });
    setErrorReportersForTesting(null);
  });
});
