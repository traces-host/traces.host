import { describe, expect, it } from "vitest";
import type { Detection } from "../src/detect/common.js";
import { detectGitPeople, detectServerRoots } from "../src/detect/paths.js";
import { ibanValid, luhn } from "../src/detect/pii.js";
import { scanText } from "../src/index.js";

const cats = (text: string) => scanText(text).map((f) => f.category);

describe("structured PII", () => {
  it.each([
    ["email", "mail me: maria.k+test@fastmail.com"],
    ["phone", "Call (415) 555-2671 tomorrow"],
    ["phone", "Kontakt: +49 30 901820"],
    ["phone", "phone: 650.253.0000"],
    ["ip", "ssh root@203.1.113.9"],
    ["ip", "client 81.2.69.160 connected"],
    ["ip", "inet6 2a03:2880:f12f:83:face:b00c:0:25de"],
    ["mac", "ether 3c:22:fb:1a:9e:04"],
    ["credit_card", "card 4532 0151 1283 0366"],
    ["ssn", "ssn: 219-09-9999"],
    ["iban", "IBAN DE44 5001 0517 5407 3249 31"],
    ["iban", "GB29NWBK60161331926819"],
    ["geo", "my location: 37.774929, -122.419416"],
    ["geo", '{"lat": 48.85837, "lng": 2.29448}'],
    ["address", "Send it to 1600 Amphitheatre Parkway, Mountain View, CA 94043"],
    ["address", "Hauptstraße 12, 10115 Berlin"],
  ])("detects %s in %s", (category, text) => {
    expect(cats(text)).toContain(category);
  });

  it.each([
    "version 1.2.3.4 of the agent",
    "Chrome/120.0.6099.129 Safari/537.36",
    "listening on 0.0.0.0:3000 and 127.0.0.1",
    "LAN 192.168.1.20, 10.0.0.7, 172.16.4.2, 169.254.1.1, 100.64.0.1",
    "dns 8.8.8.8 and 1.1.1.1",
    "docs use 192.0.2.10 and 2001:db8::1 and fe80::1",
    "released 2026-11-20 at 10:30:45",
    "src/http.ts:123:45 error",
    "test card 4242 4242 4242 4242",
    "order 1234567890123 shipped",
    "weights [0.123456, -0.654321]",
    "std::vector<int> and a::b::c",
    "time 12:30:45:10:20:30",
    "user@example.com and noreply@anthropic.com",
    "icon@2x.png",
    "pid 48213 port 5432",
    "commit 3 Way merge strategy",
    "fictional phone: call (415) 555-0137 or +44 7700 900123",
    "registry example IBAN GB82WEST12345698765432",
  ])("ignores %s", (text) => {
    expect(scanText(text)).toEqual([]);
  });

  it("validates checksums", () => {
    expect(luhn("4532015112830366")).toBe(true);
    expect(luhn("4532015112830367")).toBe(false);
    expect(ibanValid("DE89370400440532013000")).toBe(true);
    expect(ibanValid("DE89370400440532013001")).toBe(false);
  });
});

describe("people in git output", () => {
  const people = (text: string, gitContext = false) => {
    const out: Detection[] = [];
    detectGitPeople(text, gitContext, out);
    return [...new Set(out.map((d) => text.slice(d.start, d.end)))];
  };

  it("finds author lines and trailers in any text", () => {
    expect(
      people(
        "commit 3f9a1c2\nAuthor: Jamie Doakes <jamie@doakesworks.io>\n\n    Fix\n\n    Co-authored-by: Ana María O'Neil <ana@x.org>\n    Reviewed-by: Li Wei <li@y.cn>",
      ),
    ).toEqual(["Jamie Doakes", "Ana María O'Neil", "Li Wei"]);
    expect(people('{"message":"Fix\\n\\nSigned-off-by: Kofi Mensah <kofi@z.io>"}')).toEqual([
      "Kofi Mensah",
    ]);
    expect(cats("Signed-off-by: Kofi Mensah <kofi@mensah.dev>")).toEqual(["person", "email"]);
  });

  it("keeps bots, Claude and lines without an address", () => {
    expect(
      people(
        "Author: dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>\nCo-Authored-By: Claude Opus 4.5 <noreply@anthropic.com>\nCo-authored-by: GitHub <noreply@github.com>\nAuthor: Jamie Doakes. Reviewed by J. Doakes.",
      ),
    ).toEqual([]);
  });

  it("reads blame, shortlog, config and cat-file forms only in git context", () => {
    const blame = "^3f9a1c2 (Ana Ruiz 2026-11-20 10:00:00 +0000 12) const x = 1;";
    const shortlog =
      "Jamie Doakes (3):\n      fix a\n\n    12\tLi Wei\n     3\tKofi Mensah <k@m.io>";
    const config = "user.name=Ingrid Brennan\nauthor Tomasz Kowalski <t@k.pl> 1700000000 +0000";
    expect(people(blame)).toEqual([]);
    expect(people(blame, true)).toEqual(["Ana Ruiz"]);
    expect(people(shortlog, true)).toEqual(["Jamie Doakes", "Li Wei", "Kofi Mensah"]);
    expect(people(config, true)).toEqual(["Tomasz Kowalski", "Ingrid Brennan"]);
    expect(people("12\t3\tsrc/http.ts\n4\t0\tREADME.md", true)).toEqual([]);
  });
});

