import "./playground.css";
import { ApiError, request, type CheckReport, type PermissionsIndex, type RoleDoc, type Source } from "./api";
import { h } from "./dom";
import { filterLists } from "./filter";
import { compareRoles, explainReceipt, requests, scenarios, selectScenario, snippet, type Language, type Scenario } from "./scenarios";

function source(info: Source) {
  const url = new URL(info.url);
  const name = url.protocol === "https:" && url.hostname === "portal.nutanix.com"
    ? h("a", { href: url.href, target: "_blank", rel: "noopener noreferrer" }, "Nutanix source ↗")
    : "Documentation";
  return h("p", { class: "pg-source" }, name,
    ` · Updated ${info.doc_last_updated} · Fetched ${info.fetched.slice(0,10)}`);
}

function group(label: string, rows: readonly string[], open = false) {
  return h("details", { class: "pg-items", open },
    h("summary", {}, `${label} · ${rows.length}`),
    rows.length ? h("ul", {}, ...rows.map(text => h("li", {}, h("code", {}, text)))) :
      h("p", {}, "No entries in this selection."));
}

function showResult(s: Scenario, data: unknown[], out: HTMLElement) {
  if ("samples" in s) {
    const r = data[0] as CheckReport;
    out.append(
      h("div", { class: "pg-verdict" }, "API verdict ", h("strong", { "data-verdict": r.verdict }, r.verdict)),
      h("p", { class: "pg-meaning" }, explainReceipt(r)),
      h("dl", { class: "pg-facts" },
        h("dt", {}, "Missing terms"), h("dd", {}, r.missing_terms.join(", ") || "None"),
        h("dt", {}, "Artifact types"), h("dd", {}, r.artifacts.join(", ") || "None"),
        h("dt", {}, "Flags"), h("dd", {}, r.flags.map(f => f.code).join(", ") || "None")),
      h("p", { class: "pg-note" }, "The checker reads the text you send. It cannot contact the system or confirm that a log is genuine. ",
        h("a", { href: "#/receipts" }, "Check a redacted example of your own →")));
  } else if (s.id === "health") {
    const r = data[0] as { status: string; service: string; version: string };
    out.append(h("p", { class: "pg-meaning" }, `${r.service} · ${r.status} · version ${r.version}`));
  } else if (s.id === "inventory") {
    const index = data[0] as PermissionsIndex;
    for (const cloud of index.clouds) for (const role of cloud.roles) {
      out.append(h("div", { class: "pg-role" },
        h("strong", {}, `${cloud.cloud.toUpperCase()} / ${role.role}`), ` · ${role.count} entries`, source(role.source)));
    }
  } else {
    const a = data[0] as RoleDoc;
    if (s.id === "gcp") {
      const b = data[1] as RoleDoc;
      const groups = compareRoles(a, b);
      out.append(h("p", { class: "pg-meaning" }, `${groups[0][1].length} permissions appear in both required lists. Optional items are shown separately.`),
        ...groups.map(([key, rows]) => group(key, rows)));
      if (JSON.stringify(a.source) !== JSON.stringify(b.source)) out.append(source(b.source));
    } else if (s.id === "azure") {
      const input = h("input", { type: "search", value: "Microsoft.Storage", id: "pg-query" });
      const results = h("div", { "aria-live": "polite" });
      const update = () => {
        const pairs = Object.entries(filterLists(a.lists, input.value));
        const n = pairs.reduce((sum, [, rows]) => sum + rows.length, 0);
        results.replaceChildren(h("p", {}, `${n} of ${a.count} entries match. The filter runs in your browser.`),
          ...pairs.map(([key, rows]) => group(key, rows, rows.length > 0 && rows.length < 12)));
      };
      input.addEventListener("input", update);
      out.append(h("label", { for: input.id }, "Filter the Azure response"), input, results);
      update();
    } else {
      out.append(h("p", { class: "pg-meaning" }, "The onboarding user and the roles created during setup are separate parts of the checklist."),
        ...Object.entries(a.lists).map(([key, rows]) => group(key.replaceAll("_", " "), rows, rows.length > 0)));
    }
    out.append(source(a.source));
  }
  if (s.group === "NC2 permissions") {
    out.append(h("p", { class: "pg-note" }, "This is a documentation snapshot. It cannot inspect or change your cloud account. Verify the source before making changes. ",
      h("a", { href: "#/permissions" }, "Open the full role explorer →")));
  }
}

function codeBlock(getText: () => string, label: string) {
  const pre = h("pre", { tabindex: 0, "aria-label": label }, h("code", {}, getText()));
  const copy = h("button", { type: "button", class: "pg-copy", "aria-label": "Copy " + label }, "Copy");
  const note = h("span", { role: "status", class: "pg-copy-note" });
  copy.addEventListener("click", async () => {
    const text = getText();
    try {
      await navigator.clipboard.writeText(text);
      if (getText() === text) note.textContent = "Copied";
    } catch { note.textContent = "Select the code to copy it."; }
  });
  return { pre, copy: h("div", { class: "pg-copy-wrap" }, note, copy),
    update: () => { note.textContent = ""; pre.replaceChildren(h("code", {}, getText())); } };
}

