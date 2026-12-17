const { app, BrowserWindow, session } = require('electron');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { RegistrationWebmail } = require('../registration-webmail');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'harktabs-webmail-qa-')));
const output = path.resolve(__dirname, '../qa-output/webmail-ui-result.json');
const timer = setTimeout(() => { fs.writeFileSync(output, JSON.stringify({ ok: false, error: 'timeout' })); app.exit(1); }, 25000);
app.whenReady().then(async () => {
  let w, mailbox;
  try {
    const s = session.fromPartition('webmail-fixture');
    const url = 'https://auth.hark.com/api/auth/magic-link/verify?token=QA-ONLY&callbackURL=https%3A%2F%2Fhark.com%2Fset-password';
    const mail = `<div class="mailHeader"><span>noreply@hark.com</span><span>To: hark7@example.com</span></div><iframe srcdoc="<a href='${url.replaceAll('&','&amp;')}'>Verify Hark</a>"></iframe>`;
    const html = `<!doctype html><meta charset="utf-8"><button id="folder">Hark-INBOX</button><button id="refresh">刷新</button><div id="list"></div><div id="reader"></div><script>document.querySelector('#refresh').onclick=()=>{document.querySelector('#list').innerHTML='<div role="row" data-mid="new-message">noreply@hark.com Hark verification</div>';document.querySelector('[role=row]').onclick=()=>{document.querySelector('#reader').innerHTML=${JSON.stringify(mail)}}};</script>`;
    s.protocol.handle('https', () => new Response(html, { headers: { 'content-type': 'text/html' } }));
    w = new BrowserWindow({ show: false, webPreferences: { session: s, sandbox: true } });
    await w.loadURL('https://mail.163.com/mailbox');
    const controller = new AbortController(); mailbox = new RegistrationWebmail({ webmailAccountId: 'mail-1', mailFolder: 'Hark-INBOX' }, controller.signal,
      { ensureMail() {}, getMail: () => w.webContents, showMail() {}, providerFor: () => '163' });
    await mailbox.connect(); const baseline = await mailbox.baseline(); assert.equal(baseline.mode, 'webmail');
    const proof = await mailbox.waitForProof({ email: 'hark7@example.com', baseline, timeoutSec: 10, kind: 'link' });
    assert.equal(proof.kind, 'link'); assert.equal(new URL(proof.url).searchParams.get('token'), 'QA-ONLY');
    await mailbox.close(); controller.abort();
    fs.writeFileSync(output, JSON.stringify({ ok: true, refreshed: true, matchedRecipient: true, inheritedFrameLinkRead: true, submitted: false }, null, 2));
    clearTimeout(timer); w.destroy(); app.exit(0);
  } catch (e) { fs.writeFileSync(output, JSON.stringify({ ok: false, error: e.stack, parts: await mailbox?.collect(), frames: w?.webContents.mainFrame.framesInSubtree.map(f=>({url:f.url,parent:f.parent?.url})), html:await w?.webContents.executeJavaScript('document.body.innerHTML') })); clearTimeout(timer); w?.destroy(); app.exit(1); }
});
