import { describe, expect, it } from "vitest";
import type { Detection } from "../src/detect/common.js";
import { compileHints } from "../src/detect/hints.js";
import {
  detectNameArgument,
  detectStructuredNames,
  nameKeyKind,
  personSpan,
} from "../src/detect/structured-names.js";
import { redactTrace } from "../src/index.js";
import { assistant, hints, texts, tool, trace, user } from "./helpers.js";

const H = compileHints(hints());

function names(text: string, h = H): string[] {
  const out: Detection[] = [];
  detectStructuredNames(text, h, out);
  return out.map((d) => text.slice(d.start, d.end));
}

describe("structured names: keys and values", () => {
  it("classifies name-like keys", () => {
    expect(nameKeyKind("name")).toBe("multi");
    expect(nameKeyKind("firstName")).toBe("single");
    expect(nameKeyKind("Full Name")).toBe("single");
    expect(nameKeyKind("author")).toBe("single");
    expect(nameKeyKind("assignees")).toBe("multi");
    expect(nameKeyKind("customer_name")).toBe("single");
    expect(nameKeyKind("emergency_contact_name")).toBe("multi");
    expect(nameKeyKind("project_name")).toBeNull();
    expect(nameKeyKind("branchName")).toBeNull();
    expect(nameKeyKind("file_name")).toBeNull();
    expect(nameKeyKind("status")).toBeNull();
  });

  it("accepts person-like values and rejects the rest", () => {
    const yes = [
      "Bartholomew Ferreira-Vasquez",
      "Thaddeus O'Brien",
      "J. Doakes",
      "Ludwig van Beethoven",
      "José Álvarez",
      "Ruby Chen",
      "Julia McDonald",
      "Abernathy, Thaddeus",
    ];
    for (const v of yes) expect(personSpan(v, "multi"), v).not.toBeNull();
    const no = [
      "lodash",
      "Build and test",
      "Build And Test",
      "Set Up Node",
      "Run Tests",
      "Install Dependencies",
      "GitHub Actions",
      "React Router",
      "Google Chrome",
      "Visual Studio Code",
      "Admin User",
      "John Doe",
      "API Gateway",
      "@traces-host/cli",
      "ACTIVE",
      "Active",
      "Pending Review",
      "v1.2.3",
      "Bartholomew",
      "A B C D E F",
    ];
    for (const v of no) expect(personSpan(v, "multi"), v).toBeNull();
    expect(personSpan("Bartholomew", "single")).not.toBeNull();
    expect(personSpan("Admin", "single")).toBeNull();
    expect(personSpan("Anthropic", "single")).toBeNull();
  });

  it("keeps an author's email and URL out of the name span", () => {
    const v = "Bartholomew Abernathy <bart@fastmail.com> (https://bart.dev)";
    const s = personSpan(v, "single")!;
    expect(v.slice(s.start, s.end)).toBe("Bartholomew Abernathy");
  });
});

