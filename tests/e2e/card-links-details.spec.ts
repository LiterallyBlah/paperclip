import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";

/**
 * Card dialogs: links open a new tab and ⓘ details show their text (BLA-10163).
 *
 * Michael could not open the gallery link on a question card, and the ⓘ block
 * showed no text once opened. This seeds a card shaped like the live one
 * (a relative issue link with a #document anchor, a full URL, attachment
 * images, then an ⓘ block at the end) and checks both in a real browser, on
 * the Needs You decision card and in the issue thread, at desktop and phone
 * sizes. The ⓘ text must be on screen, not only in the DOM.
 */

const EXTERNAL_URL = "https://example.com/card-link-target";
const FOLDED_TEXT = "Folded detail: the three variations share the live homepage wording.";

async function json(response: Awaited<ReturnType<APIRequestContext["get"]>>) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBe(true);
  return response.json();
}

async function pngBuffer(page: Page, label: string) {
  const encoded = await page.evaluate((text) => {
    const canvas = document.createElement("canvas");
    canvas.width = 1200; canvas.height = 800;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#e0e7ff"; ctx.fillRect(0, 0, 1200, 800);
    ctx.fillStyle = "#111827"; ctx.font = "bold 64px sans-serif"; ctx.fillText(text, 60, 140);
    return canvas.toDataURL("image/png").split(",")[1]!;
  }, label);
  return Buffer.from(encoded, "base64");
}

async function expectNewTab(
  page: Page,
  link: Locator,
  expected: (url: string) => boolean,
  modifiers: Array<"ControlOrMeta"> = [],
) {
  await link.scrollIntoViewIfNeeded();
  const [popup] = await Promise.all([page.context().waitForEvent("page"), link.click({ modifiers })]);
  await popup.waitForLoadState("domcontentloaded");
  await expect.poll(() => expected(popup.url()), { message: `new tab URL ${popup.url()}` }).toBe(true);
  // The card page stays where it was.
  expect(page.url()).not.toBe(popup.url());
  await popup.close();
}

async function expectDetailsOpen(details: Locator) {
  const summary = details.locator("summary");
  await summary.scrollIntoViewIfNeeded();
  await summary.click();
  await expect(details).toHaveAttribute("open", "");
  const folded = details.getByText(FOLDED_TEXT);
  await expect(folded).toBeVisible();
  const box = await folded.boundingBox();
  expect(box?.height ?? 0).toBeGreaterThan(0);
  // Visible to the reader, not only in the DOM: `toBeVisible` passes while the
  // text sits below the fold of the scrolled "Question context" box, which is
  // what the board saw. Require the whole text inside every clipping ancestor
  // and the window.
  await expect.poll(() => folded.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const hidden: string[] = [];
    const inside = (outer: { top: number; bottom: number; left: number; right: number }) =>
      rect.top >= outer.top - 1 && rect.bottom <= outer.bottom + 1 && rect.left >= outer.left - 1 && rect.right <= outer.right + 1;
    for (let node = element.parentElement; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (/(auto|scroll|hidden|clip)/.test(`${style.overflowX}${style.overflowY}`) && !inside(node.getBoundingClientRect())) {
        hidden.push(node.getAttribute("aria-label") ?? node.className.toString().slice(0, 60));
      }
    }
    if (!inside({ top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth })) hidden.push("window");
    return hidden;
  }), { message: "ⓘ text clipped by" }).toEqual([]);
}