describe("server and mount roots", () => {
  const found = (text: string) => {
    const out: Detection[] = [];
    detectServerRoots(text, out);
    return out.map((d) => text.slice(d.start, d.end));
  };

  it.each([
    ["cd /srv/clientco/app && ls", ["clientco"]],
    ["/opt/acmecorp/bin/run", ["acmecorp"]],
    ["rsync -a /data/northwind-exports/ out/", ["northwind-exports"]],
    ["/mnt/jmarlow-nas/photos", ["jmarlow-nas"]],
    ["/media/jmarlow/USB/a.txt", ["jmarlow"]],
    ["cp a /Volumes/Jamie Backup/x", ["Jamie Backup"]],
    ["/var/www/acme-shop/public/index.php", ["acme-shop"]],
    ['{"path":"\\/srv\\/clientco\\/x"}', ["clientco"]],
  ])("finds the segment in %s", (text, expected) => {
    expect(found(text)).toEqual(expected);
  });

  it.each([
    "/opt/homebrew/bin/node",
    "/usr/local/bin/python3",
    "/opt/local/lib",
    "ls /Volumes/Macintosh HD/Users",
    "/Volumes/Macintosh HD - Data/private",
    "/mnt/c/Users/x",
    "/mnt/wsl/x",
    "/data/1/shard",
    "/mnt/disk2/x",
    "/var/www/html/index.php",
    "/srv/www/htdocs",
    'src="/media/logo.png"',
    "https://example.com/data/acme",
    "src/data/acme/fixtures.ts",
    "/opt/conda/envs/x",
    "/opt/hostedtoolcache/node/20",
  ])("keeps %s", (text) => {
    expect(found(text)).toEqual([]);
  });

  it("redacts the segment through the scanner", () => {
    expect(cats("deployed to /srv/clientco/releases/42")).toContain("path");
  });
});

describe("bare hex keys", () => {
  const hex = (n: number, seed: number) => {
    let s = "";
    for (let i = 0; s.length < n; i++)
      s += ((seed * 31 + i * 17 + ((i * i) % 13)) % 16).toString(16);
    return /\d/.test(s) && /[a-f]/.test(s) ? s : `a1${s.slice(2)}`;
  };
  const rules = (text: string) => scanText(text).map((f) => f.rule);

  it.each([
    [`curl "https://api.weatherly.io/v2?q=x&key=`, hex(32, 1), `"`],
    ["X-Api: ", hex(32, 2), ""],
    [`client = Client("`, hex(48, 3), `")`],
    ["export WEATHER=", hex(64, 4), ""],
  ])("redacts %s<hex>", (head, value, tail) => {
    const text = `${head}${value}${tail}`;
    const covered = scanText(text).some(
      (f) => f.start <= head.length && f.end >= head.length + value.length,
    );
    expect(covered).toBe(true);
    expect(rules(`note: ${value}`)).toContain("entropy-hex");
  });

  it.each([
    `MD5 (a.tar) = ${hex(32, 5)}`,
    `ETag: "${hex(32, 6)}"`,
    `{"_id": "${hex(32, 7)}"}`,
    `"requestId": "${hex(32, 8)}"`,
    `"uuid": "${hex(32, 9)}"`,
    `${hex(64, 10)}  dist/app.js`,
    `x=${hex(40, 11)}`,
    `value ${hex(32, 12)}`,
    `digest: ${hex(64, 13)}`,
    `objectId: "${hex(32, 14)}"`,
    `cache-key=${hex(36, 15)}`,
  ])("keeps %s", (text) => {
    expect(rules(text)).not.toContain("entropy-hex");
  });
});