describe("structured names: JSON", () => {
  it("finds names under name-like keys in JSON, escaped JSON and JS literals", () => {
    expect(
      names('{"id": 7, "name": "Bartholomew Ferreira", "company": "ClientCo", "status": "Active"}'),
    ).toEqual(["Bartholomew Ferreira"]);
    expect(names('{"user":{"login":"bferreira","name":"Radomir Zubrowski"}}')).toEqual([
      "Radomir Zubrowski",
    ]);
    expect(names('{\\"assignee\\": \\"Ottoline Brennagh\\"}')).toEqual(["Ottoline Brennagh"]);
    expect(names("{'first_name': 'Quillon', 'last_name': 'Vantongeren'}")).toEqual([
      "Quillon",
      "Vantongeren",
    ]);
    expect(names('db.insert(users).values({ name: "Xiomara Ruiz-Okoro" })')).toEqual([
      "Xiomara Ruiz-Okoro",
    ]);
    expect(names('{"reviewers": ["Ada Lovelace", "Grace Hopper", "octocat"]}')).toEqual([
      "Ada Lovelace",
      "Grace Hopper",
    ]);
    expect(names('{"name": "Jos\\u00e9 \\u00c1lvarez"}')).toEqual(["Jos\\u00e9 \\u00c1lvarez"]);
  });

  it("leaves package, CI and enum values alone", () => {
    expect(names('{"name":"lodash","version":"4.17.21"}')).toEqual([]);
    expect(
      names(
        '{\n  "name": "@acme/web",\n  "private": true,\n  "author": "Vercel",\n  "scripts": {"build": "next build"}\n}',
      ),
    ).toEqual([]);
    expect(
      names(
        '{"jobs":[{"name":"Build and test","conclusion":"success"},{"name":"Lint","status":"completed"}]}',
      ),
    ).toEqual([]);
    expect(names('{"user": "Admin", "role": "Owner", "name": "Default"}')).toEqual([]);
    expect(names('{"displayName": "GitHub Actions", "login": "github-actions[bot]"}')).toEqual([]);
  });

  it("uses the identity hint's placeholder for the uploader's own name", () => {
    const h = compileHints(hints({ fullNames: ["Jamie Doakes"] }));
    const out: Detection[] = [];
    detectStructuredNames('{"name": "Jamie Doakes"}', h, out);
    expect(out[0]).toMatchObject({ label: "PERSON", persona: true, key: "jamie doakes" });
  });

  it("respects the allowlist", () => {
    const h = compileHints(hints({ allow: ["Ada Lovelace"] }));
    expect(names('{"name": "Ada Lovelace"}', h)).toEqual([]);
  });
});

describe("structured names: tables", () => {
  it("redacts name columns of psql output", () => {
    const text = [
      " id |        name         |          email",
      "----+---------------------+------------------------",
      "  1 | Bartholomew Ferreira | bart@fastmail.com",
      "  2 | Widget Co            | ops@widget.io",
      "  4 | Pro Plan             | -",
      "  3 | thaddeus             | t@proton.me",
      "(4 rows)",
    ].join("\n");
    expect(names(text)).toEqual(["Bartholomew Ferreira"]);
  });

  it("redacts name columns of MySQL and Markdown tables", () => {
    const mysql = [
      "+----+------------------+-----------+",
      "| id | customer_name    | city      |",
      "+----+------------------+-----------+",
      "|  1 | Radomir Abernathy | Lisbon    |",
      "|  2 | Ottoline Brennagh | Porto     |",
      "+----+------------------+-----------+",
      "2 rows in set (0.00 sec)",
    ].join("\n");
    expect(names(mysql)).toEqual(["Radomir Abernathy", "Ottoline Brennagh"]);
    const md = "| Author | Commits |\n|---|---:|\n| Quillon Zubrowski | 12 |\n| dependabot | 3 |";
    expect(names(md)).toEqual(["Quillon Zubrowski"]);
  });

  it("redacts psql expanded records", () => {
    const text =
      "-[ RECORD 1 ]----------------\nid    | 1\nname  | Xiomara Vantongeren\nplan  | Pro";
    expect(names(text)).toEqual(["Xiomara Vantongeren"]);
  });

  it("redacts name columns of CSV and TSV", () => {
    const csv =
      'id,first_name,last_name,email\n1,Thaddeus,Abernathy,t@proton.me\n2,"Ruiz-Okoro",Xiomara,x@y.io';
    expect(names(csv)).toEqual(["Thaddeus", "Abernathy", "Ruiz-Okoro", "Xiomara"]);
    const tsv = "Name\tRole\nOttoline Brennagh\tEngineer\n";
    expect(names(tsv)).toEqual(["Ottoline Brennagh"]);
  });

  it("leaves tables without person names alone", () => {
    const text = [
      " name          | version | license",
      "---------------+---------+--------",
      " react         | 19.0.0  | MIT",
      " Next.js       | 15.1.0  | MIT",
      " React Router  | 7.0.0   | MIT",
    ].join("\n");
    expect(names(text)).toEqual([]);
    expect(names("name,version\nlodash,4.17.21\nzod,3.23.8\n")).toEqual([]);
    expect(names("| Step | Status |\n|---|---|\n| Run Tests | ok |")).toEqual([]);
  });
});

