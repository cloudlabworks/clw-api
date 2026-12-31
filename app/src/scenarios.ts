import type { CheckReport, RoleDoc } from "./api";

export const host = "https://api.cloudlabworks.dev";
export const scenarios = [
  {
    id: "restore", group: "Evidence", title: "Did the restore work?",
    reason: "A nightly job says the backup completed. Before closing the ticket, check whether the evidence also covers a successful restore.",
    look: "Run the backup log, then switch to the restore log. Compare the missing words and the artifacts the checker recognizes.",
    claim: "Backup restore check passed",
    samples: [
      ["Backup only", "The backup finished last night."],
      ["Claim repeated", "The backup restore check passed."],
      ["Restore log", "Backup restore check passed at 2026-12-12T10:30:00Z. Report /tmp/example/restore.log, exit code 0."],
    ],
  },
  {
    id: "release", group: "Evidence", title: "Was it production?",
    reason: "A deployment bot reports success, but its log names staging. See how a plausible receipt can still point to the wrong environment.",
    look: "Look for production in missing_terms, even if the verdict is supported. Compare the environment and build with the intended target before you close the release.",
    claim: "Deployed storefront to production",
    samples: [
      ["Staging log", "Deployed storefront to staging at 2026-12-20T18:00:00Z. GET /healthz returned 200."],
      ["Claim repeated", "Deployed storefront to production."],
      ["Production log", "Deployed storefront to production at 2026-12-20T18:10:00Z. GET /healthz returned 200 for build 53f1abc."],
    ],
  },
  {
    id: "aws", group: "NC2 permissions", title: "Plan AWS onboarding",
    reason: "Prepare a review for Nutanix Cloud Clusters (NC2). Separate the managed policies named for the onboarding user from the roles the setup process creates.",
    look: "Compare managed_policies with roles_created. An empty permissions array here does not mean onboarding needs no access.",
    paths: ["/v1/nc2/permissions/aws/onboarding-user"],
  },
  {
    id: "azure", group: "NC2 permissions", title: "Review Azure storage",
    reason: "An access review asks which storage operations the NC2 application lists. Find them without reading the entire role definition.",
    look: "Filter by Microsoft.Storage, then try Microsoft.Compute. Actions and dataActions cover different operations. Keep the exclusion lists with them.",
    paths: ["/v1/nc2/permissions/azure/nc2-app"],
  },
  {
    id: "gcp", group: "NC2 permissions", title: "Compare Google Cloud roles",
    reason: "The console and cluster nodes use different service accounts. Compare their documented requirements before preparing separate review tickets.",
    look: "The two requests run together. Compare the shared entries and the differences. Review optional entries separately.",
    paths: ["/v1/nc2/permissions/gcp/console-sa","/v1/nc2/permissions/gcp/nodes-sa"],
  },
  {
    id: "inventory", group: "NC2 permissions", title: "Check the source dates",
    reason: "Before using a saved checklist, find the available clouds, actors and role names and check when the API last fetched each source page.",
    look: "Compare the documentation revision with the fetch date. Follow the source link to see whether the documentation changed since the snapshot.",
    paths: ["/v1/nc2/permissions"],
  },
  {
    id: "health", group: "Service", title: "Check API availability",
    reason: "Before starting a script, check whether the public service responds and which version it reports.",
    look: "A healthy response only checks this service. Run the specific request your workflow needs as well.",
    paths: ["/healthz"],
  },
] as const;

export type Scenario = (typeof scenarios)[number];
export type Example = { path: string; body?: { claim: string; evidence: string } };
export type Language = "cURL" | "JavaScript" | "Python";

export function selectScenario(hash: string): Scenario {
  const id = hash.split("/")[2]?.split("?")[0];
  return scenarios.find(s => s.id === id) ?? scenarios[0];
}

