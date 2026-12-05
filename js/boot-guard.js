'use strict';
/* =========================================================================
   Boot guard (loaded first). If the app fails to start, show the real error
   on screen instead of a blank page, with a one-click repair that clears the
   app's cached files (never your books, which live in this browser's storage)
   and reloads the newest version.
   ========================================================================= */
(function () {
  const errors = [];
  window.__cfoBootErrors = errors;
  window.addEventListener('error', e => {
    const where = e.filename ? ` (${String(e.filename).split('/').pop()}:${e.lineno})` : (e.target && e.target.src ? ` (could not load ${String(e.target.src).split('/').pop()})` : '');
    errors.push((e.message || 'Error') + where);
  }, true);
  window.addEventListener('unhandledrejection', e => { errors.push('Promise: ' + ((e.reason && e.reason.message) || e.reason)); });

  async function repair() {
    try { const regs = navigator.serviceWorker ? await navigator.serviceWorker.getRegistrations() : []; await Promise.all(regs.map(r => r.unregister())); } catch (e) { /* ignore */ }
    try { const keys = window.caches ? await caches.keys() : []; await Promise.all(keys.map(k => caches.delete(k))); } catch (e) { /* ignore */ }
    location.replace(location.pathname + '?r=' + Date.now() + location.hash);
  }

  function showFailure() {
    const box = document.createElement('div');
    box.id = 'boot-failure';
    box.style.cssText = 'max-width:680px;margin:40px auto;padding:22px 24px;background:#fff;border:1px solid #f1c0c0;border-radius:10px;font:15px/1.5 system-ui,Segoe UI,sans-serif;color:#1b2430';
    box.innerHTML = '<h2 style="margin:0 0 6px;font-size:20px">CFO System could not start</h2>' +
      '<p style="margin:0 0 12px;color:#555">Your books are safe: they are stored in this browser and in Google Drive, and nothing below deletes them.</p>' +
      '<p style="margin:0 0 8px"><b>1.</b> Click <b>Repair &amp; reload</b>. It clears the app\'s cached program files and loads the newest version.</p>' +
      '<p style="margin:0 0 12px"><b>2.</b> If it still shows this page, copy the error below and send it.</p>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px"><button id="bg-repair" style="padding:8px 14px;border-radius:6px;border:0;background:#1f7fd8;color:#fff;font-weight:600;cursor:pointer">Repair &amp; reload</button>' +
      '<button id="bg-copy" style="padding:8px 14px;border-radius:6px;border:1px solid #ccc;background:#fff;cursor:pointer">Copy error</button></div>' +
      '<pre id="bg-err" style="white-space:pre-wrap;background:#f6f7f9;border-radius:6px;padding:10px;font-size:12px;max-height:260px;overflow:auto"></pre>';
    const target = document.getElementById('view') || document.body;
    target.innerHTML = '';
    target.appendChild(box);
    const text = (errors.length ? errors.join('\n') : 'No error message was reported.') + '\n\n' + navigator.userAgent + '\n' + location.href;
    document.getElementById('bg-err').textContent = text;
    document.getElementById('bg-repair').onclick = repair;
    document.getElementById('bg-copy').onclick = () => { try { navigator.clipboard.writeText(text); } catch (e) { /* ignore */ } };
  }

  window.addEventListener('load', () => setTimeout(() => {
    const started = document.querySelector('#menubar li') || document.getElementById('lock');
    if (!started) showFailure();
  }, 2500));
})();