describe("structured names: arguments", () => {
  it("checks the value of a name-like argument", () => {
    const out: Detection[] = [];
    detectNameArgument("Bartholomew Ferreira", "issue.assignee", H, out);
    detectNameArgument("Grace Hopper", "reviewers[1]", H, out);
    detectNameArgument("Build And Test", "job.name", H, out);
    detectNameArgument("Falcon Api", "project_name", H, out);
    expect(out.map((d) => d.rule)).toEqual(["structured-name-arg", "structured-name-arg"]);
  });
});

describe("structured names in the pipeline", () => {
  it("redacts names in tool results and arguments, and the same names elsewhere", async () => {
    const t = trace([
      user("Who owns ticket 42?"),
      ...tool(
        "mcp__github__get_issue",
        "mcp",
        { owner: "acme", repo: "api", issue_number: 42 },
        '{"number":42,"title":"Fix retries","user":{"login":"bferreira","name":"Bartholomew Ferreira"},"assignee":{"name":"Ottoline Brennagh"}}',
      ),
      ...tool(
        "Bash",
        "shell",
        { command: "psql -c 'select id, name from customers limit 2'" },
        " id |       name\n----+--------------------\n  1 | Radomir Zubrowski\n  2 | Quillon Abernathy\n(2 rows)",
      ),
      ...tool(
        "mcp__linear__update_issue",
        "mcp",
        { id: "ENG-1", assignee: "Radomir Zubrowski" },
        "ok",
      ),
      assistant("Bartholomew Ferreira opened it; Ottoline Brennagh owns it."),
    ]);
    const r = await redactTrace(t, { hints: hints(), mode: "client", nerOptOut: true });
    const all = JSON.stringify(r.trace);
    for (const n of [
      "Bartholomew Ferreira",
      "Ottoline Brennagh",
      "Radomir Zubrowski",
      "Quillon Abernathy",
    ])
      expect(all).not.toContain(n);
    expect(all).toContain("bferreira"); // handles are not names
    expect(texts(r.trace).at(-1)).toBe(
      "[REDACTED_PERSON_1] opened it; [REDACTED_PERSON_2] owns it.",
    );
    expect(r.report.counts.person).toBeGreaterThanOrEqual(6);
    // Medium confidence: redacted, never blocking.
    expect(r.blocked).toBe(false);
  });

  it("doesn't touch structured names in prompts (NER's job) or single words elsewhere", async () => {
    const t = trace([
      user('{"name": "Bartholomew Ferreira"}'),
      ...tool("Bash", "shell", { command: "cat users.json" }, '{"first_name": "Thaddeus"}'),
      assistant("Thaddeus is fine."),
    ]);
    const r = await redactTrace(t, { hints: hints(), mode: "client", nerOptOut: true });
    expect(texts(r.trace)).toEqual([
      '{"name": "Bartholomew Ferreira"}',
      '{"first_name": "[REDACTED_PERSON_1]"}',
      "Thaddeus is fine.",
    ]);
  });
});

describe("structured names: any case under person keys (§R16)", () => {
  it("accepts all-caps and lowercase names under unambiguous person keys", () => {
    expect(names('{"cardholder_name":"BARTHOLOMEW FERREIRA"}')).toEqual(["BARTHOLOMEW FERREIRA"]);
    expect(names('{"FIRSTNAME":"BARTHOLOMEW","LASTNAME":"FERREIRA"}')).toEqual([
      "BARTHOLOMEW",
      "FERREIRA",
    ]);
    expect(
      names('{"fullname": "bartholomew ferreira", "displayName": "ottoline brennagh"}'),
    ).toEqual(["bartholomew ferreira", "ottoline brennagh"]);
    expect(names("ID,NAME,EMAIL\n1,BARTHOLOMEW FERREIRA,b@x.io\n2,ACME CORP,ops@acme.io")).toEqual([
      "BARTHOLOMEW FERREIRA",
    ]);
    expect(
      names(" id |      name\n----+---------------------\n  1 | bartholomew ferreira\n(1 row)"),
    ).toEqual(["bartholomew ferreira"]);
    expect(nameKeyKind("givenname")).toBe("single");
    expect(nameKeyKind("familyname")).toBe("single");
  });

  it("keeps common words, acronyms and single words in other cases", () => {
    expect(names('{"first_name":"string","last_name":"none","full_name":"TEST USER"}')).toEqual([]);
    expect(names('{"name":"API GATEWAY","author":"VERCEL","owner":"max retries"}')).toEqual([]);
    expect(names('{"name":"lodash utils"}')).toEqual([]);
    expect(names("NAME,STATUS\nWEB,RUNNING\nBUILD AND TEST,OK")).toEqual([]);
  });
});

