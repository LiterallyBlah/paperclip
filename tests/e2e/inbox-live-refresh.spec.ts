import { expect, test, type APIRequestContext, type APIResponse } from "@playwright/test";

// With a card open and an answer being typed, real
// live events every 1.5 s (INBOX_LIVE_DURATION_MS, default 30 s) must not unmount the card, show the
// loading state, or lose the text. Star/unstar emits resource_membership.*
// (the audience path that used to reset the whole Inbox); comments and new
// cards emit the ordinary refresh path.
async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()} ${await response.text()}`).toBe(true);
  return response.json();
}

async function addQuestionCard(request: APIRequestContext, companyId: string, title: string) {
  const issue = await json(await request.post(`/api/companies/${companyId}/issues`, { data: { title, status: "todo" } }));
  await json(await request.post(`/api/issues/${issue.id}/interactions`, { data: {
    kind: "ask_user_questions", title: `Name for ${title}`, continuationPolicy: "none",
    payload: { version: 1, title: `What should we call ${title}?`, submitLabel: "Send answers", questions: [{
      id: "name", prompt: "Pick a name", selectionMode: "single", required: true,
      options: [{ id: "keep", label: "Keep the current name" }, { id: "describe", label: "I'll describe it", freeText: true }],
    }] },
  } }));
  return issue;
}

test("an open Inbox card keeps its text and focus through sustained live events", async ({ page, request }, info) => {
  const durationMs = Number(process.env.INBOX_LIVE_DURATION_MS ?? 30_000);
  test.setTimeout(durationMs + 120_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  const company = await json(await request.post("/api/companies", { data: { name: "Inbox live refresh" } }));
  const project = await json(await request.post(`/api/companies/${company.id}/projects`, { data: { name: "Live events" } }));
  const typed = await addQuestionCard(request, company.id, "Typed card");
  const noisy = await addQuestionCard(request, company.id, "Busy task");
  await page.route("**/api/workspace-preferences/me", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...await response.json(), coordinatorWorkspaceEnabled: true } });
  });
  await page.addInitScript(() => {
    const stats = { loadingShown: 0, unavailableShown: 0 };
    Object.assign(window, { inboxStats: stats });
    new MutationObserver(() => {
      const text = document.body?.textContent ?? "";
      if (text.includes("Loading decisions")) stats.loadingShown += 1;
      if (text.includes("no longer available")) stats.unavailableShown += 1;
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto(`/${company.issuePrefix}/decisions`);
  const card = page.locator("article.coordinator-decision-card", { hasText: "Typed card" });
  await expect(card).toBeVisible({ timeout: 60_000 });
  await card.getByRole("radio", { name: /I'll describe it/ }).click();
  // The option's own answer field is the rich editor, not a textarea.
  const box = card.getByTestId("question-option-answer-composer").locator('[contenteditable="true"]');
  await box.click();
  let expected = "Half-typed answer:";
  await page.keyboard.type(expected);
  await box.evaluate((element) => { (element as HTMLElement & { __probe?: boolean }).__probe = true; });
  // Count only what happens after the first render, while the user is typing.
  await page.evaluate(() => Object.assign((window as unknown as { inboxStats: object }).inboxStats, { loadingShown: 0, unavailableShown: 0 }));
  await page.screenshot({ path: info.outputPath("inbox-live-start.png"), fullPage: true });

  const started = Date.now();
  let events = 0;
  let arrivals = 0;
  let starred = false;
  while (Date.now() - started < durationMs) {
    starred = !starred;
    await json(await request.put(`/api/companies/${company.id}/resource-memberships/me/projects/${project.id}`, { data: { starred } }));
    await json(await request.post(`/api/issues/${noisy.id}/comments`, { data: { body: `Progress ${events}` } }));
    events += 2;
    if (events % 20 === 0) { arrivals += 1; await addQuestionCard(request, company.id, `Arrival ${arrivals}`); events += 2; }
    if (events % 4 === 0) { const next = ` ${events}`; expected += next; await page.keyboard.type(next); }
    await page.waitForTimeout(1_500);
  }
  await page.waitForTimeout(3_000);

  const state = await box.evaluate((element) => ({
    sameNode: (element as HTMLElement & { __probe?: boolean }).__probe === true,
    focused: document.activeElement === element,
    value: (element.textContent ?? "").replace(/\u00a0/g, " "),
  }));
  const stats = await page.evaluate(() => (window as unknown as { inboxStats: { loadingShown: number; unavailableShown: number } }).inboxStats);
  await page.screenshot({ path: info.outputPath("inbox-live-end.png"), fullPage: true });
  const summary = { durationMs: Date.now() - started, events, arrivals, ...state, expected, ...stats };
  await info.attach("summary.json", { body: JSON.stringify(summary, null, 2), contentType: "application/json" });
  console.log("INBOX_LIVE_SUMMARY", JSON.stringify(summary));
  if (arrivals > 0) await expect(page.locator("article.coordinator-decision-card", { hasText: `Arrival ${arrivals}` })).toBeVisible();
  expect(state.value).toBe(expected);
  expect(state.sameNode).toBe(true);
  expect(state.focused).toBe(true);
  expect(stats.loadingShown).toBe(0);
  expect(stats.unavailableShown).toBe(0);
});
