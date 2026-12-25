import assert from "node:assert/strict";
import { openHookFixture } from "./lib/fixture-page.mjs";

const { browser, page, errors, state, settle, reply, request } = await openHookFixture("scripts/fixtures/export-workspace.ts");
try {

  const empty = { latest: null, artifact: null };
  const running = { latest: { id: "export-A", status: "running", canCancel: true, createdAt: "2026-09-05" }, artifact: null };
  const select = async id => { await page.evaluate(id => window.selectServer(id), id); await settle(); };
  const a = await request("/api/servers/A/exports");
  await reply(a, running);
  assert.equal((await state()).locked, true);
  await select("B");
  const b = await request("/api/servers/B/exports");
  assert.deepEqual((await state()).data, empty);
  assert.equal((await state()).loading, true);
  assert.equal((await state()).locked, false);
  await reply(b, { error: { message: "B unavailable" } }, 503);
  assert.equal((await state()).error, "B unavailable");
  assert.equal((await state()).loading, false);
  assert.equal((await state()).locked, false);

  await select("A");
  const oldA = await request("/api/servers/A/exports", "GET", a);
  await select("B");
  const oldB = await request("/api/servers/B/exports", "GET", b);
  await select("A");
  const newA = await request("/api/servers/A/exports", "GET", oldA);
  await reply(oldA, running);
  await reply(oldB, { error: { message: "old failure" } }, 503);
  assert.equal((await state()).loading, true);
  assert.equal((await state()).locked, false);
  assert.equal((await state()).error, "");
  await reply(newA, empty);

  await page.evaluate(() => window.exports.openExport("A"));
  await settle();
  await page.evaluate(() => { void window.exports.runExport(); });
  const startA = await request("/api/exports", "POST");
  await select("B");
  const nextB = await request("/api/servers/B/exports", "GET", oldB);
  await reply(startA, running.latest);
  assert.equal((await state()).locked, false);
  assert.equal((await state()).busy, false);
  assert.equal((await state()).open, false);
  await reply(nextB, empty);
  assert.equal((await state()).loading, false);

  await select("A");
  const cancelRead = await request("/api/servers/A/exports", "GET", newA);
  await reply(cancelRead, running);
  await page.evaluate(() => { void window.exports.cancelExport("export-A"); });
  const cancel = await request("/api/operations/export-A/cancel", "POST");
  const artifact = { operationId: "export-A", filename: "a.zip", createdAt: "2026-09-05" };
  await page.evaluate(artifact => { void window.exports.deleteExport(artifact); }, artifact);
  await page.evaluate(() => window.confirm(true));
  const deletion = await request("/api/exports/export-A", "DELETE");
  await select("B");
  const finalB = await request("/api/servers/B/exports", "GET", nextB);
  const count = await page.evaluate(() => window.pending.length);
  await reply(cancel, running.latest);
  await reply(deletion, { ok: true });
  assert.equal(await page.evaluate(() => window.pending.length), count, "Stale callbacks started a refresh");
  await reply(finalB, empty);
  assert.equal((await state()).loading, false);
  assert.equal((await state()).deleting, "");

  await page.evaluate(artifact => { void window.exports.deleteExport(artifact); }, artifact);
  await select("A");
  const beforeConfirm = await page.evaluate(() => window.pending.length);
  await page.evaluate(() => window.confirm(true));
  await settle();
  assert.equal(await page.evaluate(() => window.pending.length), beforeConfirm);

  const disabledRead = await request("/api/servers/A/exports", "GET", cancelRead);
  await page.evaluate(() => window.setEnabled(false));
  await settle();
  await reply(disabledRead, running);
  assert.deepEqual((await state()).data, empty);
  assert.equal((await state()).loading, false);
  assert.equal((await state()).locked, false);
  await page.evaluate(() => window.setEnabled(true));
  await settle();
  const enabledRead = await request("/api/servers/A/exports", "GET", disabledRead);
  await reply(enabledRead, running);
  assert.equal((await state()).locked, true);
  await page.evaluate(() => { void window.exports.refreshServerExportState(); });
  const failedRead = await request("/api/servers/A/exports", "GET", enabledRead);
  await reply(failedRead, { error: { message: "Status unavailable" } }, 503);
  assert.equal((await state()).locked, false);
  assert.equal((await state()).error, "Status unavailable");

  await page.evaluate(() => {
    void window.exports.refreshServerExportState();
    void window.exports.refreshServerExportState("A", { background: true });
  });
  const older = await request("/api/servers/A/exports", "GET", failedRead);
  const newer = await request("/api/servers/A/exports", "GET", older);
  await reply(newer, empty);
  await reply(older, { error: { message: "Stale error" } }, 503);
  assert.equal((await state()).loading, false);
  assert.equal((await state()).error, "");

  await page.evaluate(() => { void window.exports.refreshServerExportState(); });
  const preStart = await request("/api/servers/A/exports", "GET", newer);
  await page.evaluate(() => window.exports.openExport("A"));
  await settle();
  await page.evaluate(() => { void window.exports.runExport(); });
  const currentStart = await request("/api/exports", "POST", startA);
  await reply(currentStart, running.latest);
  const postStart = await request("/api/servers/A/exports", "GET", preStart);
  assert.equal((await state()).locked, true);
  await reply(preStart, empty);
  assert.equal((await state()).locked, true);
  await reply(postStart, running);
  await page.evaluate(() => { void window.exports.refreshServerExportState(); });
  const unmountedRead = await request("/api/servers/A/exports", "GET", postStart);
  await page.evaluate(() => window.unmount());
  await reply(unmountedRead, running);
  assert.deepEqual(errors, []);
  console.log("Export workspace browser regression checks passed.");
} finally {
  await browser.close();
}