export function requests(s: Scenario, sample = 0): Example[] {
  if ("samples" in s) return [{ path: "/v1/receipts/check", body: { claim: s.claim, evidence: (s.samples[sample] ?? s.samples[0])[1] } }];
  return s.paths.map(path => ({ path }));
}

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
export function snippet(calls: Example[], lang: Language): string {
  const lines: string[] = [];
  if (lang === "Python") lines.push("import json", "from urllib.request import Request, urlopen", "");
  for (const [i,call] of calls.entries()) {
    const url = host + call.path;
    const body = call.body && JSON.stringify(call.body);
    const name = calls.length === 1 ? "result" : i === 0 ? "consoleRole" : "nodesRole";
    if (lang === "cURL") {
      lines.push(`curl -fsS ${quote(url)}` + (body ? " \\\n  -H 'Content-Type: application/json' \\\n  --data " + quote(body) : "") + " && printf '\\n'");
    } else if (lang === "JavaScript") {
      const opt = body ? `, {\n  method: "POST",\n  headers: { "Content-Type": "application/json" },\n  body: JSON.stringify(${body})\n}` : "";
      lines.push(`const res${i} = await fetch(${JSON.stringify(url)}${opt});`,
        `if (!res${i}.ok) throw new Error("HTTP " + res${i}.status);`,
        `const ${name} = await res${i}.json();`, `console.log(${name});`);
    } else {
      const extra = body ? `,\n    data=json.dumps(${body}).encode("utf-8"),\n    headers={"Content-Type": "application/json"}` : "";
      lines.push(`req = Request(${JSON.stringify(url)}${extra})`, "with urlopen(req, timeout=15) as response:",
        `    ${name} = json.load(response)`, `print(json.dumps(${name}, indent=2))`);
    }
    lines.push("");
  }
  if (calls.length === 2 && lang === "JavaScript") lines.push(
    "const nodes = new Set(nodesRole.lists.permissions);",
    "console.log(consoleRole.lists.permissions.filter(p => nodes.has(p)));");
  if (calls.length === 2 && lang === "Python") lines.push(
    'print(sorted(set(consoleRole["lists"]["permissions"]) & set(nodesRole["lists"]["permissions"])))');
  // Show the decision field as well as the complete response.
  const path = calls[0]?.path;
  if (lang === "JavaScript") {
    if (path === "/v1/receipts/check") lines.push("console.log(result.verdict, result.missing_terms, result.flags);");
    if (path === "/v1/nc2/permissions") lines.push(
      "for (const cloud of result.clouds) {",
      "  for (const role of cloud.roles) console.log(cloud.cloud, role.role, role.source.fetched);", "}");
    if (path?.includes("/azure/")) lines.push(
      "for (const [group, entries] of Object.entries(result.lists)) {",
      '  console.log(group, entries.filter(p => p.startsWith("Microsoft.Storage/")));', "}");
    if (path?.includes("/aws/")) lines.push("console.log(result.lists.managed_policies, result.lists.roles_created);");
  }
  if (lang === "Python") {
    if (path === "/v1/receipts/check") lines.push('print(result["verdict"], result["missing_terms"], result["flags"])');
    if (path === "/v1/nc2/permissions") lines.push(
      'for cloud in result["clouds"]:', '    for role in cloud["roles"]:',
      '        print(cloud["cloud"], role["role"], role["source"]["fetched"])');
    if (path?.includes("/azure/")) lines.push(
      'for group, entries in result["lists"].items():',
      '    print(group, [p for p in entries if p.startswith("Microsoft.Storage/")])');
    if (path?.includes("/aws/")) lines.push('print(result["lists"]["managed_policies"], result["lists"]["roles_created"])');
  }
  return lines.join("\n").trim();
}

export function compareRoles(consoleRole: Pick<RoleDoc, "lists">, nodesRole: Pick<RoleDoc, "lists">) {
  const a = new Set(consoleRole.lists["permissions"] ?? []);
  const b = new Set(nodesRole.lists["permissions"] ?? []);
  return [
    ["Shared", [...a].filter(p => b.has(p))],
    ["Console only", [...a].filter(p => !b.has(p))],
    ["Nodes only", [...b].filter(p => !a.has(p))],
    ["Optional for console", consoleRole.lists["optional"] ?? []],
    ["Optional for nodes", nodesRole.lists["optional"] ?? []],
  ] as const;
}

export function explainReceipt(report: Pick<CheckReport, "flags" | "missing_terms" | "verdict">): string {
  if (report.missing_terms.includes("production"))
    return "Check the target. The log names staging and omits production. Confirm the live environment and the deployed build independently.";
  if (report.missing_terms.includes("restore"))
    return "Backup completion leaves the restore unverified. Ask for a restore test and its output.";
  if (report.flags.some(f => f.code === "no_artifact"))
    return "The log repeats the claim. Add a dated check or a reference to the test output.";
  return report.verdict === "supported" ? "The text passed the checks. Verify the underlying artifact before relying on the claim." :
    "Review the flags and missing terms before accepting this handoff.";
}