export function renderPlayground(root: HTMLElement) {
  const scenario = selectScenario(location.hash);
  const menu = h("div", { class: "pg-menu" });
  const select = h("select", { id: "pg-choice", "aria-label": "Choose an example" });
  let lastGroup = "";
  for (const item of scenarios) {
    if (item.group !== lastGroup) {
      menu.append(h("h2", {}, item.group));
      lastGroup = item.group;
    }
    menu.append(h("a", { href: "#/playground/" + item.id, "aria-current": item === scenario ? "page" : undefined },
      item.title, h("span", { "aria-hidden": "true" }, "→")));
    select.append(h("option", { value: item.id, selected: item === scenario }, item.title));
  }
  select.addEventListener("change", () => { location.hash = "/playground/" + select.value; });

  let sample = 0;
  let revision = 0;
  let language: Language = "cURL";
  let controller: AbortController | undefined;
  const calls = () => requests(scenario, sample);
  const response = h("div", { class: "pg-response", hidden: true });
  const label = scenario.id === "gcp" ? "Run both requests" : "Run request";
  const run = h("button", { class: "pg-run", type: "button", "aria-label": label }, label);
  const status = h("span", { role: "status", class: "pg-status" });
  const body = h("div", { class: "pg-input" });
  const code = codeBlock(() => snippet(calls(), language), "request code");
  const tabs = h("div", { class: "pg-tabs", role: "group", "aria-label": "Request language" });
  for (const lang of ["cURL","JavaScript","Python"] as const) {
    const tab = h("button", { type: "button", "aria-pressed": String(language === lang) }, lang);
    tab.addEventListener("click", () => {
      language = lang;
      for (const sibling of tabs.children) sibling.setAttribute("aria-pressed", String(sibling === tab));
      code.update();
    });
    tabs.append(tab);
  }
  if ("samples" in scenario) {
    const presets = h("div", { class: "pg-presets", role: "group", "aria-label": "Evidence to send" });
    const evidence = h("dd", {}, scenario.samples[0][1]);
    for (const [i,[label,text]] of scenario.samples.entries()) {
      const b = h("button", { type: "button", "aria-pressed": String(i === sample) }, label);
      b.addEventListener("click", () => {
        if (sample === i) return;
        sample = i;
        revision++;
        controller?.abort();
        run.disabled = false;
        status.textContent = "";
        response.hidden = true;
        response.replaceChildren();
        for (const sibling of presets.children) sibling.setAttribute("aria-pressed", String(sibling === b));
        evidence.textContent = text;
        code.update();
      });
      presets.append(b);
    }
    body.append(presets, h("dl", { class: "pg-facts" }, h("dt", {}, "Claim"), h("dd", {}, scenario.claim), h("dt", {}, "Evidence"), evidence));
  }

  const example = h("section", { class: "pg-panel", "aria-labelledby": "pg-heading" },
    h("div", { class: "pg-intent" },h("h2", { id: "pg-heading" }, scenario.title),h("p", {}, scenario.reason)),
    h("div", { class: "pg-endpoints" }, ...calls().map(c => h("div", {},
      h("span", { class: c.body ? "pg-post" : "pg-get" }, c.body ? "POST" : "GET"),h("code", {}, c.path)))),
    body,
    h("div", { class: "pg-actions" }, run, status, h("span", { class: "pg-safety" }, "samples" in scenario ? "Only the fictional text above is sent." : "Public data only. No cloud credentials.")),
    h("p", { class: "pg-hint" }, h("strong", {}, "What to look for  "),scenario.look),
    response,
    h("div", { class: "pg-code" }, h("div", { class: "pg-code-bar" }, tabs, code.copy),code.pre));
  run.addEventListener("click", async () => {
    const id = ++revision;
    controller = new AbortController();
    const current = controller;
    const timer = setTimeout(() => current.abort(), 15000);
    run.disabled = true;
    response.hidden = true;
    response.replaceChildren();
    status.textContent = "Running…";
    const started = performance.now();
    try {
      const results = await Promise.all(calls().map(c => request<unknown>(c.path, {
        signal: current.signal, cache: "no-store", credentials: "omit",
        ...(c.body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(c.body) } : {}),
      })));
      if (revision !== id || !root.isConnected) return;
      const elapsed = Math.round(performance.now() - started);
      const result = h("section", { class: "pg-result" }, h("h3", {}, "Live response"));
      showResult(scenario, results, result);
      results.forEach((r,i) => {
        const raw = codeBlock(() => JSON.stringify(r, null, 2), "response JSON");
        result.append(h("details", { class: "pg-raw" }, h("summary", {}, results.length > 1 ?
          "Response JSON · " + calls()[i]?.path.split("/").at(-1) : "Response JSON"),
          h("div", { class: "pg-code" }, h("div", { class: "pg-code-bar" },raw.copy),raw.pre)));
      });
      response.append(result);
      response.hidden = false;
      status.textContent = `${results.length > 1 ? "Two responses" : "Response received"} · ${elapsed} ms`;
    } catch (err) {
      if (revision !== id || !root.isConnected) return;
      status.textContent = current.signal.aborted ? "Request timed out. Try again." :
        err instanceof ApiError && err.status === 429 ? "Rate limit reached. Wait a minute and try again." :
        err instanceof ApiError && err.status ? `HTTP ${err.status}. ${err.message}` : "Could not read the live response. Check your connection and try again.";
    } finally {
      clearTimeout(timer);
      if (revision === id) run.disabled = false;
    }
  });
  root.append(h("div", { class: "pg" },
    h("div", { class: "pg-head" }, h("div", {},
      h("h1", { tabindex: -1 }, "API playground"),
      h("p", {}, "Choose an example, send a live request and see how to use the result.")),
      h("a", { href: "/openapi.json" }, "OpenAPI 3.1 ↗")),
    h("div", { class: "pg-layout" },h("aside", { "aria-label": "Examples" },menu,select),example)));
}
