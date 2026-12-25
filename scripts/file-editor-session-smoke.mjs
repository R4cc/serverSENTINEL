import assert from 'node:assert/strict';
import { openApiFixture } from './lib/fixture-page.mjs';

const { browser, page, errors, action, request, finish } = await openApiFixture(`
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { useFileEditorSession } from './web/src/features/files/useFileEditorSession';
    import { FileEditorModal } from './web/src/components/FileEditorModal';
    window.notifications = [];
    window.heartbeat = null;
    const originalInterval = window.setInterval.bind(window);
    const originalClear = window.clearInterval.bind(window);
    window.setInterval = (fn, ms) => { if (ms !== 20000) return originalInterval(fn, ms); window.heartbeat = fn; return -1; };
    window.clearInterval = id => { if (id === -1) window.heartbeat = null; else originalClear(id); };
    const noop = () => {};
    const options = {
      activeServer: { id: 'one' }, activeServerIsDemo: false,
      permissionUser: { permissions: ['files.view', 'files.edit'], role: 'admin' },
      listing: { path: '/', entries: [] }, setListing: noop,
      demoFiles: {}, setDemoFiles: noop, demoInstalledMods: [],
      isProvisioning: false, dockerOperationalLock: false,
      runtimeControlsDisabledReason: '', serverRequiresStoppedForMutableConfig: false,
      stoppedServerMutationMessage: '', formatDisplayDate: String,
      notify: (...args) => window.notifications.push(args), setNotice: noop,
      handleStaleSession: () => false, setSelectedFilePaths: noop,
      setFocusedFilePath: noop, setSelectionAnchorPath: noop, refreshFiles: async () => {}
    };
    function Harness() {
      const session = useFileEditorSession(options);
      window.session = session;
      const s = session.state, a = session.actions;
      return <FileEditorModal selectedPath={s.selectedPath} editorText={s.editorText}
        dirty={s.dirty} fileOpening={s.fileOpening} fileOpenFailed={s.fileOpenFailed}
        fileReadError={s.fileReadError} fileSaveError={s.fileSaveError} fileSaving={s.fileSaving} editing={s.fileEditMode}
        editBusy={s.fileLeaseBusy} editMessage={s.fileLeaseMessage} editDisabled={false}
        editorDisabled={!s.fileEditMode} saveDisabled={!s.fileEditMode || s.fileSaving || !s.dirty}
        discardRequestOpen={!!s.discardEditorRequest} onTextChange={a.setEditorText}
        onRequestClose={a.requestCloseEditor} onCancel={a.cancelFileEdit} onSave={a.saveFile}
        onCopy={noop} onEnterEdit={a.enterFileEditMode} onRetryOpen={noop}
        onKeepEditing={() => a.setDiscardEditorRequest(null)} onDiscardChanges={a.discardEditorChanges} />;
    }
    const root = createRoot(document.getElementById('root'));
    window.changeScope = id => { options.activeServer = { id }; root.render(<Harness />); };
    window.unmount = () => root.unmount();
    root.render(<Harness />);
`, 'session');
try {
  const state = () => page.evaluate(() => window.session.state);
  const open = async (path = '/a.txt') => {
    await action('openFile', path, true);
    await finish(await request('/file?path=' + encodeURIComponent(path), 'GET'), { path, content: 'original', revision: 'r1' });
  };
  const edit = async (id = 'lease1') => {
    await action('enterFileEditMode');
    const index = await request('/file/lease', 'POST');
    await finish(index, { lease: { serverId: 'one', leaseId: id } });
    return page.evaluate(i => JSON.parse(window.requests[i].body), index);
  };

  await open(); await edit();
  const editor = page.getByRole('textbox', { name: 'a.txt contents', exact: true });
  const dialog = page.getByRole('dialog', { name: 'a.txt', exact: true });
  const focused = locator => locator.evaluate(element => element === document.activeElement);
  await page.locator('[data-file-code-editor-measured="true"] .cm-content[aria-readonly="false"]').waitFor();
  await editor.focus();
  await page.keyboard.press('Shift+Tab');
  assert(await focused(dialog.getByRole('button', { name: 'Copy entire file', exact: true })),
    `Shift+Tab from editor focused ${await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 240))}`);
  await page.keyboard.press('Tab');
  assert(await focused(editor));
  await page.keyboard.press('Tab');
  assert(await focused(dialog.getByRole('button', { name: 'Cancel', exact: true })));
  await action('setEditorText', 'sent');
  await page.evaluate(() => window.heartbeat());
  const heartbeat = await request('/heartbeat', 'POST');
  await dialog.getByRole('button', { name: 'Save', exact: true }).focus();
  await page.keyboard.press('Control+s');
  const save = await request('/file', 'PUT');
  await page.locator('.cm-content[contenteditable="true"]').waitFor();
  await action('setEditorText', 'newer text');
  await finish(save, { revision: 'r2' });
  assert.equal((await state()).editorText, 'newer text');
  assert.equal((await state()).savedEditorText, 'sent');
  assert.equal((await state()).dirty, true);
  assert.equal((await state()).fileEditMode, false);
  await finish(heartbeat, 'Lease consumed', true);
  assert.equal((await state()).fileLeaseMessage, '');
  await page.getByRole('button', { name: 'Close editor', exact: true }).click();
  assert.equal((await state()).discardEditorRequest.action, 'close');
  await action('setDiscardEditorRequest', null);
  assert.equal((await edit('lease2')).revision, 'r2');
  await editor.focus();
  await page.keyboard.press('Control+s');
  await finish(await request('/file', 'PUT'), 'Injected save failure', true);
  await dialog.getByText('Could not save this file', { exact: true }).waitFor();
  assert.equal((await state()).editorText, 'newer text');
  assert.equal((await state()).fileReadError, '');
  assert(await dialog.getByRole('button', { name: 'Save', exact: true }).isEnabled());
  await action('saveFile');
  await finish(await request('/file', 'PUT'), { revision: 'r3' });
  assert.equal((await state()).dirty, false);

  await action('openFile', '/late.txt');
  const lateRead = await request('/file?path=%2Flate.txt', 'GET');
  await action('requestCloseEditor');
  await finish(lateRead, { path: '/late.txt', content: 'late', revision: 'old' });
  assert.equal((await state()).selectedPath, '');
  await action('openFile', '/old.txt');
  const oldRead = await request('/file?path=%2Fold.txt', 'GET');
  await action('openFile', '/new.txt');
  const newRead = await request('/file?path=%2Fnew.txt', 'GET');
  await finish(oldRead, 'Late read failure', true);
  assert.equal((await state()).fileOpening, true);
  assert.equal((await state()).fileReadError, '');
  await finish(newRead, { path: '/new.txt', content: 'new', revision: 'r1' });

  await action('enterFileEditMode');
  const lateLease = await request('/file/lease', 'POST');
  await action('requestCloseEditor');
  await finish(lateLease, { lease: { serverId: 'one', leaseId: 'orphan' } });
  await request('/file/lease/orphan', 'DELETE');
  assert.equal((await state()).fileEditMode, false);

  await open(); await edit('old-heartbeat');
  await page.evaluate(() => window.heartbeat());
  const oldHeartbeat = await request('/heartbeat', 'POST');
  await open('/heartbeat.txt'); await edit('current-heartbeat');
  await finish(oldHeartbeat, { lease: { serverId: 'one', leaseId: 'old-heartbeat' } });
  await action('setEditorText', 'current'); await action('saveFile');
  const heartbeatSave = await request('/file', 'PUT');
  assert.equal(await page.evaluate(i => JSON.parse(window.requests[i].body).leaseId, heartbeatSave), 'current-heartbeat');
  await finish(heartbeatSave, { revision: 'current' });

  await open(); await action('enterFileEditMode');
  const failedLease = await request('/file/lease', 'POST');
  await open('/lease.txt'); await action('enterFileEditMode');
  const currentLease = await request('/file/lease', 'POST');
  await finish(failedLease, 'Old lease failure', true);
  assert.equal((await state()).fileLeaseBusy, true);
  assert.equal((await state()).fileLeaseMessage, '');
  await finish(currentLease, { lease: { serverId: 'one', leaseId: 'current' } });

  for (const fail of [false, true]) {
    await open(); await edit(); await action('setEditorText', 'old save');
    await action('saveFile');
    const oldSave = await request('/file', 'PUT');
    await open('/next.txt'); await edit('next');
    await action('setEditorText', 'next save'); await action('saveFile');
    const nextSave = await request('/file', 'PUT');
    await finish(oldSave, fail ? 'Late save failure' : { revision: 'old' }, fail);
    assert.equal((await state()).fileSaving, true);
    assert.equal((await state()).savedEditorText, 'original');
    assert.equal((await state()).fileReadError, '');
    await finish(nextSave, { revision: 'next' });
  }

  await action('openFile', '/scope.txt');
  const scopeRead = await request('/file?path=%2Fscope.txt', 'GET');
  await page.evaluate(() => window.changeScope('two'));
  await finish(scopeRead, { path: '/scope.txt', content: 'stale scope', revision: 'old' });
  assert.equal((await state()).selectedPath, '');
  await open();
  await action('enterFileEditMode');
  const unmountedLease = await request('/file/lease', 'POST');
  await page.evaluate(() => window.unmount());
  await finish(unmountedLease, { lease: { serverId: 'two', leaseId: 'unmounted' } });
  await request('/file/lease/unmounted', 'DELETE');
  assert.deepEqual(errors, []);
  console.log('File editor session smoke passed: saved text, lease renewal, stale reads/saves/heartbeats, scope changes, and unmount cleanup.');
} finally {
  await browser.close();
}
