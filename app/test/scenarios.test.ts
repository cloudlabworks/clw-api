import { expect, test } from "vitest";
import { compareRoles, explainReceipt, host, requests, scenarios, selectScenario, snippet } from "../src/scenarios";

test("each workflow has a stable URL and only calls documented public routes", () => {
  expect(new Set(scenarios.map(s => s.id)).size).toBe(scenarios.length);
  for (const s of scenarios) {
    expect(selectScenario("#/playground/" + s.id)).toBe(s);
    for (const c of requests(s)) {
      expect(c.path).toMatch(/^\/(healthz|v1\/(receipts\/check|nc2\/permissions(\/(gcp\/(nodes-sa|console-sa)|azure\/nc2-app|aws\/onboarding-user))?))$/);
      expect(Boolean(c.body)).toBe(c.path === "/v1/receipts/check");
    }
  }
  expect(selectScenario("#/playground/unknown")).toBe(scenarios[0]);
});

test("changing the receipt sample keeps the claim stable and updates every snippet", () => {
  for (const s of scenarios) {
    const n = "samples" in s ? s.samples.length : 1;
    for (let i = 0; i < n; ++i) {
      const calls = requests(s,i);
      for (const language of ["cURL","JavaScript","Python"] as const) {
        const code = snippet(calls,language);
        for (const c of calls) {
          expect(code).toContain(host + c.path);
          if ("samples" in s) {
            expect(code).toContain(s.claim);
            expect(code).toContain(s.samples[i]![1]);
          }
        }
      }
    }
  }
});

test("comparison excludes optional permissions from the intersection", () => {
  const role = (permissions: string[], optional: string[]) => ({ lists:{ permissions, optional } });
  const lists = compareRoles(role(["a","b","a"],["c"]),role(["a","c"],[]));
  expect(lists.map(([,v])=>v)).toEqual([["a"],["b"],["c"],["c"],[]]);
  expect(requests(selectScenario("#/playground/gcp"))).toHaveLength(2);
});

test("a supported verdict with the wrong target still asks for verification", () => {
  const r = {verdict:"supported" as const, missing_terms:["production"], flags:[]};
  expect(explainReceipt(r)).toContain("staging");
  expect(explainReceipt({...r, missing_terms:[]})).toContain("underlying artifact");
});
