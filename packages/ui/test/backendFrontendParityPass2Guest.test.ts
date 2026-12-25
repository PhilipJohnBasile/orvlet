import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { PROJECT_SHARE_WEB_ASSETS } from "../../desktop/src/main/projectShare/projectShareWebAssets.js";

test("the served member page mounts policy actions and clears the view when the binding changes", async (t) => {
  const dom = new JSDOM(PROJECT_SHARE_WEB_ASSETS["/"]!.body, {
    url: "https://localhost",
    runScripts: "outside-only",
  });
  t.after(() => dom.window.close());
  const { document } = dom.window;
  const calls: { path: string; method: string; body?: unknown }[] = [];
  dom.window.sessionStorage.setItem("orvlet-project-share-token", "test-token");
  const nextView = Promise.withResolvers<Response>();
  const project = { version: 1, ended: null, project: { name: "Test project" }, role: "read", tasks: [], files: [], policyBindingRevision: 1 };
  let projectReads = 0;
  const request = (id: string, requesterId: string) => ({ id, requesterId, scope: { kind: "workspace" }, role: "member", status: "pending" });
  const policy = {
    person: {
      name: "Bound Member", mayStartRuns: true,
      permissions: [{ scope: { kind: "workspace" }, role: "member" }],
      remaining: [{ scope: { kind: "workspace" }, remaining: 5_000 }],
    },
    people: [{ id: "other", name: "Another Member" }],
    myRequests: [request("owned", "self")],
    toDecide: [request("incoming", "other")],
  };
  dom.window.fetch = async (path: string, init: RequestInit) => {
    assert.equal((init.headers as Record<string, string>).Authorization, "Bearer test-token");
    if (path.startsWith("/api/v1/view")) {
      projectReads += 1;
      if (projectReads === 1) return Response.json(project);
      if (projectReads === 2) return nextView.promise;
      return new Promise<Response>(() => {});
    }
    calls.push({ path, method: init.method!, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (path.endsWith("/withdraw")) policy.myRequests = [];
    if (path.endsWith("/decide")) policy.toDecide = [];
    return Response.json(policy);
  };
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const click = async (name: string) => {
    const button = [...document.querySelectorAll("button")].find((item) => item.textContent === name);
    assert.ok(button);
    button.click();
    await flush();
  };
  dom.window.eval(PROJECT_SHARE_WEB_ASSETS["/project.js"]!.body);
  await flush();
  assert.equal(calls.length, 0);
  await click("Load roles and budgets");
  assert.match(document.body.textContent ?? "", /Bound Member · Can start model runs/u);
  assert.match(document.body.textContent ?? "", /Workspace · 5,000/u);
  const role = document.querySelector<HTMLSelectElement>("#policy-role")!;
  role.value = "admin";
  document.querySelector<HTMLInputElement>("#policy-group")!.value = "design";
  await click("Request role");
  await click("Withdraw request");
  await click("Reject request");
  assert.deepEqual(calls, [
    { path: "/api/v1/policy", method: "GET" },
    { path: "/api/v1/policy/request", method: "POST", body: { scope: { kind: "group", id: "design" }, role: "admin" } },
    { path: "/api/v1/policy/withdraw", method: "POST", body: { requestId: "owned" } },
    { path: "/api/v1/policy/decide", method: "POST", body: { requestId: "incoming", approve: false } },
  ]);
  assert.match(document.body.textContent ?? "", /Request rejected/u);
  nextView.resolve(Response.json({ ...project, version: 2, policyBindingRevision: 2 }));
  await flush();
  assert.doesNotMatch(document.body.textContent ?? "", /Bound Member/u);
  assert.match(document.body.textContent ?? "", /Load roles and budgets/u);
});