for (const mode of ["desktop", "mobile"] as const) {
  test(`card links open a new tab and ⓘ details show their text (${mode})`, async ({ page, request }, testInfo) => {
    test.setTimeout(180_000);
    await page.setViewportSize(mode === "mobile" ? { width: 390, height: 844 } : { width: 1440, height: 1000 });
    await page.route("**/api/workspace-preferences/me", (route) => route.fulfill({ json: {
      userId: "local-board", coordinatorWorkspaceEnabled: true, updatedAt: null,
    } }));
    await page.context().route("https://example.com/**", (route) => route.fulfill({
      contentType: "text/html", body: "<!doctype html><title>External target</title><p>External target</p>",
    }));

    const company = await json(await request.post("/api/companies", { data: { name: `Card links ${randomUUID()}` } }));
    const prefix = company.issuePrefix as string;
    const gallery = await json(await request.post(`/api/companies/${company.id}/issues`, {
      data: { title: "Gallery task", status: "backlog" },
    }));
    await json(await request.put(`/api/issues/${gallery.id}/documents/gallery-hero`, {
      data: { title: "Hero gallery", format: "markdown", body: "# Hero gallery\n\nThe variations." },
    }));
    const issue = await json(await request.post(`/api/companies/${company.id}/issues`, {
      data: { title: "Pick a hero", status: "todo" },
    }));
    const images: string[] = [];
    for (const label of ["A desktop", "A phone", "B desktop", "B phone"]) {
      const attachment = await json(await request.post(`/api/companies/${company.id}/issues/${issue.id}/attachments`, {
        multipart: { file: { name: `${label.replace(" ", "-")}.png`, mimeType: "image/png", buffer: await pngBuffer(page, label) } },
      }));
      images.push(`![${label}](${attachment.contentPath})`);
    }
    const galleryPath = `/${prefix}/issues/${gallery.identifier}#document-gallery-hero`;
    const description = [
      `**Gallery:** [Hero variations](${galleryPath}). Full link: [external target](${EXTERNAL_URL}).`,
      `**A**\n${images[0]}\n${images[1]}`,
      `**B**\n${images[2]}\n${images[3]}`,
      `<details><summary>ⓘ</summary>${FOLDED_TEXT}</details>`,
    ].join("\n\n");
    await json(await request.post(`/api/issues/${issue.id}/interactions`, { data: {
      kind: "ask_user_questions", title: "Which hero", continuationPolicy: "none",
      payload: {
        version: 1,
        questionSet: {
          schema: "paperclip.question_set.v1",
          description,
          questions: [{
            id: "pick", prompt: "Which hero do you want?", required: true, answerMode: "single_select",
            options: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
          }],
        },
      },
    } }));

    // The issue thread opens every card link in a new tab (BLA-10075). The
    // Needs You card opens a linked task document in its review panel, beside
    // the card, so the board can answer while reading it (PAP-775); a
    // Ctrl/Cmd-click still opens it in a new tab there.
    const surfaces: Array<{ name: string; url: string; root: (p: Page) => Locator; documentInPanel: boolean }> = [
      {
        name: "decisions",
        url: `/${prefix}/decisions`,
        root: (p) => p.locator("article.coordinator-decision-card", { hasText: "Which hero" }),
        documentInPanel: true,
      },
      {
        name: "thread",
        url: `/${prefix}/issues/${issue.identifier}`,
        root: (p) => p.locator("body"),
        documentInPanel: false,
      },
    ];

    for (const surface of surfaces) {
      await test.step(surface.name, async () => {
        await page.goto(surface.url);
        const context = surface.root(page).first().getByRole("region", { name: "Question context" }).first();
        await expect(context).toBeVisible({ timeout: 60_000 });
        await expect(context.locator("img.paperclip-markdown-card-image")).toHaveCount(4);

        await expectDetailsOpen(context.locator("details.paperclip-markdown-details"));
        await page.screenshot({ path: testInfo.outputPath(`details-open-${surface.name}-${mode}.png`) });

        await expectNewTab(page, context.getByRole("link", { name: /external target/ }), (url) =>
          url === EXTERNAL_URL);
        const documentLink = context.getByRole("link", { name: /Hero variations/ });
        if (surface.documentInPanel) {
          await expectNewTab(page, documentLink, (url) => url.endsWith(galleryPath), ["ControlOrMeta"]);
          await documentLink.click();
          await expect(page.getByRole("heading", { name: "Hero gallery" })).toBeVisible();
          await expect(page.getByText("Answer on the inbox card while reviewing this artifact.")).toBeVisible();
          await page.screenshot({ path: testInfo.outputPath(`document-panel-${surface.name}-${mode}.png`) });
        } else {
          await expectNewTab(page, documentLink, (url) => url.endsWith(galleryPath));
        }
      });
    }
  });
}
