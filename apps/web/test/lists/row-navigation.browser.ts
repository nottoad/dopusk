import { createServer } from "node:net";
import { chromium, expect } from "@playwright/test";

const reservation = createServer();
await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
const address = reservation.address();
if (!address || typeof address === "string") throw new Error("Could not reserve a port");
const port = String(address.port);
await new Promise<void>((resolve, reject) =>
  reservation.close((error) => (error ? reject(error) : resolve())),
);
const origin = `http://127.0.0.1:${port}`;
const server = Bun.spawn(
  ["bun", "run", "dev", "--host", "127.0.0.1", "--port", port, "--strictPort"],
  {
    cwd: "apps/web",
    stdout: "ignore",
    stderr: "ignore",
  },
);

try {
  let ready = false;
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      ready = (await fetch(origin)).ok;
      if (ready) break;
    } catch {
      await Bun.sleep(200);
    }
  }
  if (!ready) throw new Error("Dev server did not start");
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(8000);
    await page.goto(`${origin}/catalog`);
    const row = page
      .getByRole("row")
      .filter({ has: page.getByRole("link", { name: "Grafana Editor" }) });
    const cell = row.getByRole("cell").nth(2);
    await cell.scrollIntoViewIfNeeded();
    const box = await cell.boundingBox();
    if (!box) throw new Error("Owner cell is not visible");
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page).toHaveURL(`${origin}/catalog/10`, { timeout: 5000 });

    await page.goto(`${origin}/admin/catalog`);
    const adminRow = page
      .getByRole("row")
      .filter({ has: page.getByRole("link", { name: "Grafana Editor" }) });
    const adminCell = adminRow.getByRole("cell").nth(2);
    await adminCell.scrollIntoViewIfNeeded();
    const adminBox = await adminCell.boundingBox();
    if (!adminBox) throw new Error("Admin catalog cell is not visible");
    const adminPoint = { x: adminBox.x + adminBox.width / 2, y: adminBox.y + adminBox.height / 2 };
    const hoverTitle = await page.evaluate(
      ({ x, y }) => document.elementFromPoint(x, y)?.closest("a")?.getAttribute("title") ?? null,
      adminPoint,
    );
    expect(hoverTitle).toBeNull();
    await page.mouse.click(adminPoint.x, adminPoint.y);
    await expect(page).toHaveURL(`${origin}/catalog/10`, { timeout: 5000 });

    await page.goto(`${origin}/catalog`);
    const nextRow = page
      .getByRole("row")
      .filter({ has: page.getByRole("link", { name: "Grafana Editor" }) });
    const add = nextRow.getByRole("button", { name: "Add to request: Grafana Editor" });
    await add.press("Enter");
    const remove = nextRow.getByRole("button", { name: "Remove from request: Grafana Editor" });
    await expect(remove).toBeFocused();
    await expect(page).toHaveURL(`${origin}/catalog`);
    const proceed = page.getByRole("button", { name: "Continue to request" });
    await proceed.press("Enter");
    await expect(page).toHaveURL(`${origin}/catalog?panel=cart`);
    await page.keyboard.press("Escape");
    await expect(page).toHaveURL(`${origin}/catalog`);
    await expect(proceed).toBeFocused();

    await page.goto(`${origin}/catalog`);
    const title = page.getByRole("link", { name: "Grafana Editor" });
    await title.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(`${origin}/catalog/10`, { timeout: 5000 });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${origin}/catalog`);
    const mobileRow = page
      .getByRole("row")
      .filter({ has: page.getByRole("link", { name: "Grafana Editor" }) });
    const mobileCell = mobileRow.getByRole("cell").nth(2);
    await mobileCell.scrollIntoViewIfNeeded();
    const mobileBox = await mobileCell.boundingBox();
    if (!mobileBox) throw new Error("Mobile owner cell is not visible");
    await page.mouse.click(mobileBox.x + mobileBox.width / 2, mobileBox.y + mobileBox.height / 2);
    await expect(page).toHaveURL(`${origin}/catalog/10`, { timeout: 5000 });
    console.log("Row navigation on desktop and mobile, request action and Enter: passed");
  } finally {
    await browser.close();
  }
} finally {
  server.kill();
  await server.exited;
}
