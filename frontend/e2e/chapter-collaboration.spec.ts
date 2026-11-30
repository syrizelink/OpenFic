import { expect, test } from "@playwright/test";

test("two chapter editors sync, preserve cursor and local undo, and keep editing while Agent runs", async ({
  context,
  request,
}) => {
  await context.grantPermissions(["local-network-access"]);
  const api = `${process.env.OPENFIC_E2E_BACKEND_URL ?? "http://127.0.0.1:8000"}/api/v1`;
  const projectResponse = await request.post(`${api}/projects`, {
    multipart: { title: "Collaboration e2e" },
  });
  expect(projectResponse.ok()).toBeTruthy();
  const project = await projectResponse.json();
  const tree = await (await request.get(`${api}/projects/${project.id}/chapters`)).json();
  const chapter = await (
    await request.post(`${api}/projects/${project.id}/chapters`, {
      data: {
        volume_id: tree.volumes[0].id,
        title: "Shared chapter",
        content: "Sunny morning\nThe end",
      },
    })
  ).json();
  const enabled = await request.patch(`${api}/settings`, {
    data: { human_ai_collaboration: true },
  });
  expect(enabled.ok()).toBeTruthy();
  await context.route("**/__chapter_collaboration_fixture?*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<div id="root"></div><script type="module">
import RefreshRuntime from "/@react-refresh";
RefreshRuntime.injectIntoGlobalHook(window);
window.$RefreshReg$ = () => {};
window.$RefreshSig$ = () => type => type;
window.__vite_plugin_react_preamble_installed__ = true;
</script><script type="module" src="/e2e/chapter-collaboration.fixture.tsx"></script>`,
    }),
  );
  const first = await context.newPage(),
    second = await context.newPage();
  let holdInitialSync = true;
  const deliverInitialSync: (() => void)[] = [];
  let holdSaveAcknowledgements = false;
  let flushCount = 0;
  await first.routeWebSocket(`**/collaboration/chapters/${chapter.id}/*`, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (typeof message !== "string" && message[0] === 4) flushCount += 1;
      server.send(message);
    });
    server.onMessage((message) => {
      if (holdInitialSync && typeof message !== "string" && message[0] === 0 && message[1] === 1) {
        deliverInitialSync.push(() => socket.send(message));
        return;
      }
      if (typeof message !== "string" && message[0] === 4 && holdSaveAcknowledgements) return;
      socket.send(message);
    });
  });
  const errors: string[] = [];
  first.on("pageerror", (e) => errors.push(e.message));
  second.on("pageerror", (e) => errors.push(e.message));
  try {
    await first.goto(`/__chapter_collaboration_fixture?chapter=${chapter.id}`);
    await second.goto(`/__chapter_collaboration_fixture?chapter=${chapter.id}`);
    const left = first.locator(".chapter-editor-content .ProseMirror");
    const right = second.locator(".chapter-editor-content .ProseMirror");
    await expect.poll(() => deliverInitialSync.length).toBeGreaterThan(0);
    await expect(first.getByRole("status", { name: "Loading", exact: true })).toBeVisible();
    await expect(left).toHaveCount(0);
    await expect(first.getByText("正在连接协同文档", { exact: false })).toHaveCount(0);
    holdInitialSync = false;
    deliverInitialSync.splice(0).forEach((deliver) => deliver());
    await expect(left).toContainText("Sunny morning");
    await expect(right).toContainText("Sunny morning");
    await first.getByRole("button", { name: "Toggle Agent running" }).click();
    await expect(left).toHaveAttribute("contenteditable", "true");
    await expect(first.getByText("协同编辑 · 已同步")).toBeVisible();
    await left.click();
    await first.keyboard.press("Control+End");
    await first.keyboard.insertText(" and bells");
    await right.click();
    await second.keyboard.press("Control+Home");
    await second.keyboard.insertText("Rain instead. ");
    await expect(left).toContainText("Rain instead. Sunny morning");
    await expect(right).toContainText("The end and bells");
    await first.keyboard.insertText(" ring");
    await expect(left).toContainText("The end and bells ring");
    await expect
      .poll(async () => (await (await request.get(`${api}/chapters/${chapter.id}`)).json()).content)
      .toBe("Rain instead. Sunny morning\nThe end and bells ring");
    // Delay the acknowledgement to exercise both save controls with an unconfirmed edit.
    holdSaveAcknowledgements = true;
    await first.keyboard.press("Backspace");
    await expect(first.getByText("协同编辑 · 正在保存")).toBeVisible();
    const beforeAutoSave = flushCount;
    await expect.poll(() => flushCount).toBeGreaterThan(beforeAutoSave);
    await expect
      .poll(async () => (await (await request.get(`${api}/chapters/${chapter.id}`)).json()).content)
      .toBe("Rain instead. Sunny morning\nThe end and bells rin");
    const beforeManualSave = flushCount;
    holdSaveAcknowledgements = false;
    await first.keyboard.press("Control+s");
    await expect.poll(() => flushCount, { timeout: 2000 }).toBeGreaterThan(beforeManualSave);
    await expect(first.getByText("协同编辑 · 已同步")).toBeVisible();
    await first.keyboard.insertText("g");
    await second.keyboard.press("Control+z");
    await expect(left).not.toContainText("Rain instead.");
    await expect(left).toContainText("and bells ring");
    await expect
      .poll(async () => (await (await request.get(`${api}/chapters/${chapter.id}`)).json()).content)
      .toBe("Sunny morning\nThe end and bells ring");
    const title = first.locator('.chapter-editor-content input[type="text"]');
    await title.fill("Renamed while Agent runs");
    await expect
      .poll(async () => (await (await request.get(`${api}/chapters/${chapter.id}`)).json()).title)
      .toBe("Renamed while Agent runs");
    await first.reload();
    await expect(first.locator(".ProseMirror")).toContainText("and bells ring");
    // Pending CRDT edits survive an offline interval and converge on reconnect.
    const reloaded = first.locator(".chapter-editor-content .ProseMirror");
    await expect(reloaded).toHaveAttribute("contenteditable", "true");
    await context.setOffline(true);
    await reloaded.click();
    await first.keyboard.press("Control+End");
    await first.keyboard.insertText(" offline");
    await context.setOffline(false);
    await expect(right).toContainText("and bells ring offline");
    await expect
      .poll(async () => (await (await request.get(`${api}/chapters/${chapter.id}`)).json()).content)
      .toBe("Sunny morning\nThe end and bells ring offline");
    await first.getByRole("button", { name: "Toggle Agent running" }).click();
    await request.patch(`${api}/settings`, { data: { human_ai_collaboration: false } });
    await expect(reloaded).toHaveAttribute("contenteditable", "false");
    await expect(reloaded).toContainText("and bells ring offline");
    expect(errors).toEqual([]);
    await first.screenshot({ path: "/tmp/openfic-collaboration.png", fullPage: true });
  } finally {
    await first.close();
    await second.close();
    await request.patch(`${api}/settings`, { data: { human_ai_collaboration: false } });
    await request.delete(`${api}/projects/${project.id}`);
  }
});

test("an empty collaborative chapter accepts Chinese and emoji and survives reload", async ({
  context,
  request,
}) => {
  await context.grantPermissions(["local-network-access"]);
  const api = `${process.env.OPENFIC_E2E_BACKEND_URL ?? "http://127.0.0.1:8000"}/api/v1`;
  const project = await (
    await request.post(`${api}/projects`, { multipart: { title: "Empty collaboration e2e" } })
  ).json();
  const tree = await (await request.get(`${api}/projects/${project.id}/chapters`)).json();
  const chapter = await (
    await request.post(`${api}/projects/${project.id}/chapters`, {
      data: { volume_id: tree.volumes[0].id, title: "Empty chapter", content: "" },
    })
  ).json();
  await request.patch(`${api}/settings`, { data: { human_ai_collaboration: true } });
  await context.route("**/__chapter_collaboration_fixture?*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><div id="root"></div><script type="module">
import RefreshRuntime from "/@react-refresh";
RefreshRuntime.injectIntoGlobalHook(window);
window.$RefreshReg$ = () => {};
window.$RefreshSig$ = () => type => type;
window.__vite_plugin_react_preamble_installed__ = true;
</script><script type="module" src="/e2e/chapter-collaboration.fixture.tsx"></script>`,
    }),
  );
  const page = await context.newPage();
  try {
    await page.goto(`/__chapter_collaboration_fixture?chapter=${chapter.id}`);
    const editor = page.locator(".chapter-editor-content .ProseMirror");
    await expect(editor).toHaveAttribute("contenteditable", "true");
    await editor.click();
    await page.keyboard.insertText("新章节🙂");
    await page.keyboard.press("Enter");
    await page.keyboard.insertText("第二段<不是 HTML>");
    await expect
      .poll(async () => (await (await request.get(`${api}/chapters/${chapter.id}`)).json()).content)
      .toBe("新章节🙂\n第二段<不是 HTML>");
    await page.reload();
    await expect
      .poll(() => editor.locator("p").allTextContents())
      .toEqual(["新章节🙂", "第二段<不是 HTML>"]);
  } finally {
    await page.close();
    await request.patch(`${api}/settings`, { data: { human_ai_collaboration: false } });
    await request.delete(`${api}/projects/${project.id}`);
  }
});
