import { expect, test } from "@playwright/test";

let patches: unknown[];

test.beforeEach(async ({ page, baseURL }) => {
  patches = [];
  const note = {
    id: "note1",
    project_id: "project1",
    title: "Draft",
    content: "",
    is_locked: false,
    is_hidden: false,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  };
  const origin = new URL(baseURL!).origin;

  await page.clock.install({ time: new Date("2026-01-02T00:00:00Z") });
  await page.routeWebSocket(/.*/, () => {});
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();

    if (url.pathname === "/src/main.tsx") {
      return route.fulfill({
        contentType: "application/javascript",
        body: 'import "/e2e/note-title.fixture.tsx";',
      });
    }
    if (url.pathname === "/src/hooks/use-document-collaboration.ts") {
      return route.fulfill({
        contentType: "application/javascript",
        body: "export const useDocumentCollaboration = () => window.noteCollaboration;",
      });
    }
    if (url.pathname === "/api/v1/settings" && request.method() === "GET") {
      return route.fulfill({ json: { human_ai_collaboration: true } });
    }
    if (url.pathname === "/api/v1/notes/note1") {
      if (request.method() === "GET") return route.fulfill({ json: note });
      if (request.method() === "PATCH") {
        const body = request.postDataJSON();
        patches.push(body);
        note.title = body.title;
        return route.fulfill({ json: note });
      }
    }
    if (url.pathname === "/api/v1/plugins") return route.fulfill({ json: { plugins: [] } });
    if (url.pathname.startsWith("/api/")) return route.abort();
    return route.continue();
  });

  await page.goto("/");
  await expect(page.locator('input[type="text"]')).toHaveValue("Draft");
  await page.clock.pauseAt(new Date("2026-01-02T00:01:00Z"));
});

test("rerender preserves the debounce and saves the latest title once", async ({ page }) => {
  const title = page.locator('input[type="text"]');
  await title.fill("Edited");
  await expect(title).toHaveValue("Edited", { timeout: 3000 });
  await title.fill("Final");
  await page.clock.runFor(1000);
  await page.evaluate(() => window.dispatchEvent(new Event("rerender-note")));
  await page.clock.runFor(1999);
  await expect(title).toHaveValue("Final");
  expect(patches).toEqual([]);

  await page.clock.runFor(1);
  await expect.poll(() => patches).toEqual([{ title: "Final" }]);
  await page.clock.runFor(3000);
  expect(patches).toEqual([{ title: "Final" }]);
});

test("unmount flushes a dirty title before the debounce expires", async ({ page }) => {
  const title = page.locator('input[type="text"]');
  await title.fill("Closing");
  await page.clock.runFor(1000);
  await expect(title).toBeFocused({ timeout: 3000 });
  expect(patches).toEqual([]);

  await page.evaluate(() => window.dispatchEvent(new Event("unmount-note")));
  await expect(title).toHaveCount(0);
  await expect.poll(() => patches).toEqual([{ title: "Closing" }]);
  await page.clock.runFor(3000);
  expect(patches).toEqual([{ title: "Closing" }]);
});