describe("structured names: placeholder phrases (§R16)", () => {
  it("doesn't take common phrases under a name key for a person", () => {
    for (const v of [
      "Hello World",
      "San Francisco",
      "Getting Started",
      "Rich Text",
      "Material Icons",
      "Roboto Mono",
      "Stack Overflow",
      "Hacker News",
      "Breaking Change",
      "Needs Repro",
    ])
      expect(names(`{"name": "${v}"}`), v).toEqual([]);
  });

  it("spreads a name only when it reads as a person", async () => {
    const t = trace([
      ...tool(
        "Bash",
        "shell",
        { command: "curl -s localhost:3000/api/x" },
        '[{"name":"Hello World"},{"name":"Grace Period"},{"full_name":"Rose Hunter"},{"name":"Ottoline Brennagh"}]',
      ),
      ...tool(
        "Edit",
        "edit",
        { file_path: "src/app.py", old_string: 'h1 = "Hello World"', new_string: 'h1 = "Hi"' },
        "ok",
      ),
      assistant("Grace Period ends; Rose Hunter and ottoline brennagh signed up."),
    ]);
    const r = await redactTrace(t, { hints: hints(), mode: "client", nerOptOut: true });
    const call = r.trace.messages[0]!.content.find((p) => p.type === "tool_call");
    expect(call).toBeDefined();
    const edit = r.trace.messages[2]!.content.find((p) => p.type === "tool_call")!;
    expect(edit.type === "tool_call" && edit.arguments.old_string).toBe('h1 = "Hello World"');
    expect(texts(r.trace).at(-1)).toBe(
      "Grace Period ends; [REDACTED_PERSON_2] and [REDACTED_PERSON_3] signed up.",
    );
  });
});

describe("structured names: first and last names elsewhere (§R16)", () => {
  it("redacts the pair and the surname in any order, case and spacing", async () => {
    const t = trace([
      ...tool(
        "Bash",
        "shell",
        { command: "curl -s localhost:3000/api/customers/7" },
        '{"id":7,"first_name":"Bartholomew","last_name":"Ferreira","plan":"pro"}',
      ),
      ...tool(
        "Bash",
        "shell",
        { command: "cat notes.txt" },
        "Ferreira, Bartholomew\nBARTHOLOMEW FERREIRA\nBartholomew\nFerreira\nTo: Bartholomew\\nFerreira",
      ),
      assistant("Bartholomew Ferreira's account was flagged. Ferreira confirmed the change."),
    ]);
    const r = await redactTrace(t, { hints: hints(), mode: "client", nerOptOut: true });
    const all = JSON.stringify(r.trace);
    expect(all).not.toMatch(/ferreira/i);
    expect(all).not.toMatch(/bartholomew\s*\\*n?\s*ferreira/i);
    expect(texts(r.trace).at(-1)).toMatch(
      /^\[REDACTED_PERSON_\d+\]'s account was flagged\. \[REDACTED_PERSON_\d+\] confirmed the change\.$/,
    );
    expect(r.blocked).toBe(false);
  });

  it("pairs names from CSV rows, psql records and SQL inserts", () => {
    const pairs: string[] = [];
    const sink = { name: () => {}, pair: (f: string, l: string) => pairs.push(`${f} ${l}`) };
    const run = (text: string) => detectStructuredNames(text, H, [], sink);
    run("id,first_name,last_name\n1,Bartholomew,Ferreira\n2,Ottoline,Brennagh");
    run(
      "-[ RECORD 1 ]----\nfirstname | Radomir\nlastname  | Zubrowski\n-[ RECORD 2 ]----\nfirstname | Quillon",
    );
    run(
      "INSERT INTO users (id, first_name, last_name) VALUES (1, 'Thaddeus', 'Abernathy'), (2, 'Xiomara', 'Vantongeren');",
    );
    run('[{"first_name":"Quillon"},{"last_name":"Abernathy"}]');
    expect(pairs).toEqual([
      "Bartholomew Ferreira",
      "Ottoline Brennagh",
      "Radomir Zubrowski",
      "Thaddeus Abernathy",
      "Xiomara Vantongeren",
    ]);
  });

  it("spreads a surname alone only from a surname key, and never a common word", async () => {
    const t = trace([
      ...tool(
        "Bash",
        "shell",
        { command: "cat users.json" },
        '[{"first_name":"Thaddeus","last_name":"Baker"},{"last_name":"Zubrowski"}]',
      ),
      assistant("The baker job ran; Zubrowski and Thaddeus are fine."),
    ]);
    const r = await redactTrace(t, { hints: hints(), mode: "client", nerOptOut: true });
    expect(texts(r.trace).at(-1)).toBe(
      "The baker job ran; [REDACTED_PERSON_3] and Thaddeus are fine.",
    );
  });

  it("spreads JSON-escaped names decoded and as written", async () => {
    const t = trace([
      ...tool("Bash", "shell", { command: "cat a.json" }, '{"name": "Jos\\u00e9 \\u00c1lvarez"}'),
      ...tool(
        "Bash",
        "shell",
        { command: "cat b.json" },
        '{"note": "ask Jos\\u00e9 \\u00c1lvarez"}',
      ),
      assistant("José Álvarez approved it."),
    ]);
    const r = await redactTrace(t, { hints: hints(), mode: "client", nerOptOut: true });
    const out = texts(r.trace);
    expect(out.join("\n")).not.toMatch(/lvarez/);
    expect(out.at(-1)).toBe("[REDACTED_PERSON_1] approved it.");
  });
});

