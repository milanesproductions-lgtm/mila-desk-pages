// Mila.Desk. Copyright (c) 2026 Jhoun Milanes (Milanes Production). All rights reserved. See LICENSE.txt. MD-ORIGIN-7F3A91C2
// Novedades poster (owner's request 2026-11-21): after an update, the first time the person
// opens Creator Connections, a poster in the style of mila-desk.com shows what changed. It
// replaces the box that used to open in the popup. «Entendido», ✕, Esc or a click outside
// mark the version as seen (milaLastSeenVersion), so it shows once per update. Drawn in a
// closed Shadow DOM so Amazon's styles can't touch it; only our own text goes in it.
(() => {
  'use strict';
  // The admin panel loads this file too, only to preview a notice (MilaNoticePoster.preview).
  const onAmazon = location.hostname.endsWith('amazon.com');
  if (window.top !== window || (onAmazon && document.getElementById('mila-news-poster'))) return;
  const t = (text, vars) => globalThis.MilaI18n ? MilaI18n.t(text, vars) : text;
  const current = chrome.runtime.getManifest().version;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function cards(notes) {
    const grid = el('div', 'grid');
    for (const item of notes.flatMap(n => n.items)) {
      const p = MilaCore.releaseNoteParts(t(item));
      const card = el('div', 'item'), body = el('div');
      const ico = el('div', 'ico'); ico.append(globalThis.MilaIcons ? MilaIcons.node(p.name) : p.icon);
      card.append(ico, body);
      if (p.title) body.append(el('b', '', p.title));
      body.append(el('span', '', p.text));
      grid.append(card);
    }
    return grid;
  }

  function history(notes) {
    const list = el('div', 'all');
    for (const n of notes) {
      list.append(el('b', '', t('Versión {v}', { v: n.version })));
      for (const item of n.items) list.append(el('div', '', '• ' + t(item)));
    }
    return list;
  }

  function show(notes) {
    const host = el('div'); host.id = 'mila-news-poster';
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647';
    const root = host.attachShadow({ mode: 'closed' });
    const style = el('style', '', CSS);
    const back = el('div', 'back'), poster = el('div', 'poster'), glass = el('div', 'glass');
    poster.setAttribute('role', 'dialog'); poster.setAttribute('aria-modal', 'true'); poster.setAttribute('aria-labelledby', 'mila-news-title');
    poster.append(el('div', 'sphere s1'), el('div', 'sphere s2'), el('div', 'sphere s3'), glass);
    back.append(poster);

    const top = el('div', 'top'), close = el('button', 'close', '✕');
    close.type = 'button'; close.title = t('Cerrar'); close.setAttribute('aria-label', t('Cerrar'));
    top.append(el('div', 'mark', 'M'), el('div', 'brand', 'Mila.Desk'), close);
    const h1 = el('h1'); h1.id = 'mila-news-title';
    h1.append(t('Lo nuevo en') + ' ', el('em', '', 'Mila.Desk'));
    const label = el('div', 'label', t('Novedades · versión {v}', { v: current }));
    const lede = el('p', 'lede', t('Esto cambió desde la última vez que entraste.'));
    const content = el('div', 'content'); content.append(cards(notes));

    const foot = el('div', 'foot'), ok = el('button', 'btn', t('Entendido')), all = el('button', 'link', t('Ver todas las novedades'));
    ok.type = all.type = 'button';
    foot.append(ok, all, el('span', 'small', t('Herramienta independiente: no afiliada ni respaldada por Amazon.')));
    glass.append(top, label, h1, lede, content, foot);
    root.append(style, back);

    const done = () => {
      chrome.storage.local.set({ milaLastSeenVersion: current }).catch(() => {});
      document.removeEventListener('keydown', onKey, true);
      host.remove();
      checkNotice();
    };
    const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); done(); } };
    ok.addEventListener('click', done);
    close.addEventListener('click', done);
    back.addEventListener('click', e => { if (e.target === back) done(); });
    document.addEventListener('keydown', onKey, true);
    all.addEventListener('click', () => {
      label.textContent = t('Todas las novedades');
      lede.hidden = true; all.hidden = true;
      content.replaceChildren(history(MilaCore.releaseNotesSince('0', current)));
    });
    document.body.append(host);
    ok.focus();
  }

  // Avisos en vivo (owner, 2026-12-03): the owner's notice from the admin panel, in this same
  // poster. Only her text goes in, as text; the button opens her https link in a new tab.
  function showNotice(n, preview = false) {
    const host = el('div'); host.id = 'mila-news-poster';
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647';
    const root = host.attachShadow({ mode: 'closed' });
    const back = el('div', 'back'), poster = el('div', 'poster'), glass = el('div', 'glass');
    poster.setAttribute('role', 'dialog'); poster.setAttribute('aria-modal', 'true'); poster.setAttribute('aria-labelledby', 'mila-news-title');
    poster.append(el('div', 'sphere s1'), el('div', 'sphere s2'), el('div', 'sphere s3'), glass);
    back.append(poster);
    const top = el('div', 'top'), close = el('button', 'close', '✕');
    close.type = 'button'; close.title = t('Cerrar'); close.setAttribute('aria-label', t('Cerrar'));
    top.append(el('div', 'mark', 'M'), el('div', 'brand', 'Mila.Desk'), close);
    // English version when the person uses the extension in English (2026-12-09).
    const text = globalThis.MilaCore?.announcementText ? MilaCore.announcementText(n, globalThis.MilaI18n ? MilaI18n.locale() : '') : n;
    const h1 = el('h1', '', text.title); h1.id = 'mila-news-title';
    const foot = el('div', 'foot');
    const links = [[n.link, n.linkLabel, 'btn'], [n.link2, n.link2Label, n.link ? 'btn alt' : 'btn']].filter(l => l[0]);
    for (const [href, text, cls] of links) {
      const go = el('a', cls, text || t('Abrir enlace'));
      go.href = href; go.target = '_blank'; go.rel = 'noopener noreferrer';
      foot.append(go);
    }
    const ok = el('button', links.length ? 'link' : 'btn', t('Entendido'));
    ok.type = 'button';
    // The owner's poll (2026-12-05): her question and answers, written by her (not translated). The answer closes it too.
    const rsvp = n.poll ? el('div', 'rsvp') : null;
    if (rsvp) {
      if (n.poll.q) rsvp.append(el('div', 'q', n.poll.q));
      n.poll.options.forEach((text, i) => {
        const b = el('button', i ? 'btn alt' : 'btn', text); b.type = 'button';
        b.addEventListener('click', () => done(i));
        rsvp.append(b);
      });
    }
    foot.append(ok, el('span', 'small', t('Herramienta independiente: no afiliada ni respaldada por Amazon.')));
    // The class time, always in Miami time and saying so (owner, 2026-12-03).
    const when = n.until ? el('div', 'when', `${MilaCore.miamiText(n.until, globalThis.MilaI18n ? MilaI18n.locale() : 'es-DO')} (${t('hora de Miami')})`) : null;
    // The owner's picture (2026-12-09): only https, as an image (never as HTML).
    const pic = /^https:\/\/\S+$/.test(n.image || '') ? Object.assign(el('img', 'pic'), { src: n.image, alt: '', referrerPolicy: 'no-referrer' }) : null;
    if (pic) pic.addEventListener('error', () => pic.remove());
    glass.append(...[top, el('div', 'label', t('Aviso de Mila.Desk')), pic, h1, when, el('p', 'lede notice', text.body), rsvp, foot].filter(Boolean));
    root.append(el('style', '', CSS), back);
    // At that time the notice closes by itself (it stops showing everywhere then too).
    const left = n.until ? Date.parse(n.until) - Date.now() : NaN;
    const expire = !preview && left > 0 && left < 2 ** 31 ? setTimeout(() => { document.removeEventListener('keydown', onKey, true); host.remove(); }, left) : null;
    const done = choice => {
      clearTimeout(expire);
      if (!preview) chrome.runtime.sendMessage({ type: 'MILA_ANNOUNCEMENT_SEEN', id: n.id, sent_at: n.sent_at, choice: Number.isInteger(choice) ? choice : null }).catch(() => {});
      document.removeEventListener('keydown', onKey, true);
      host.remove();
    };
    const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); done(); } };
    ok.addEventListener('click', () => done());
    close.addEventListener('click', () => done());
    back.addEventListener('click', e => { if (e.target === back) done(); });
    document.addEventListener('keydown', onKey, true);
    document.body.append(host);
    ok.focus();
  }

  async function checkNotice() {
    try {
      if (document.hidden || document.getElementById('mila-news-poster')) return;
      const res = await chrome.runtime.sendMessage({ type: 'MILA_ANNOUNCEMENT' });
      if (res?.notice && !document.getElementById('mila-news-poster')) showNotice(res.notice);
    } catch {}
  }

  async function start() {
    try {
      if (globalThis.MilaI18n) await MilaI18n.load().catch(() => {});
      const { milaLastSeenVersion } = await chrome.storage.local.get('milaLastSeenVersion');
      const notes = MilaCore.releaseNotesSince(milaLastSeenVersion, current);
      if (notes.length && !document.getElementById('mila-news-poster')) show(notes);
      else checkNotice();
    } catch {}
    // A notice sent while Creator Connections stays open shows within a few minutes.
    setInterval(checkNotice, 3 * 60000);
  }

  // Official-site look (web/index.html). System fonts only: Amazon's page blocks web fonts,
  // and the poster makes no outside request.
  const CSS = `
:host{all:initial}
*{box-sizing:border-box}
[hidden]{display:none!important}
.back{position:fixed;inset:0;background:rgba(14,12,11,.55);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);display:grid;place-items:center;padding:24px;font:400 16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;color:#fbf6f1}
.poster{position:relative;width:min(880px,100%);max-height:calc(100vh - 48px);display:flex;overflow:hidden;border-radius:30px;background:#0e0c0b;border:1px solid rgba(255,244,235,.15);box-shadow:0 40px 120px rgba(0,0,0,.55)}
.sphere{position:absolute;border-radius:50%;background:radial-gradient(circle at 33% 27%,#ffe88a 0,#ffb21a 20%,#ff7d0c 50%,#ff5800 68%,#b83200 100%);box-shadow:inset -18px -24px 60px rgba(110,25,0,.55),0 40px 120px rgba(255,88,0,.3)}
.s1{width:300px;height:300px;right:-80px;top:-110px}
.s2{width:130px;height:130px;left:-40px;bottom:-40px}
.s3{width:46px;height:46px;left:52%;top:26px}
.glass{position:relative;flex:1;min-width:0;display:flex;flex-direction:column;margin:22px;padding:34px 36px 28px;border-radius:24px;background:linear-gradient(135deg,rgba(26,21,18,.78),rgba(26,21,18,.5));-webkit-backdrop-filter:blur(24px) saturate(150%);backdrop-filter:blur(24px) saturate(150%);border:1px solid rgba(255,244,235,.15);box-shadow:inset 0 1px 0 rgba(255,255,255,.17)}
.top{display:flex;align-items:center;gap:10px}
.mark{width:34px;height:34px;border-radius:10px;background:#ff5800;color:#141414;display:grid;place-items:center;font:900 20px/1 "Arial Black",Helvetica,sans-serif}
.brand{font:800 18px/1 "Arial Black",Helvetica,sans-serif}
.close{margin-left:auto;width:36px;height:36px;border-radius:12px;border:1px solid rgba(255,244,235,.2);background:rgba(255,244,235,.06);color:#fbf6f1;font-size:18px;cursor:pointer}
.label{margin-top:26px;font-weight:700;font-size:12px;line-height:1.2;letter-spacing:.14em;text-transform:uppercase;color:#ff8a4c}
h1{margin:8px 0 6px;font:900 44px/1.05 "Arial Black",Helvetica,sans-serif;letter-spacing:-.02em;color:#fbf6f1}
h1 em{font-style:normal;color:#ff5800}
.lede{color:#e2d9d2;font-size:17px;max-width:36em;margin:0}
.when{margin:2px 0 4px;color:#ff8a4c;font-weight:700;font-size:16px}
.pic{display:block;width:100%;max-height:34vh;object-fit:contain;border-radius:14px;margin:4px 0 10px;background:rgba(255,244,235,.04)}
.rsvp{display:flex;gap:10px;flex-wrap:wrap;margin-top:14px}.rsvp .q{flex-basis:100%;font-weight:700}.lede.notice{white-space:pre-line;overflow-wrap:anywhere;max-height:45vh;overflow:auto;margin-top:6px}
a.btn{display:inline-flex;align-items:center;text-decoration:none}
.btn.alt{background:rgba(255,244,235,.08);color:#fbf6f1;border:1px solid rgba(255,138,76,.6)}
.content{margin-top:24px;min-height:0;overflow:auto}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.item{display:flex;gap:12px;padding:16px;border-radius:18px;background:linear-gradient(135deg,rgba(255,244,235,.09),rgba(255,244,235,.03));border:1px solid rgba(255,244,235,.12)}
.ico{flex:none;width:40px;height:40px;border-radius:12px;background:rgba(255,88,0,.16);border:1px solid rgba(255,88,0,.4);display:grid;place-items:center;font-size:20px}
.ico svg{width:22px;height:22px;color:#ff8a4c}
.item b{display:block;font-weight:700;font-size:16px;line-height:1.25;margin-bottom:3px}
.item span{color:#b7ada5;font-size:14px;line-height:1.45}
.all{display:grid;gap:4px;color:#e2d9d2;font-size:14px;line-height:1.45}
.all b{margin-top:10px;color:#ff8a4c;font-size:13px}
.all b:first-child{margin-top:0}
.foot{display:flex;align-items:center;gap:14px;margin-top:24px;flex-wrap:wrap}
.btn{min-height:50px;padding:0 26px;border-radius:15px;border:0;background:#ff5800;color:#140a04;font:700 16px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;cursor:pointer}
.link{color:#b7ada5;font:inherit;font-size:14px;text-decoration:underline;text-underline-offset:3px;cursor:pointer;background:none;border:0;padding:0}
.small{margin-left:auto;color:#857a72;font-size:12px}
button:focus-visible{outline:2px solid #ffb21a;outline-offset:3px}
button:active{transform:scale(.96);filter:brightness(.88)}
@media (max-width:640px){.grid{grid-template-columns:1fr}.glass{margin:12px;padding:24px 20px 20px}h1{font-size:32px}.small{margin-left:0}}
`;

  if (onAmazon) start();
  else globalThis.MilaNoticePoster = { preview: n => { document.getElementById('mila-news-poster')?.remove(); showNotice(n, true); } };
})();