describe("structured names: YAML, TOML, keyword arguments and SQL (§R16)", () => {
  it("finds names in unquoted and `=` forms", () => {
    expect(
      names("title: Retry\nauthor: Bartholomew Ferreira  # maintainer\ndate: 2026-11-02"),
    ).toEqual(["Bartholomew Ferreira"]);
    expect(names("reviewers:\n  - name: Ottoline Brennagh\n    role: lead")).toEqual([
      "Ottoline Brennagh",
    ]);
    expect(
      names(
        '[package]\nname = "falcon"\nauthors = ["Radomir Zubrowski <r@z.io>", "Quillon Abernathy"]',
      ),
    ).toEqual(["Radomir Zubrowski", "Quillon Abernathy"]);
    expect(
      names('[[tool.poetry.authors]]\nx = {name = "Thaddeus Vantongeren", email = "t@v.io"}'),
    ).toEqual(["Thaddeus Vantongeren"]);
    expect(names('user = User(name="Xiomara Ruiz-Okoro", age=31)')).toEqual(["Xiomara Ruiz-Okoro"]);
    expect(names('export GIT_AUTHOR_NAME="Bartholomew Ferreira"')).toEqual([
      "Bartholomew Ferreira",
    ]);
    expect(
      names(
        "INSERT INTO customers (id, full_name, email, plan) VALUES\n  (1, 'Bartholomew Ferreira', 'b@f.io', 'pro'),\n  (2, 'O''Brien Thaddeus', NULL, lower('PRO'));",
      ),
    ).toEqual(["Bartholomew Ferreira", "O''Brien Thaddeus"]);
  });

  it("leaves CI names, code and other inserts alone", () => {
    expect(
      names(
        "name: Build And Test\non: push\njobs:\n  test:\n    steps:\n      - name: Checkout Code\n      - name: Setup Node\n      - name: Lighthouse CI",
      ),
    ).toEqual([]);
    expect(
      names('greeting = "Hello World"\nname = "Hello World"\nif name == "Ada Lovelace": pass'),
    ).toEqual([]);
    expect(names("const name = getName(); x(name = 'Pro Plan')")).toEqual([]);
    expect(
      names("INSERT INTO plans (id, name, price) VALUES (1, 'Pro Plan', 20), (2, 'Starter', 0);"),
    ).toEqual([]);
    expect(names("INSERT INTO events (id, payload) VALUES (1, 'Bartholomew Ferreira')")).toEqual(
      [],
    );
  });
});
