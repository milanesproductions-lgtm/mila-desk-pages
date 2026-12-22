// Mila.Desk. Copyright (c) 2026 Jhoun Milanes (Milanes Production). All rights reserved. See LICENSE.txt. MD-ORIGIN-7F3A91C2
// Administrator page, opened in its own tab from the popup (owner's request, 2026-11-08):
// recent sign-ups, access gifts and codes, and Free Samples review. It uses the session the
// popup already signed in with, through the service worker, which answers only this page.
// Every action is checked again by the database (is_admin), not only by this page.
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[m]));
  const SOURCE_LABELS = { licencia: 'Suscripción', codigo_beta: 'Código', admin: 'Regalo' };
  const FILL_PAUSE = 1500, FILL_AGAIN_AFTER = 24 * 60 * 60 * 1000;
  let signups = [], approved = [], categoriesReady = false, filling = false, me = '';
  // Who brought each person (name of the code group they redeemed), shown as «Afiliado de …».
  let mentors = new Map();
  let mentorAccounts = []; // each mentor's linked account (admin_mentor_accounts)
  // A mentor who redeemed her own code is not her own affiliate (ysmaliarodriguezc, owner 2026-12-14).
  const selfAffiliate = (id, mentor) => !!mentor && mentorAccounts.some(a => a.user_id === id && a.name.toLowerCase() === String(mentor).trim().toLowerCase());
  async function loadMentors() {
    try { const rows = await rpc('admin_user_mentors'); mentors = new Map((Array.isArray(rows) ? rows : []).filter(r => r.mentor).map(r => [r.user_id, r.mentor])); }
    catch { mentors = new Map(); }
  }

  async function connection() {
    const res = await chrome.runtime.sendMessage({ type: 'MILA_ADMIN_CONNECTION' }).catch(() => null);
    if (!res?.ok) throw new Error(res?.error || 'Inicia sesión en Mila.Desk desde el popup.');
    return res;
  }
  async function request(path, { method = 'GET', body, prefer } = {}) {
    const c = await connection();
    let response;
    try {
      response = await fetch(`${c.url}/rest/v1/${path}`, {
        method,
        headers: { apikey: c.key, Authorization: `Bearer ${c.token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(prefer ? { Prefer: prefer } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
    } catch { throw new Error('No se pudo conectar con la nube de Mila.Desk. Comprueba tu conexión.'); }
    const raw = await response.text();
    let data = null;
    if (raw) { try { data = JSON.parse(raw); } catch { data = raw; } }
    if (!response.ok) {
      const error = new Error(data?.message || data?.error || `Error en la nube de Mila.Desk (${response.status}).`);
      error.status = response.status;
      throw error;
    }
    return data;
  }
  const icon = name => MilaIcons.svg(name); // Lucide line icons instead of emojis (owner, 2026-11-29)
  const rpc = (name, body = {}) => request(`rpc/${name}`, { method: 'POST', body });
  const date = iso => iso ? new Date(iso).toLocaleString('es-DO', { day: '2-digit', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—';
  const endOfDay = value => value ? new Date(`${value}T23:59:59`).toISOString() : null;
  const accessText = row => {
    if (!row.plan) return 'Sin acceso';
    const active = !row.expires_at || Date.parse(row.expires_at) > Date.now();
    return withMentor(MilaCore.describeAccess({ active, plan: row.plan, expires_at: row.expires_at }), row);
  };
  // «Prueba gratis» (a code's free month) becomes «Afiliado de Ysmalia»; other plans keep their name and add it.
  const withMentor = (text, row) => {
    const mentor = mentors.get(row.user_id);
    if (!mentor) return text;
    return row.plan === 'beta' ? text.replace('Prueba gratis', `Afiliado de ${mentor}`) : `${text} · afiliado de ${mentor}`;
  };

  // ── Recent sign-ups ─────────────────────────────────────────────────────────────
  // One Mila.Desk account = one Amazon account (owner's request 2026-11-28): the storefront each
  // account is linked to, and «Desligar» for someone who really changed Amazon accounts.
  let amazonLinks = new Map();
  // ⚠️ Pago fallido (owner's request 2026-11-28): the charge failed; Premium lasts 1 day after it
  // and comes back by itself if Paddle charges later.
  let subStates = new Map();
  const failedPayment = r => subStates.get(r.user_id)?.status === 'past_due';
  function failedTag(r) {
    if (!failedPayment(r)) return '';
    const until = Date.parse(subStates.get(r.user_id).access_until || '');
    const text = Number.isFinite(until) && until > Date.now() ? `Pago fallido · Premium hasta ${date(new Date(until).toISOString())}` : 'Pago fallido · sin Premium';
    return ` <span class="tag warn" title="Paddle sigue intentando cobrar; si lo logra, Premium vuelve solo">${icon('triangle-alert')} ${esc(text)}</span>`;
  }
  // «Esperando tarjeta» (owner 2026-12-18): she redeemed a code that asks for a card but hasn't put
  // it yet, so she has no access row and no subscription; until now that looked like any free account.
  function cardWaitTag(r) {
    const mentor = mentors.get(r.user_id);
    if (r.plan || !mentor || subStates.has(r.user_id) || selfAffiliate(r.user_id, mentor)) return '';
    return ` <span class="tag warn" title="Canjeó el código, pero sus días gratis y su Premium empiezan cuando ponga la tarjeta en la página de pago">${esc(`Esperando tarjeta · código de ${mentor}`)}</span>`;
  }
  // Registros (owner, 2026-12-05): no «Amazon: handle» line; a user icon next to the name opens her
  // linked storefront (grey while not linked yet), and «Desligar» stays.
  function amazonLinkCell(r) {
    const l = amazonLinks.get(r.user_id), handle = String(l?.handle || '');
    const link = handle ? ` <a href="https://www.amazon.com/shop/${encodeURIComponent(handle)}" target="_blank" rel="noopener" title="Ver su storefront (${esc(handle)})" aria-label="Ver su storefront">${icon('user')}</a>`
      : ` <span class="hint" title="Todavía no ha ligado su storefront" style="opacity:.45">${icon('user')}</span>`;
    return link + (l ? ` <button type="button" class="small" data-unlink="${esc(r.user_id)}" data-unlink-name="${esc(r.username || r.email)}" title="La próxima vez que use Mila.Desk se liga a la cuenta de Amazon que tenga abierta">Desligar</button>` : '');
  }
  async function unlinkAmazon(button) {
    if (!confirm(`¿Desligar a ${button.dataset.unlinkName} de su cuenta de Amazon? La próxima vez que use Mila.Desk se liga a la cuenta de Amazon que tenga abierta.`)) return;
    button.disabled = true;
    try {
      await rpc('admin_amazon_unlink', { p_user: button.dataset.unlink });
      amazonLinks.delete(button.dataset.unlink);
      $('signupMsg').textContent = `${button.dataset.unlinkName} quedó desligada de Amazon.`;
      renderSignups();
    } catch (error) { button.disabled = false; $('signupMsg').textContent = error.message; }
  }
  async function loadSignups() {
    const msg = $('signupMsg');
    msg.textContent = '';
    try {
      const [rows, links, subs] = await Promise.all([rpc('admin_recent_signups', { p_limit: 500 }), rpc('admin_amazon_links').catch(() => []), rpc('admin_subscription_states').catch(() => []), loadMentors()]);
      subStates = new Map((Array.isArray(subs) ? subs : []).map(x => [x.user_id, x]));
      signups = Array.isArray(rows) ? rows : [];
      amazonLinks = new Map((Array.isArray(links) ? links : []).map(l => [l.user_id, l]));
      for (const l of amazonLinks.values()) if (l.handle && l.photo && !photoCache.get(l.handle)) photoCache.set(l.handle, l.photo);
      renderSignups();
      renderOnline();
      if (grants.length) renderGrants(); // emails and mentors for the access list
    } catch (error) {
      $('signupRows').innerHTML = '<tr><td colspan="6" class="empty">No se pudieron cargar los registros.</td></tr>';
      msg.textContent = error.status === 404 ? 'Falta aplicar en la base de datos la función de registros.' : error.message;
    }
  }
  // 🟢 En línea (owner's requests 2026-11-28 and 11-29): who has Mila.Desk open now, today, this
  // week, who has Premium but doesn't open it, and each person's card with her visits.
  let presence = null, onlineView = 'ahora';
  async function loadOnline() {
    try { presence = await rpc('admin_presence_overview'); $('onlineMsg').textContent = ''; }
    catch (error) { presence = null; $('onlineMsg').textContent = error.status === 404 ? 'Falta aplicar en la base de datos la función de «En línea».' : error.message; }
    renderOnline();
  }
  const ONLINE_VIEWS = {
    ahora: [p => p.online, 'en línea ahora', 'Nadie en línea en este momento.'],
    hoy: [p => p.visitsToday > 0 || (p.at && p.at >= new Date().setHours(0, 0, 0, 0)), 'usaron Mila.Desk hoy', 'Nadie ha usado Mila.Desk hoy todavía.'],
    semana: [p => p.visitsWeek > 0 || (p.at && Date.now() - p.at < 7 * 864e5), 'en los últimos 7 días', 'Nadie en los últimos 7 días.'],
    inactivas: [p => p.idle, `tienen Premium y no entran (${MilaCore.PRESENCE_IDLE_DAYS}+ días)`, 'Todas las personas con Premium han entrado en los últimos días.'],
    nunca: [p => p.never, 'nunca la abrieron', 'Todas la han abierto al menos una vez.']
  };
  const ONLINE_HINTS = {
    inactivas: 'Pagan, están en prueba o tienen un código, pero llevan días sin abrir Mila.Desk: son las que más pueden cancelar. Escríbeles antes. Ojo: quien todavía tiene una versión anterior a la 25.55.0 sale aquí aunque la use.',
    nunca: 'Se registraron pero no la han abierto desde que se guardan las visitas. Ojo: quien todavía tiene una versión anterior a la 25.55.0 sale aquí aunque la use.'
  };
  const agoText = at => { if (!at) return 'nunca'; const m = Math.round((Date.now() - at) / 60000); return m < 1 ? 'ahora' : m < 60 ? `hace ${m} min` : m < 24 * 60 ? `hace ${Math.round(m / 60)} h` : `hace ${Math.round(m / 1440)} días`; };
  let people = [];
  // Storefront photos (owner 2026-12-14): asked to the extension, 3 at a time. Since 2026-12-22 their
  // address is kept in the cloud and read again after a week, so the web admin (no extension) shows them too.
  const photoCache = new Map(), photoTried = new Set();
  let photoBusy = false, photoExtra = 60; // people not on screen, per opening: all are saved in a few visits
  async function loadPhotos() {
    const put = () => document.querySelectorAll('#onlineList a.av[data-handle]').forEach(a => {
      const url = photoCache.get(a.dataset.handle);
      if (url && !a.querySelector('img')) { const img = document.createElement('img'); img.src = url; img.alt = ''; img.referrerPolicy = 'no-referrer'; a.firstChild ? a.replaceChild(img, a.firstChild) : a.prepend(img); }
    });
    put();
    if (photoBusy || !globalThis.chrome?.runtime?.sendMessage) return;
    photoBusy = true;
    try {
      const due = new Set([...amazonLinks.values()].filter(l => l.handle && !photoTried.has(l.handle) && !(l.photo && Date.now() - Date.parse(l.photo_at) < 7 * 864e5)).map(l => l.handle));
      const todo = [...document.querySelectorAll('#onlineList a.av[data-handle]')].map(a => a.dataset.handle).filter(h => due.delete(h));
      const extra = [...due].slice(0, photoExtra); photoExtra -= extra.length; todo.push(...extra);
      const worker = async () => { for (let h; (h = todo.shift());) {
        photoTried.add(h);
        const r = await chrome.runtime.sendMessage({ type: 'MILA_ADMIN_STOREFRONT_PHOTO', handle: h }).catch(() => null);
        if (!r?.ok || !r.photo) continue; // a failed read keeps the photo already saved
        photoCache.set(h, r.photo); put();
        await rpc('admin_storefront_photo_set', { p_handle: h, p_photo: r.photo }).catch(() => {});
      } };
      await Promise.all([worker(), worker(), worker()]);
    } finally { photoBusy = false; }
  }
  function renderOnline() {
    // Without the admin herself (owner, 2026-12-01): she knows she is online.
    people = MilaCore.onlinePeople({ overview: Array.isArray(presence) ? presence : [], signups, subs: [...subStates.values()], mentors: new Map([...mentors].filter(([id, m]) => !selfAffiliate(id, m))), links: amazonLinks }).filter(p => p.user_id !== me);
    const online = people.filter(p => p.online);
    $('onlineBadge').hidden = !online.length; $('onlineBadge').textContent = online.length;
    $('onlineCardCount').textContent = online.length;
    $('onlineCardNames').textContent = online.length ? online.slice(0, 6).map(p => p.username || 'Sin usuario').join(', ') + (online.length > 6 ? ` y ${online.length - 6} más` : '') : 'Nadie en este momento';
    $('onlineStats').innerHTML = Object.entries(ONLINE_VIEWS).map(([key, [fn, label]]) => `<button type="button" class="stat ${onlineView === key ? 'on' : ''}" data-online="${key}"><b>${people.filter(fn).length}</b><span>${esc(label)}</span></button>`).join('');
    $('onlineViewHint').textContent = ONLINE_HINTS[onlineView] || '';
    const q = $('onlineSearch').value.trim().toLowerCase(), plan = $('onlinePlan').value;
    const list = people.filter(ONLINE_VIEWS[onlineView][0]).filter(p => (!plan || p.plan === plan) && (!q || String(p.username).toLowerCase().includes(q)));
    // Green: the newest version; yellow: even one behind (owner, 2026-12-14). The newest = the store's
    // or a newer one somebody already has (it came out before STORE_VERSION was updated here).
    const store = people.map(p => p.version).filter(Boolean).reduce((a, v) => MilaCore.compareVersions(v, a) > 0 ? v : a, MilaCore.STORE_VERSION || '');
    const verClass = p => !store || !p.version ? '' : MilaCore.compareVersions(p.version, store) < 0 ? 'ver-old' : 'ver-ok';
    // Redesign (owner 2026-12-14): plan = left border + chip; online = pulsing green ring on the photo;
    // version = text only. Photo (storefront) opens the storefront; the rest of the row opens the card.
    const day = ms => new Date(ms).toLocaleDateString('es-DO', { day: 'numeric', month: 'short' });
    const left = ms => Math.max(0, Math.ceil((ms - Date.now()) / 864e5));
    const planText = p => {
      const base = MilaCore.PLAN_LABELS[p.plan] || p.plan, u = p.until;
      if (!u) return p.plan === 'regalo' || p.plan === 'codigo' ? base + ' · sin fecha' : base;
      if (p.plan === 'pagando') return `${base} · renueva ${day(u)}`;
      if (p.plan === 'prueba') return `${base} · quedan ${left(u)} días`;
      if (p.plan === 'fallido') return `${base} · le quedan ${left(u)} días`;
      return p.plan === 'gratis' ? base : `${base} · hasta ${day(u)}`;
    };
    const PLAN_ICON = { pagando: 'credit-card', prueba: 'hourglass', fallido: 'triangle-alert', regalo: 'gift', codigo: 'ticket' };
    // The same icon as her «Mentora / Influencer / Afiliado» tag (owner 2026-12-14).
    const partnerIcon = id => {
      const a = mentorAccounts.find(x => x.user_id === id);
      const kind = a && mentorRows.find(m => m.name.toLowerCase() === a.name.toLowerCase())?.kind || 'mentora';
      return kind === 'influencer' ? 'smartphone' : kind === 'mila' ? 'gift' : 'graduation-cap';
    };
    const students = name => [...mentors].filter(([id, m]) => m === name && !selfAffiliate(id, m)).length;
    const roleChip = id => {
      const a = mentorAccounts.find(x => x.user_id === id); if (!a) return '';
      const kind = mentorRows.find(m => m.name.toLowerCase() === a.name.toLowerCase())?.kind || 'mentora';
      const n = students(a.name), who = kind === 'influencer' ? 'Influencer' : kind === 'mila' ? 'Afiliado' : 'Mentora';
      return `<span class="chip role">${icon(kind === 'influencer' ? 'smartphone' : kind === 'mila' ? 'gift' : 'graduation-cap')} ${who}${n ? ` · ${n} afil.` : ''}</span>`;
    };
    const avatar = p => {
      const handle = amazonLinks.get(p.user_id)?.handle || '', url = MilaCore.storefrontUrl ? MilaCore.storefrontUrl(handle) : '';
      const cached = photoCache.get(handle), face = cached ? `<img src="${esc(cached)}" alt="" referrerpolicy="no-referrer">` : esc((p.username || '?').trim().charAt(0).toUpperCase() || '?');
      return url ? `<a class="av" href="${esc(url)}" target="_blank" rel="noopener" title="Abrir su storefront" data-avatar data-handle="${esc(handle)}">${face}<i></i></a>` : `<span class="av">${face}<i></i></span>`;
    };
    $('onlineList').innerHTML = list.length ? list.slice(0, 300).map(p => {
      const ver = !p.version ? '<span class="ver">sin versión</span>' : verClass(p) === 'ver-old' ? `<span class="ver old" title="La más nueva es ${esc(store)}">${esc(p.version)} · vieja</span>` : `<span class="ver ok">${icon('check')} ${esc(p.version)}</span>`;
      const partner = mentorAccounts.some(x => x.user_id === p.user_id);
      return `<div class="item person pr ${p.online ? 'on' : ''} pl-${esc(p.plan)}" data-person="${esc(p.user_id)}" role="button" tabindex="0">
        ${avatar(p)}
        <div class="nm"><b>${esc(p.username || 'Sin usuario')}${partner ? ` <span class="pmark" title="Socia de Mila.Desk">${icon(partnerIcon(p.user_id))}</span>` : ''}${p.isNew ? ` <span class="newtag" title="Se registró el ${esc(date(p.createdAt))}">Nuevo</span>` : ''}</b><small>${p.online ? 'En línea ahora' : esc(agoText(p.at)[0].toUpperCase() + agoText(p.at).slice(1))}</small></div>
        <div class="chips"><span class="chip plan ${p.plan === 'pagando' ? 'solid' : ''}">${PLAN_ICON[p.plan] ? icon(PLAN_ICON[p.plan]) + ' ' : ''}${esc(planText(p))}</span>${roleChip(p.user_id)}${p.mentor ? `<span class="chip from">${icon('graduation-cap')} Afil. de ${esc(p.mentor)}</span>` : ''}</div>
        ${ver}
        <div class="nums"><span><b>${p.visitsToday}</b> hoy</span><span><b>${p.visitsWeek}</b> semana</span><span><b>${p.visitsTotal}</b> total</span></div></div>`;
    }).join('')
      : `<div class="empty">${esc(ONLINE_VIEWS[onlineView][2])}</div>`;
    loadPhotos();
  }
  // Uso de herramientas (owner, 2026-11-30): what ⏱ Tiempo ahorrado counts on her computers and the
  // videos she sent, from her cloud copy (25.56.0 or newer). Other clicks are not counted yet.
  // The web admin's copy of mila-core may be older, hence the fallback list (same as MilaCore.TIME_SAVED).
  const USAGE_KINDS = MilaCore.TIME_SAVED || [['savedMessage', 'Mensajes predeterminados'], ['outreach', 'Escribir a marcas (también Insistir)'], ['accept', 'Campañas aceptadas'], ['videoSend', 'Videos enviados a campañas'], ['analysis', 'Conversaciones revisadas en el análisis'], ['collab', 'Colaboraciones marcadas'], ['download', 'Videos descargados'], ['pin', 'Pines de Pinterest']];
  function usageHtml(use) {
    const counts = use?.counts || {}, rows = USAGE_KINDS.map(([k, label]) => [label, Number(counts[k]) || 0]).filter(([, n]) => n > 0).sort((x, y) => y[1] - x[1]);
    const vids = Number(use?.videos_total) || 0;
    if (!use || (!rows.length && !vids)) return `<h3>Uso de herramientas</h3><div class="hint">Todavía no hay datos de uso. Se guardan desde la versión 25.56.0, cuando usa Mila.Desk con la sesión iniciada.</div>`;
    const max = Math.max(1, ...rows.map(([, n]) => n));
    return `<h3>Uso de herramientas</h3>
      <div class="hint" style="margin-bottom:6px">Cuántas veces hizo cada cosa con Mila.Desk (por ejemplo, cuántas veces envió o pegó un mensaje predeterminado en un chat), no cuántos tiene guardados.</div>
      <div class="od-info">${rows.map(([label, n]) => `<span>${esc(label)}</span><b>${n.toLocaleString('es-DO')} <i style="display:inline-block;vertical-align:middle;height:6px;border-radius:3px;background:var(--o);width:${Math.max(4, Math.round(n / max * 120))}px"></i></b>`).join('')}
        <span>Videos enviados a campañas (guardados)</span><b>${vids} en total · ${Number(use.videos_week) || 0} en 7 días</b>
        ${use.since ? `<span>Contando desde</span><b>${esc(date(new Date(Number(use.since)).toISOString()))}</b>` : ''}</div>`;
  }
  async function openPerson(id, tab = '') {
    const p = people.find(x => x.user_id === id) || MilaCore.onlinePeople({ overview: Array.isArray(presence) ? presence : [], signups, subs: [...subStates.values()], mentors: new Map([...mentors].filter(([id, m]) => !selfAffiliate(id, m))), links: amazonLinks }).find(x => x.user_id === id);
    if (!p) return;
    const box = $('onlineDetail');
    box.hidden = false;
    box.innerHTML = `<div class="od-box"><div class="empty">Cargando…</div></div>`;
    let d = {};
    let use = null;
    try { [d, use] = await Promise.all([rpc('admin_presence_detail', { p_user: id }), rpc('admin_usage_detail', { p_user: id }).catch(() => null)]); d = d || {}; }
    catch (error) { box.innerHTML = `<div class="od-box"><div class="empty">${esc(error.message)}</div><button type="button" data-odclose>Cerrar</button></div>`; return; }
    const days = Array.isArray(d.days) ? d.days : [], max = Math.max(1, ...days.map(x => Number(x.visits) || 0));
    const mins = m => { m = Number(m) || 0; return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
    const latest = MilaCore.STORE_VERSION || MilaCore.RELEASE_NOTES?.[0]?.version || '';
    const old = latest && p.version && MilaCore.compareVersions(p.version, latest) < 0;
    const sub = subStates.get(id), row = signups.find(r => r.user_id === id);
    const until = sub?.access_until || row?.expires_at;
    const shop = MilaCore.storefrontUrl(p.handle);
    const sf = shop ? `<a class="btn primary" href="${esc(shop)}" target="_blank" rel="noopener" style="display:inline-block;padding:9px 13px;border-radius:9px;background:var(--o);color:#140a04;font-weight:800;text-decoration:none;font-size:12px">Ver su storefront ${icon('arrow-up-right')}</a>`
      : id === me ? '<span class="hint">Tu cuenta de administradora no se liga a Amazon, a propósito: así puedes entrar con cualquier cuenta de Amazon.</span>'
      : '<button type="button" disabled>Todavía no ha ligado Amazon</button>';
    box.innerHTML = `<div class="od-box" role="dialog" aria-label="Ficha de ${esc(p.username || 'la persona')}">
      <div class="head"><div><h2>${p.online ? '<span class="dot on"></span> ' : ''}${esc(p.username || 'Sin usuario')}</h2><div class="hint">${p.online ? 'En línea ahora' : 'Última vez: ' + esc(agoText(p.at))}</div></div><button type="button" data-odclose>${icon('x')} Cerrar</button></div>
      <div class="od-tabs"><button type="button" class="on" data-odtab="actividad">${icon('activity')} Actividad</button><button type="button" data-odtab="usos" data-user="${esc(id)}">${icon('chart-column')} Usos</button><button type="button" data-odtab="pagos">${icon('banknote')} Pagos</button><button type="button" data-odtab="correos" data-user="${esc(id)}">${icon('mail')} Correos</button></div>
      <div data-odpane="correos" hidden><div class="empty">Cargando…</div></div>
      <div data-odpane="usos" hidden><div class="empty">Cargando…</div></div>
      <div data-odpane="pagos" hidden>${pagosHtml(id, p)}</div>
      <div data-odpane="actividad">
      <div class="stats">${[[d.visits_today, 'veces hoy'], [d.visits_week, 'veces en la semana'], [d.visits_total, 'veces en total'], [mins(d.minutes_today), 'de uso hoy'], [mins(d.minutes_week), 'de uso en la semana']].map(([n, t]) => `<div class="stat"><b>${esc(n ?? 0)}</b><span>${esc(t)}</span></div>`).join('')}</div>
      <h3>Últimos 14 días</h3>
      <div class="od-bars">${days.map(x => `<i class="${Number(x.visits) ? '' : 'zero'}" style="height:${Math.round((Number(x.visits) || 0) / max * 100)}%" title="${esc(x.day)}: ${Number(x.visits) || 0} ${Number(x.visits) === 1 ? 'vez' : 'veces'}, ${esc(mins(x.minutes))}"></i>`).join('')}</div>
      <div class="od-days">${days.map(x => `<span>${esc(String(x.day).slice(8, 10))}</span>`).join('')}</div>
      ${usageHtml(use)}
      <div class="od-info">
        <span>Plan</span><b>${esc(MilaCore.PLAN_LABELS[p.plan])}${until && p.plan !== 'gratis' ? ` · hasta ${esc(date(until))}` : ''}</b>
        ${p.mentor ? `<span>La trajo</span><b>${esc(p.mentor)}</b>` : ''}
        <span>Se registró</span><b>${esc(date(p.createdAt))}</b>
        <span>Primera visita guardada</span><b>${esc(date(d.first_seen))}</b>
        <span>Versión</span><b>${esc(d.version || p.version || '—')}${old ? ` <span class="tag warn">vieja: la de la tienda es ${esc(latest)}</span>` : ''}</b>
        <span>Amazon</span><b>${esc(p.handle || (id === me ? 'no se liga (administradora)' : 'sin ligar'))}</b>
      </div>
      <div class="row" style="margin-top:14px">${sf}</div>
      </div>
    </div>`;
    personUse = use;
    if (tab) box.querySelector(`[data-odtab="${tab}"]`)?.click();
  }
  // 💳 Pagos (owner, 2026-12-02): from a row of Movimientos, what this person has paid and how she came.
  function pagosHtml(id, p) {
    const row = signups.find(r => r.user_id === id), sub = subStates.get(id);
    const own = (billing?.payments || []).filter(x => x.user_id === id);
    const t = MilaCore.earningsSummary({ payments: own }).totals;
    const charges = own.filter(x => x.kind === 'charge' && ['completed', 'paid'].includes(x.status)).sort((a, b) => String(a.occurred_at).localeCompare(String(b.occurred_at)));
    const first = charges[0]?.occurred_at, last = charges[charges.length - 1]?.occurred_at;
    const months = first ? Math.max(0, Math.floor((Date.now() - Date.parse(first)) / (30.44 * 864e5))) : 0;
    // shortcut: monthly or annual guessed from the amount (an annual charge is 100 USD or more); read the product if prices change.
    const kind = charges.length ? (Number(charges[charges.length - 1].total_cents) >= 10000 ? 'Anual' : 'Mensual') : '';
    const STATUS = { active: 'Activa, se renueva sola', on_trial: 'En prueba gratis', past_due: 'Pago fallido (Paddle sigue intentando)', canceled: 'Cancelada', paused: 'Pausada' };
    // Paused or canceled for the end of the period: our table still says «active» until that day, Paddle already knows.
    const mine = (upcoming?.rows || []).filter(r => r.user_id === id), stop = mine.length && mine.every(r => r.cancel_at || r.pause_at) ? mine[0] : null;
    const state = stop && ['active', 'on_trial'].includes(sub?.status) ? `${stop.cancel_at ? 'Canceló' : 'Pausó'}: tiene acceso hasta el ${date(stop.cancel_at || stop.pause_at)} y no se le cobra` : '';
    const how = p.mentor ? `Por ${esc(p.mentor)} (código de socia)` : row?.source === 'codigo_beta' ? 'Con un código' : row?.source === 'admin' ? 'Regalo tuyo' : 'Sola, sin código de socia';
    return `<div class="stats">${[[usd(t.grossCents), 'pagado en total'], [usd(t.keepCents), 'te llega a ti'], [t.charges, t.charges === 1 ? 'cobro' : 'cobros'], [t.refunds, t.refunds === 1 ? 'reembolso' : 'reembolsos']].map(([n, s]) => `<div class="stat"><b>${esc(n)}</b><span>${esc(s)}</span></div>`).join('')}</div>
      <div class="od-info">
        ${row?.email ? `<span>Correo</span><b>${esc(row.email)}</b>` : ''}
        <span>Se registró</span><b>${esc(date(p.createdAt || row?.created_at))}</b>
        <span>Cómo llegó</span><b>${how}</b>
        <span>Suscripción</span><b>${esc(state || (sub ? STATUS[sub.status] || sub.status : 'Nunca se suscribió con tarjeta'))}</b>
        ${kind ? `<span>Plan</span><b>${kind} (según el monto del último cobro)</b>` : ''}
        ${first ? `<span>Primer cobro</span><b>${esc(date(first))}</b><span>Lleva pagando</span><b>${months < 1 ? 'menos de un mes' : months === 1 ? '1 mes' : months + ' meses'}</b><span>Último cobro</span><b>${esc(date(last))}</b>` : ''}
        ${sub?.access_until ? `<span>${sub.status === 'active' && !state ? 'Próximo cobro' : 'Premium hasta'}</span><b>${esc(date(sub.access_until))}</b>` : ''}
      </div>
      ${own.length ? `<h3>Sus movimientos</h3><div class="tablewrap"><table><thead><tr><th>Fecha</th><th>Tipo</th><th>Cobrado</th><th>Te llega</th></tr></thead><tbody>${own.map(x => `<tr><td>${esc(date(x.occurred_at))}</td><td>${x.kind === 'refund' ? '<span class="tag warn">Reembolso</span>' : ['completed', 'paid'].includes(x.status) ? '<span class="tag ok">Cobro</span>' : esc(x.status)}</td><td>${esc(usd(x.total_cents))}</td><td><b>${esc(usd(x.kind === 'refund' ? -Number(x.net_cents || 0) : x.net_cents))}</b></td></tr>`).join('')}</tbody></table></div>` : '<div class="hint" style="margin-top:10px">Todavía no tiene cobros. Los pagos se guardan desde el 16 de noviembre de 2026.</div>'}`;
  }
  // 📊 Usos (owner, 2026-12-01): in the same card, a «Usos» button shows only what she uses, in
  // detail: per day, per part of Mila.Desk and per tool (counts from 25.57.0), and the Tiempo
  // ahorrado actions. «Actividad» keeps the card as it was.
  let personUse = null;
  function usosHtml(u, use) {
    const tools = Array.isArray(u?.tools) ? u.tools : [], days = Array.isArray(u?.days) ? u.days : [];
    const sum = k => tools.reduce((s, x) => s + (Number(x[k]) || 0), 0);
    const max = Math.max(1, ...days.map(x => Number(x.uses) || 0));
    const groups = {};
    for (const x of tools) { const g = String(x.tool).split(':')[0]; groups[g] = (groups[g] || 0) + (Number(x.total) || 0); }
    const gMax = Math.max(1, ...Object.values(groups));
    const bar = (n, m) => `<i style="display:inline-block;vertical-align:middle;height:6px;border-radius:3px;background:var(--o);width:${Math.max(4, Math.round(n / m * 120))}px"></i>`;
    const head = !tools.length
      ? `<div class="hint">Todavía no hay clics contados. Se cuentan desde la versión 25.57.0, cuando usa Mila.Desk con la sesión iniciada.</div>`
      : `<div class="stats">${[[sum('today'), 'usos hoy'], [sum('week'), 'en la semana'], [sum('total'), 'en 90 días'], [tools.length, 'partes distintas']].map(([n, t]) => `<div class="stat"><b>${esc(n)}</b><span>${esc(t)}</span></div>`).join('')}</div>
      <h3>Últimos 14 días</h3>
      <div class="od-bars">${days.map(x => `<i class="${Number(x.uses) ? '' : 'zero'}" style="height:${Math.round((Number(x.uses) || 0) / max * 100)}%" title="${esc(x.day)}: ${Number(x.uses) || 0} usos"></i>`).join('')}</div>
      <div class="od-days">${days.map(x => `<span>${esc(String(x.day).slice(8, 10))}</span>`).join('')}</div>
      <h3>Por parte de Mila.Desk</h3>
      <div class="od-info">${Object.entries(groups).sort((a, b) => b[1] - a[1]).map(([g, n]) => `<span>${esc(MilaCore.USE_GROUPS?.[g] || g)}</span><b>${n.toLocaleString('es-DO')} ${bar(n, gMax)}</b>`).join('')}</div>
      <h3>Cada herramienta y botón</h3>
      <div class="tablewrap"><table><thead><tr><th>Qué usó</th><th>Dónde</th><th>Hoy</th><th>Semana</th><th>90 días</th></tr></thead><tbody>${tools.slice(0, 80).map(x => `<tr><td>${esc(MilaCore.useLabel ? MilaCore.useLabel(x.tool) : x.tool)}</td><td class="small">${esc(MilaCore.USE_GROUPS?.[String(x.tool).split(':')[0]] || '')}</td><td>${Number(x.today) || 0}</td><td>${Number(x.week) || 0}</td><td><b>${Number(x.total) || 0}</b></td></tr>`).join('')}</tbody></table></div>
      ${u.since ? `<div class="hint" style="margin-top:6px">Contando desde el ${esc(date(String(u.since) + 'T12:00:00'))}. Se guardan 90 días. Solo cuántas veces, nunca lo que escribe.</div>` : ''}`;
    return head + usageHtml(use);
  }
  async function showUsos(box, id) {
    const pane = box.querySelector('[data-odpane="usos"]');
    if (pane.dataset.loaded) return;
    pane.dataset.loaded = '1';
    try { pane.innerHTML = usosHtml(await rpc('admin_tool_usage', { p_user: id }), personUse); }
    catch (error) { pane.dataset.loaded = ''; pane.innerHTML = `<div class="empty">${esc(error.status === 404 ? 'Falta aplicar en la base de datos la función de usos.' : error.message)}</div>`; }
  }
  let signupView = 'hoy';
  function renderSignups() {
    const hasAccess = r => !!r.plan && (!r.expires_at || Date.parse(r.expires_at) > Date.now());
    const week = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const isToday = r => Date.parse(r.created_at) >= today.getTime();
    // Each number is a button that shows those accounts (owner's request, 2026-11-16).
    const views = {
      hoy: [isToday, 'hoy'],
      semana: [r => Date.parse(r.created_at) > week, 'esta semana'],
      todas: [() => true, 'cuentas en total'],
      // Premium = any access still running (paid, a Paddle trial or a code's free month); when it
      // ends without paying the account falls to Gratis by itself, and paying brings it back (2026-11-24).
      premium: [hasAccess, 'plan premium'],
      sin_acceso: [r => !hasAccess(r), 'plan gratis'],
      sin_confirmar: [r => !r.email_confirmed, 'sin confirmar el correo'],
      pago_fallido: [failedPayment, 'con un pago fallido']
    };
    $('signupStats').innerHTML = Object.entries(views).map(([key, [fn, label]]) =>
      `<button type="button" class="stat${signupView === key ? ' on' : ''}" data-sview="${key}" aria-pressed="${signupView === key}"><b>${signups.filter(fn).length}</b><span>${label}</span></button>`).join('');
    const q = $('signupSearch').value.trim().toLowerCase();
    const onlyFree = $('signupOnlyFree').checked;
    // Without a search, the chosen group (today by default, owner's request 2026-11-15); a search
    // from «hoy» looks at every account.
    const inView = q && signupView === 'hoy' ? () => true : views[signupView][0];
    const list = signups.filter(r => inView(r) && (!q || `${r.username || ''} ${r.email || ''}`.toLowerCase().includes(q)) && (!onlyFree || !hasAccess(r)));
    $('signupRows').innerHTML = list.length ? list.map(r => {
      const self = r.user_id === me;
      const button = self ? '<span class="tag">Tú</span>' : hasAccess(r)
        ? `<button type="button" data-grant-email="${esc(r.email)}" data-grant-name="${esc(r.username || r.email)}">Cambiar fecha</button>`
        : `<button type="button" class="primary" data-grant-email="${esc(r.email)}" data-grant-name="${esc(r.username || r.email)}" data-grant-unconfirmed="${r.email_confirmed ? '' : '1'}">Dar acceso</button>`;
      return `<tr><td><b>${esc(r.username || 'Sin usuario')}</b>${amazonLinkCell(r)}${mentorTag(r.user_id)}</td><td class="small">${esc(r.email)}</td><td class="small">${esc(date(r.created_at))}</td>`
        + `<td>${r.email_confirmed ? '<span class="tag ok">Confirmado</span>' : '<span class="tag warn">Pendiente</span>'}</td>`
        + `<td>${hasAccess(r) ? `<span class="tag ok">${esc(accessText(r))}</span>` : '<span class="tag">Gratis</span>'}${failedTag(r)}${cardWaitTag(r)}</td><td>${button}</td></tr>`;
    }).join('') : `<tr><td colspan="6" class="empty">${q ? 'No hay cuentas que coincidan.' : signupView === 'hoy' ? 'Nadie se ha registrado hoy todavía. Toca otro número o busca arriba para ver cuentas de otros días.' : 'No hay cuentas en este grupo.'}</td></tr>`;
  }
  async function grantFromSignups(button) {
    const email = button.dataset.grantEmail, name = button.dataset.grantName, until = $('signupUntil').value;
    const when = until ? `hasta el ${until.split('-').reverse().join('/')}` : 'sin fecha de fin';
    const warn = button.dataset.grantUnconfirmed ? '\n\nEsta cuenta todavía no confirmó su correo.' : '';
    if (!confirm(`¿Dar acceso Premium a ${name}, ${when}?${warn}`)) return;
    button.disabled = true;
    try {
      const result = await rpc('admin_grant_access', { p_who: email, p_expires_at: endOfDay(until), p_note: null });
      $('signupMsg').textContent = result?.ok ? `Acceso dado a ${name}, ${when}.` : 'No se pudo dar el acceso: no se encontró la cuenta.';
      await Promise.all([loadSignups(), loadAccess()]);
    } catch (error) { $('signupMsg').textContent = error.message; button.disabled = false; }
  }

  // ── Access: gifts, codes and who has access ─────────────────────────────────────
  const daysText = d => Number(d) > 0 ? `${Number(d)} días` : 'sin fecha de fin';
  // Who is using each code, from the access list (entitlements keep the code they were redeemed with).
  let codeUsers = new Map();
  const userLine = g => { const active = !g.expires_at || Date.parse(g.expires_at) > Date.now();
    return `<div class="user ${active ? '' : 'off'}">${icon('user')} ${esc(g.username || 'Usuario sin nombre')} · ${esc(withMentor(MilaCore.describeAccess({ active, plan: g.plan, expires_at: g.expires_at }), g))}`
      + ` <button type="button" class="danger" data-revoke="${esc(g.user_id)}" data-name="${esc(g.username || 'este usuario')}">Quitar acceso</button></div>`; };
  const codeItem = c => `<div class="item"><div class="${c.active ? '' : 'off'}"><b>${esc(c.code)}</b><small>${esc(c.label || 'Sin nombre')} · ${Number(c.uses) || 0} de ${Number(c.max_uses) || 0} usos · ${daysText(c.access_days)}${c.offer === 'mila' ? ` · ${icon('globe')} para redes` : ''}${c.sent_at && !Number(c.uses) ? ` · ${icon('send')} enviado el ${esc(new Date(c.sent_at).toLocaleDateString('es-DO'))}` : ''}${c.redeem_until ? ` · canjear antes del ${esc(new Date(c.redeem_until).toLocaleDateString('es-DO'))}` : ''}${c.active ? '' : ' · desactivado'}</small>${(codeUsers.get(c.code) || []).map(userLine).join('')}${Number(c.uses) && !codeUsers.has(c.code) ? `<small>${esc(usedCodeNote(c.code))}</small>` : ''}</div>`
    + `<div class="actions"><button type="button" data-copy="${esc(c.code)}">Copiar</button><button type="button" data-code="${esc(c.code)}" data-active="${c.active ? '0' : '1'}">${c.active ? 'Desactivar' : 'Activar'}</button>`
    + `${Number(c.uses) ? '' : `<button type="button" class="danger" data-delete="${esc(c.code)}">Eliminar</button>`}</div></div>`;
  async function loadAccess() {
    try {
      const [codes, list] = await Promise.all([rpc('admin_list_beta_codes'), rpc('admin_list_access'), mentors.size ? null : loadMentors()]);
      allCodes = Array.isArray(codes) ? codes : [];
      grants = Array.isArray(list) ? list : [];
      if (billing) renderEarnings(); // the «si todas pagan» box counts the code trials
      codeUsers = new Map();
      for (const g of Array.isArray(grants) ? grants : []) if (g.source === 'codigo_beta' && g.beta_code) codeUsers.set(g.beta_code, [...(codeUsers.get(g.beta_code) || []), g]);
      renderCodeList();
      renderGrants();
    } catch (error) { $('accessMsg').textContent = error.message; }
    await loadMentorPanel();
  }
  // Mentors' codes (and their prize codes) live in Mentoras, not here (owner's request, 2026-11-16).
  function renderCodeList() {
    const mentorKeys = new Set(mentorNames().map(n => n.toLowerCase()));
    const groups = MilaCore.groupBetaCodes(allCodes).filter(g => !mentorKeys.has(g.label.toLowerCase()) && !g.label.startsWith(PRIZE_PREFIX));
    $('codeList').innerHTML = groups.length ? groups.map(g => g.codes.length === 1 ? codeItem(g.codes[0])
      : `<details class="group"><summary>${esc(g.label || 'Sin nombre')}<small>${g.uses} de ${g.max} usados · ${g.codes.length} códigos · ${daysText(g.codes[0].access_days)}</small></summary><div class="list">${g.codes.map(codeItem).join('')}</div></details>`
    ).join('') : `<div class="hint">${allCodes.length ? 'No hay otros códigos: los de cada mentor están en Afiliados.' : 'Todavía no has creado códigos.'}</div>`;
  }
  // «Quién tiene acceso» is folded and searchable by user or email (owner's request, 2026-11-15).
  // Emails come from the sign-up list (up to 500 accounts).
  let grants = [];
  function renderGrants() {
    const q = $('grantSearch').value.trim().toLowerCase();
    const emails = new Map(signups.map(r => [r.user_id, r.email || '']));
    const list = grants.filter(g => !q || `${g.username || ''} ${emails.get(g.user_id) || ''} ${mentors.get(g.user_id) || ''}`.toLowerCase().includes(q));
    $('grantCount').textContent = `${grants.length} ${grants.length === 1 ? 'persona' : 'personas'}`;
    if (q) $('grantFold').open = true;
    $('grantList').innerHTML = list.length ? list.map(g => {
      const active = !g.expires_at || Date.parse(g.expires_at) > Date.now();
      const detail = [withMentor(MilaCore.describeAccess({ active, plan: g.plan, expires_at: g.expires_at }), g), g.source === 'codigo_beta' && g.beta_code ? g.beta_code : g.source === 'admin' ? '' : SOURCE_LABELS[g.source] || '', emails.get(g.user_id), g.note].filter(Boolean).join(' · ');
      return `<div class="item"><div class="${active ? '' : 'off'}"><b>${esc(g.username || 'Usuario sin nombre')}</b>${mentorTag(g.user_id)}<small>${esc(detail)}</small></div>`
        // A gift (not a subscription, which Paddle handles) can change its end date here (owner, 2026-12-05).
        + `<div class="actions">${g.plan === 'regalo' ? `<input type="date" data-gdate value="${esc(g.expires_at ? new Date(g.expires_at).toLocaleDateString('en-CA') : '')}" title="Regalo hasta"><button type="button" data-gchange="${esc(emails.get(g.user_id) || g.username || '')}" data-note="${esc(g.note || '')}" data-name="${esc(g.username || 'este usuario')}">Cambiar fecha</button>` : ''}`
        + `<button type="button" class="danger" data-revoke="${esc(g.user_id)}" data-name="${esc(g.username || 'este usuario')}">Quitar</button></div></div>`;
    }).join('') : `<div class="hint">${q ? 'Nadie coincide con esa búsqueda.' : 'Nadie tiene acceso todavía, aparte de ti.'}</div>`;
  }
  async function grantAccess() {
    const who = $('grantWho').value.trim(), until = $('grantUntil').value, msg = $('accessMsg');
    if (!who) { msg.textContent = 'Escribe el correo o el usuario.'; return; }
    $('grantBtn').disabled = true;
    try {
      const result = await rpc('admin_grant_access', { p_who: who, p_expires_at: endOfDay(until), p_note: null });
      if (result?.ok) {
        msg.textContent = `Acceso dado a ${who}${until ? ` hasta el ${until.split('-').reverse().join('/')}` : ', sin fecha de fin'}.`;
        $('grantWho').value = ''; $('grantUntil').value = '';
        await Promise.all([loadAccess(), loadSignups()]);
      } else msg.textContent = result?.reason === 'ambiguous' ? 'Hay más de una cuenta con ese usuario: usa el correo.' : 'No se encontró ninguna cuenta con ese usuario o correo.';
    } catch (error) { msg.textContent = error.message; }
    finally { $('grantBtn').disabled = false; }
  }
  let batch = null;
  // One code per call, as the database creates them; a failure keeps the ones already made.
  async function makeCodes({ count, label, days, redeemUntil, msg }) {
    const made = [];
    try {
      for (let i = 0; i < count; i++) {
        if (count > 1) msg.textContent = `Creando ${i + 1} de ${count}…`;
        made.push(String(await rpc('admin_create_beta_code', { p_label: label, p_max_uses: 1, p_access_days: days, p_redeem_until: redeemUntil })));
      }
    } catch (error) { msg.textContent = `${error.message}${made.length ? ` Se crearon ${made.length} de ${count}.` : ''}`; }
    return made;
  }
  const countValue = () => Math.max(1, Math.min(MilaCore.CODE_BATCH_LIMIT, Math.floor(Number($('codeCount').value) || 1)));
  const createLabel = () => { const n = countValue(); $('codeCreate').textContent = n === 1 ? '＋ Crear código' : `＋ Crear ${n} códigos`; };
  // One code per person: max_uses is always 1 and the access days start when the person redeems it.
  async function createCode() {
    const count = countValue(), days = Math.max(1, Math.min(730, Math.floor(Number($('codeDays').value) || 30)));
    const label = $('codeLabel').value.trim(), until = $('codeUntil').value, msg = $('accessMsg');
    if (until && endOfDay(until) < new Date().toISOString()) { msg.textContent = 'La fecha para canjear ya pasó.'; return; }
    if (count > 1 && !label) { msg.textContent = 'Ponle un nombre al grupo (por ejemplo, el mentor) para encontrarlo después.'; return; }
    $('codeCreate').disabled = true; $('codeBatch').hidden = true;
    let made = [];
    try { made = await makeCodes({ count, label, days, redeemUntil: endOfDay(until), msg }); }
    finally { $('codeCreate').disabled = false; }
    if (!made.length) return;
    const untilText = until ? until.split('-').reverse().join('/') : '';
    if (count === 1) {
      let copied = false;
      try { await navigator.clipboard.writeText(made[0]); copied = true; } catch {}
      msg.textContent = `Código creado: ${made[0]}${copied ? ' (copiado)' : ''}. Da ${days} días desde que se canjea.`;
    } else {
      batch = { codes: made, label, days, until: untilText };
      $('codeBatchTitle').textContent = `${made.length} códigos · ${label} · ${days} días${untilText ? ` · canjear antes del ${untilText}` : ''}`;
      $('codeBatchList').value = made.join('\n');
      $('codeBatch').hidden = false;
      if (made.length === count) msg.textContent = `Listo: ${made.length} códigos creados. Cópialos, descarga la lista o genera un PDF.`;
    }
    $('codeLabel').value = ''; $('codeUntil').value = ''; $('codeCount').value = 1; createLabel();
    await loadAccess();
  }
  function downloadCsv() {
    if (!batch) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff' + MilaCore.codeBatchCsv(batch.codes, batch)], { type: 'text/csv;charset=utf-8' }));
    a.download = `codigos-${(batch.label || 'mila').replace(/[^\w-]+/g, '-').slice(0, 40)}.csv`;
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  // A printable page; the browser's print dialog saves it as PDF.
  // list: { codes, label, days, until, used? } (used: codes already redeemed, crossed out).
  function printPdf(list) {
    if (!list) return;
    const used = new Set(list.used || []);
    const w = window.open('', '_blank');
    if (!w) { $('accessMsg').textContent = 'El navegador bloqueó la ventana. Permite ventanas emergentes para esta página.'; return; }
    w.document.write(`<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Códigos Mila.Desk · ${esc(list.label)}</title><style>
      body{font:13px/1.45 -apple-system,Helvetica,Arial,sans-serif;color:#111;margin:32px}h1{font-size:20px;margin:0 0 4px}h1 span{color:#ff5800}
      .info{color:#444;margin-bottom:14px}.how{border:1px solid #ddd;border-radius:8px;padding:10px 14px;margin-bottom:16px}.how ol{margin:6px 0 0;padding-left:18px}
      ol.codes{columns:3;column-gap:28px;padding-left:28px;font:13px/2 ui-monospace,Menlo,monospace}@media print{body{margin:14mm}}</style></head><body>
      <h1>Mila<span>.Desk</span> · Códigos de acceso</h1>
      <div class="info"><b>${esc(list.label)}</b> · ${list.days} días de acceso desde que se canjea${list.until ? ` · canjear antes del ${esc(list.until)}` : ''} · ${list.codes.length} códigos${used.size ? ` · ${used.size} ya usados (tachados)` : ''}</div>
      <div class="how"><b>Cómo usar tu código</b> (cada código es para una sola persona):<ol><li>Instala Mila.Desk desde la Chrome Web Store y crea tu cuenta.</li><li>Abre Mila.Desk → Configuración → Tu acceso.</li><li>Escribe tu código y pulsa ACTIVAR. Tus ${list.days} días empiezan en ese momento.</li></ol></div>
      <ol class="codes">${list.codes.map(c => used.has(c) ? `<li><s style="color:#999">${esc(c)}</s></li>` : `<li>${esc(c)}</li>`).join('')}</ol></body></html>`);
    w.document.close(); w.focus(); setTimeout(() => w.print(), 300);
  }
  async function accessClick(event) {
    const b = event.target.closest('button'); if (!b) return;
    const msg = b.closest('section')?.querySelector(':scope > .msg') || $('accessMsg');
    try {
      if (b.dataset.copy) { await navigator.clipboard.writeText(b.dataset.copy); msg.textContent = `Copiado: ${b.dataset.copy}`; }
      else if (b.dataset.delete) {
        if (!confirm(`¿Eliminar el código ${b.dataset.delete}? No se puede deshacer.`)) return;
        const result = await rpc('admin_delete_beta_code', { p_code: b.dataset.delete });
        msg.textContent = result?.ok ? `Código eliminado: ${b.dataset.delete}.` : 'Ese código ya se usó: solo se puede desactivar.';
        await loadAccess();
      }
      else if (b.dataset.code) { await rpc('admin_set_beta_code_active', { p_code: b.dataset.code, p_active: b.dataset.active === '1' }); await loadAccess(); }
      else if (b.dataset.gchange !== undefined) {
        if (!b.dataset.gchange) { msg.textContent = 'No encontré su correo ni su usuario: cámbiala desde Registros.'; return; }
        const until = b.closest('.actions')?.querySelector('[data-gdate]')?.value || '';
        const r = await rpc('admin_grant_access', { p_who: b.dataset.gchange, p_expires_at: endOfDay(until), p_note: b.dataset.note || null });
        if (!r?.ok) { msg.textContent = r?.reason === 'ambiguous' ? 'Hay más de una cuenta con ese usuario: cámbiala desde Registros con el correo.' : 'No se encontró la cuenta.'; return; }
        msg.textContent = `Regalo de ${b.dataset.name}${until ? ` hasta el ${until.split('-').reverse().join('/')}` : ' sin fecha de fin'}.`;
        await Promise.all([loadAccess(), loadSignups()]);
      }
      else if (b.dataset.revoke) {
        if (!confirm(`¿Quitar el acceso a ${b.dataset.name}?`)) return;
        await rpc('admin_revoke_access', { p_user_id: b.dataset.revoke });
        msg.textContent = `Acceso quitado a ${b.dataset.name}.`;
        await Promise.all([loadAccess(), loadSignups()]);
      }
    } catch (error) { msg.textContent = error.message; }
  }

  // ── Mentors (owner's request, 2026-11-15) ───────────────────────────────────────
  // One card per mentor (a code group with 2+ codes, or one saved in «mentors»): her
  // codes, her students by state, the alliance dates and reminders, and «add codes» with
  // the same name, days and deadline as the list she already has.
  let allCodes = [], mentorRows = [], mentorStudents = [], mentorPayments = [], mentorPayouts = [];
  const STATE_LABELS = { pagando: 'Pagando', pago_fallido: 'Pago fallido', gratis: 'Gratis (mes o prueba)', sin_pagar: 'Terminó el mes sin pagar', sin_tarjeta: 'Falta la tarjeta', cancelo: 'Canceló', otro_acceso: 'Regalo tuyo' };
  const STATE_TAGS = { pagando: 'ok', pago_fallido: 'warn', gratis: '', sin_pagar: 'warn', sin_tarjeta: '', cancelo: 'warn', otro_acceso: '' };
  // One row per person (someone who redeemed two codes counted once), with every code they used.
  function uniqueStudents(rows) {
    const byUser = new Map();
    for (const r of rows.slice().sort((a, b) => Date.parse(a.redeemed_at) - Date.parse(b.redeemed_at))) {
      const prev = byUser.get(r.user_id);
      if (prev) prev.codes.push(r.code); else byUser.set(r.user_id, { ...r, codes: [r.code] });
    }
    return [...byUser.values()].sort((a, b) => Date.parse(b.redeemed_at) - Date.parse(a.redeemed_at));
  }
  // Why a used code shows nobody on it: who redeemed it and what that person has now.
  function usedCodeNote(code) {
    const r = mentorStudents.find(s => s.code === code);
    if (!r) return 'Ya se usó; esa persona ahora tiene otro tipo de acceso (por ejemplo, una suscripción).';
    const all = mentorStudents.filter(s => s.user_id === r.user_id);
    const who = r.username || r.email || 'una cuenta sin nombre';
    if (all.length > 1) return `Lo canjeó ${who}, que después canjeó también ${all.filter(s => s.code !== code).map(s => s.code).join(', ')}: un solo acceso, el del último código.`;
    const st = MilaCore.mentorStudentState(r);
    return `Lo canjeó ${who}. Ahora: ${st === 'otro_acceso' ? 'tiene un regalo que le diste tú' : STATE_LABELS[st].toLowerCase()}.`;
  }
  const mentorFilter = new Map();
  // The 3-month raffle code of the proposal: one use, 90 days, 60 days to redeem; kept in
  // its own group «Premio · <mentor>» so it never counts as her student nor gets the discount.
  const PRIZE_PREFIX = 'Premio · '; // old prize codes stay out of the lists; prizes now go by the «Dar premio de 1 mes» button
  let currentMentor = ''; // the mentor open inside this same page ('' = the list)
  let checkoutCodes = []; // mentors' codes typed at Paddle checkout (admin_list_checkout_codes)
  let partnerPremium = {}; // name → {rule, min, paying, has_access, pays} (admin_partner_premium_list)
  // Code typed at checkout (owner's decision, 2026-11-21): the discount itself is made in
  // Paddle; here it is tied to the mentor so whoever pays with it becomes her student.
  function checkoutHtml(name) {
    const mine = checkoutCodes.filter(c => c.mentor === name);
    return `<h3>Código para el pago</h3>
      ${mine.length ? `<div class="list">${mine.map(c => `<div class="item"><div><b>${esc(c.code)}</b><small>Descuento de Paddle ${esc(c.discount_id)} · ${Number(c.students) || 0} alumnos ligados por este código</small></div>
        <div class="actions"><button type="button" data-mcheckoutoff="${esc(c.discount_id)}">Quitar</button></div></div>`).join('')}</div>` : ''}
      <div class="row" style="margin-top:8px"><input data-mccode placeholder="Código (ej. ${esc(name.split(' ')[0].toUpperCase().replace(/[^A-Z0-9]/g, ''))}30)" style="width:170px"><input data-mcdsc placeholder="ID del descuento en Paddle (dsc_…)" style="flex:1;min-width:200px"><button type="button" class="primary" data-mcheckout="${esc(name)}">Ligar</button></div>
      <div class="hint">El código y el descuento se crean en Paddle (mismo nombre). Quien lo escribe al pagar queda como alumno de ${esc(name)} y cuenta para su comisión; si ya era alumno de otro mentor, se queda con el primero. En la extensión este código no se puede canjear.</div>`;
  }
  async function loadMentorPanel() {
    try {
      const [list, students, payments, payouts] = await Promise.all([rpc('admin_list_mentors'), rpc('admin_mentor_students'),
        rpc('admin_mentor_payments'), rpc('admin_list_mentor_payouts')]);
      mentorRows = Array.isArray(list) ? list : [];
      mentorStudents = Array.isArray(students) ? students : [];
      mentorPayments = Array.isArray(payments) ? payments : [];
      mentorPayouts = Array.isArray(payouts) ? payouts : [];
      try { const rows = await rpc('admin_list_checkout_codes'); checkoutCodes = Array.isArray(rows) ? rows : []; } catch { checkoutCodes = []; }
      try { partnerPremium = (await rpc('admin_partner_premium_list')) || {}; } catch { partnerPremium = {}; }
      await loadMentorAccounts();
      renderMentors();
      renderCodeList(); // a mentor saved only in «mentors» leaves the list too
      renderEarnings(); // commissions come from here
    } catch (error) {
      $('mentorList').innerHTML = `<div class="empty">${esc(error.status === 404 ? 'Falta aplicar en la base de datos las funciones de mentores.' : error.message)}</div>`;
    }
  }
  // Each mentor's own Mila.Desk account, linked by the admin (owner's request, 2026-11-16).
  async function loadMentorAccounts() {
    try { const rows = await rpc('admin_mentor_accounts'); mentorAccounts = Array.isArray(rows) ? rows : []; }
    catch { mentorAccounts = []; }
    if (signups.length) renderSignups();
    if (grants.length) renderGrants();
    renderOnline();
  }
  const mentorAccount = name => mentorAccounts.find(a => a.name.toLowerCase() === name.toLowerCase()) || null;
  // Influencer gets a phone and a type tag next to the name (owner's request, 2026-11-23).
  const partnerBadge = kind => kind === 'mila' ? { icon: icon('gift'), tag: ' <span class="tag">Administración · Mila.Desk</span>' } : kind === 'influencer' ? { icon: icon('smartphone'), tag: ' <span class="tag">Influencer</span>' } : { icon: icon('graduation-cap'), tag: ' <span class="tag">Mentor</span>' };

  const mentorTag = userId => { const a = mentorAccounts.find(x => x.user_id === userId); return a ? ` <span class="tag ok">${icon('graduation-cap')} Mentor ${esc(a.name)}</span>` : ''; };
  const LINK_ERRORS = { not_found: 'No hay ninguna cuenta con ese correo o usuario.', ambiguous: 'Ese dato coincide con más de una cuenta: usa el correo.', no_name: 'Falta el nombre del mentor.' };
  // 🤝 Her own Premium (owner, 2026-12-05): «No paga», «Paga» or «Gratis desde N alumnos pagando».
  function premiumHtml(name) {
    const p = partnerPremium[name];
    if (!p || !mentorAccount(name)) return '';
    const rule = p.rule || 'gratis', min = Number(p.min) || 20, paying = Number(p.paying) || 0;
    const btn = (r, label) => `<button type="button" class="${rule === r ? 'primary' : ''}" data-ppremium="${esc(r)}" data-pname="${esc(name)}" aria-pressed="${rule === r}">${label}</button>`;
    const now = rule === 'gratis' ? (p.pays ? 'Está marcada como gratis, pero tiene su propia suscripción.' : 'Tiene Premium gratis por ser socia.')
      : rule === 'paga' ? (p.pays ? 'Tiene su propia suscripción y la paga. Si está en prueba, se le cobra al terminar.' : 'Le toca pagar su suscripción: todavía no la ha puesto.')
      : paying >= min ? `Tiene ${paying} alumnos pagando: su Premium es gratis.` : `Tiene ${paying} de ${min} alumnos pagando: todavía no tiene Premium gratis.`;
    return `<h3>Su Premium</h3>
      <div class="row">${btn('gratis', 'No paga Premium')}${btn('paga', 'Paga Premium')}${btn('desde', `Gratis desde ${min} alumnos pagando`)}<label class="hint">Cuántos <input type="number" data-ppmin min="1" max="500" value="${min}" style="width:64px"></label></div>
      <div class="hint">${esc(now)}${p.pays && rule !== 'paga' && (rule === 'gratis' || paying >= min) ? ' Ojo: tiene su propia suscripción en Paddle; si va a pagar, pulsa «Paga Premium» (su suscripción sigue igual); si es gratis, cancélala o ponle el descuento para no cobrarle.' : ''} Para cambiar el número, escríbelo en «Cuántos» y pulsa «Gratis desde…». Se revisa al cambiarlo y cada día. Lo ve en su panel.</div>`;
  }
  function accountHtml(name) {
    const a = mentorAccount(name);
    if (!a) return `<h3>Su cuenta de Mila.Desk</h3>
      <div class="row"><input data-mwho placeholder="Correo o usuario de su cuenta" style="flex:1;min-width:200px"><button type="button" class="primary" data-mlink="${esc(name)}">Vincular</button></div>
      <div class="hint">Así ves y cambias su acceso desde aquí, y su cuenta sale marcada como mentor.</div>`;
    const active = !!a.plan && (!a.expires_at || Date.parse(a.expires_at) > Date.now());
    const m = mentorRows.find(x => x.name.toLowerCase() === name.toLowerCase());
    const yearEnd = (m?.kind || 'mentora') === 'mentora' && (partnerPremium[name]?.rule || 'gratis') === 'gratis' ? MilaCore.mentorFreeYearEnd(m?.started_at) : null;
    return `<h3>Su cuenta de Mila.Desk</h3>${yearEnd ? `<div class="hint">Su año de Premium gratis por la alianza va hasta el ${esc(yearEnd.split('-').reverse().join('/'))}.${active && !a.expires_at ? ' Ahora tiene Premium sin fecha de fin: si quieres ajustarlo, usa «Cambiar fecha».' : ''}</div>` : ''}
      <div class="item"><div><b>${icon('user')} ${esc(a.username || 'Sin usuario')}</b><small>${esc(a.email || '')} · ${esc(active ? MilaCore.describeAccess({ active, plan: a.plan, expires_at: a.expires_at }) : 'Sin acceso')}</small></div>
        <div class="actions"><button type="button" data-munlink="${esc(name)}">Desvincular</button></div></div>
      <div class="row" style="margin-top:8px"><label class="hint">Premium hasta <input type="date" data-muntil value="${esc(yearEnd || '')}"></label><button type="button" class="primary" data-mgrant="${esc(name)}">${active ? 'Cambiar fecha' : 'Dar Premium'}</button>
        ${active ? `<button type="button" class="danger" data-mrevoke="${esc(name)}">Quitar acceso</button>` : ''}<span class="hint">Sin fecha = sin fecha de fin.</span></div>`;
  }
  function mentorNames() {
    const names = new Map();
    for (const g of MilaCore.groupBetaCodes(allCodes)) if (g.label && g.codes.length > 1 && !g.label.startsWith(PRIZE_PREFIX)) names.set(g.label.toLowerCase(), g.label);
    for (const m of mentorRows) names.set(m.name.toLowerCase(), m.name);
    // «Regalo de Mila.Desk» (the owner's own codes) always first.
    const mila = n => mentorRows.find(m => m.name.toLowerCase() === n.toLowerCase())?.kind === 'mila' ? 0 : 1;
    return [...names.values()].sort((a, b) => mila(a) - mila(b) || a.localeCompare(b, 'es'));
  }
  // The alliance starts on the first paid charge of one of her students (owner, 2026-11-24).
  const firstPaidOf = key => MilaCore.firstPaidCharge(mentorPayments.filter(p => String(p.mentor || '').toLowerCase() === key));
  function renderMentors() {
    const names = mentorNames();
    const newForm = `<div class="item"><div style="flex:1"><b>＋ Nuevo mentor</b><div class="row" style="margin-top:6px"><input data-newname placeholder="Nombre (así se llamará su lista)" maxlength="80" style="flex:1;min-width:160px"><input data-mwho placeholder="Correo o usuario de su cuenta" style="flex:1;min-width:200px"><button type="button" class="primary" data-mnew>Crear</button></div><small>Después le agregas los códigos desde su ficha. Empieza con las comisiones en pausa; se activan ahí mismo.</small></div></div>`;
    if (!names.length) { $('mentorList').innerHTML = newForm + '<div class="hint">Todavía no hay mentores.</div>'; return; }
    const now = Date.now();
    if (currentMentor && !names.some(n => n.toLowerCase() === currentMentor.toLowerCase())) currentMentor = '';
    if (!currentMentor) {
      $('mentorList').innerHTML = newForm + names.map(name => {
        const key = name.toLowerCase();
        const sum = MilaCore.mentorSummary({ codes: allCodes.filter(c => String(c.label || '').trim().toLowerCase() === key),
          students: uniqueStudents(mentorStudents.filter(s => String(s.mentor || '').toLowerCase() === key && !selfAffiliate(s.user_id, s.mentor))), mentor: mentorRows.find(m => m.name.toLowerCase() === key) || null, now, kind: mentorRows.find(m => m.name.toLowerCase() === key)?.kind, firstPaidAt: firstPaidOf(key) });
        const warn = sum.alerts.filter(a => a.kind === 'warn').length;
        const acc = mentorAccount(name), badge = partnerBadge(mentorRows.find(m => m.name.toLowerCase() === key)?.kind);
        return `<div class="item"><div><b>${badge.icon} ${esc(name)}</b>${badge.tag}<small>${mentorRows.find(m => m.name.toLowerCase() === key)?.kind === 'mila' ? 'Códigos que da Mila.Desk directamente · ' : acc ? `${icon('user')} ${esc(acc.username || acc.email || '')} · ` : `${icon('user')} sin cuenta vinculada · `}${sum.count.pagando} pagando · ${sum.count.gratis} en periodo gratis · ${sum.used} de ${sum.codes} códigos usados${mentorRows.find(m => m.name.toLowerCase() === key)?.commission_from === null ? ' · comisiones en pausa' : ''}${warn ? ` · ${icon('triangle-alert')} ${warn} ${warn === 1 ? 'aviso' : 'avisos'}` : ''}</small></div>`
          + `<div class="actions"><button type="button" class="primary" data-mopen="${esc(name)}">Abrir ${icon('arrow-right')}</button></div></div>`;
      }).join('');
      return;
    }
    $('mentorList').innerHTML = names.filter(n => n.toLowerCase() === currentMentor.toLowerCase()).map(name => {
      const key = name.toLowerCase();
      const codes = allCodes.filter(c => String(c.label || '').trim().toLowerCase() === key), socialCodes = new Set(codes.filter(c => c.offer === 'mila').map(c => c.code));
      const students = uniqueStudents(mentorStudents.filter(s => String(s.mentor || '').toLowerCase() === key && !selfAffiliate(s.user_id, s.mentor)));
      const mentor = mentorRows.find(m => m.name.toLowerCase() === key) || null;
      const sum = MilaCore.mentorSummary({ codes, students, mentor, now, kind: mentor?.kind, firstPaidAt: firstPaidOf(key), freeYear: (partnerPremium[mentor?.name]?.rule || 'gratis') === 'gratis' });
      const filter = mentorFilter.get(key) || '';
      const shown = students.filter(s => !filter || MilaCore.mentorStudentState(s, now) === filter);
      const last = codes.slice().sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))[0] || {};
      const chip = (state, n) => `<button type="button" class="${filter === state ? 'primary' : ''}" data-mfilter="${esc(state)}" data-mentor="${esc(name)}">${esc(state ? STATE_LABELS[state] : 'Todos')} · ${n}</button>`;
      const detail = s => {
        const st = MilaCore.mentorStudentState(s, now);
        if (st === 'gratis' && s.sub_status === 'on_trial') return s.sub_access_until ? `prueba con tarjeta hasta el ${new Date(s.sub_access_until).toLocaleDateString('es-DO')}` : 'prueba con tarjeta'; // 7, 10, 14 or 15 days by offer (14, 20 or 30 before December 2026)
        if (st === 'gratis') return s.plan_expires_at ? `hasta el ${new Date(s.plan_expires_at).toLocaleDateString('es-DO')}` : '';
        if (st === 'pagando') return s.sub_since ? `desde el ${new Date(s.sub_since).toLocaleDateString('es-DO')}` : '';
        if (st === 'pago_fallido') return 'Paddle no pudo cobrar y lo sigue intentando; si cobra, pasa a Pagando sola';
        if (st === 'cancelo') return s.sub_access_until ? `acceso hasta el ${new Date(s.sub_access_until).toLocaleDateString('es-DO')}` : '';
        if (st === 'otro_acceso') return s.plan_expires_at ? `hasta el ${new Date(s.plan_expires_at).toLocaleDateString('es-DO')}` : 'sin fecha de fin; no cuenta como alumno';
        return s.plan_expires_at ? `el mes terminó el ${new Date(s.plan_expires_at).toLocaleDateString('es-DO')}` : '';
      };
      return `<div class="mentor" data-mentor-card="${esc(name)}"><div class="row" style="align-items:center"><button type="button" data-mback>${icon('arrow-left')} Volver a afiliados</button><h3 style="margin:0;font-size:18px;text-transform:none;letter-spacing:0;color:var(--w)">${partnerBadge(mentor?.kind).icon} ${esc(name)}${partnerBadge(mentor?.kind).tag}${mentor?.active === false ? ' <span class="tag warn">terminada</span>' : ''}</h3>${mentor?.kind === 'mila' ? '' : `<button type="button" class="primary" data-mview="${esc(mentor?.name || name)}" style="margin-left:auto">${icon('eye')} Ver su panel como lo ve</button>`}</div>
        <details style="margin:6px 0"><summary class="hint" style="cursor:pointer">${icon('pencil')} Editar nombre</summary><div class="row" style="margin-top:6px"><input data-mrename value="${esc(name)}" maxlength="80" style="flex:1;min-width:200px"><button type="button" class="primary" data-mrenamesave="${esc(name)}">Guardar nombre</button></div><div class="hint">Cambia el nombre en su ficha, sus códigos y sus pagos. Sus alumnos y comisiones no cambian.</div></details>
        ${sum.alerts.map(a => `<div class="alert ${esc(a.kind)}">${esc(a.text)}</div>`).join('')}
        <div class="stats">${[[sum.count.pagando, 'pagando'], ...(sum.count.pago_fallido ? [[sum.count.pago_fallido, 'con pago fallido']] : []), [sum.count.gratis, 'en periodo gratis'], [sum.count.sin_pagar, 'terminaron sin pagar'], [sum.count.sin_tarjeta, 'falta la tarjeta'], [sum.count.cancelo, 'cancelaron'], [sum.free, 'códigos libres']].map(([n, t]) => `<div class="stat"><b>${n}</b><span>${t}</span></div>`).join('')}</div>
        <div class="grid2">
          <div>
            <h3>Alianza</h3>
            <div class="row"><label class="hint" title="Desde aquí cuenta su año de Premium gratis. Los meses de la alianza cuentan desde la primera suscripción pagada.">Entró el <input type="date" data-mstart value="${esc(mentor?.started_at || '')}"></label>
              <label class="hint">Tipo <select data-mkind>${[['mentora', 'Mentor'], ['influencer', 'Influencer'], ['mila', 'Administración (Mila.Desk)']].map(([v, t]) => `<option value="${v}"${(mentor?.kind || 'mentora') === v ? ' selected' : ''}>${t}</option>`).join('')}</select></label>
              <label class="hint"><input type="checkbox" data-mactive ${mentor?.active === false ? '' : 'checked'}> Vigente</label>
              ${sum.endsAt ? `<span class="hint">Termina el ${esc(new Date(sum.endsAt).toLocaleDateString('es-DO'))}</span>` : ''}</div>
            <textarea data-mnotes rows="2" maxlength="2000" placeholder="Notas privadas (contacto, acuerdos…)" style="width:100%;margin-top:8px">${esc(mentor?.notes || '')}</textarea>
            <div class="row" style="margin-top:6px"><button type="button" class="primary" data-msave="${esc(name)}">Guardar</button></div>
          </div>
          <div>
            <h3>Agregar códigos</h3>
            <div class="row"><label class="hint">Cantidad <input type="number" data-mcount min="1" max="300" value="10" style="width:76px"></label><label class="hint">Días gratis <input type="number" data-mdays min="1" max="3650" value="${mentor?.kind === 'influencer' ? 10 : mentor?.kind === 'mila' ? 15 : 14}" style="width:76px"></label>${mentor?.kind === 'mentora' || !mentor?.kind ? '<label class="hint" title="Para gente de sus redes, fuera de su curso: 10 días gratis con tarjeta, el primer mes 17 USD y después 20. Cuentan igual para sus alumnos y comisiones."><input type="checkbox" data-msocial> Para redes</label>' : ''}<button type="button" class="primary" data-madd="${esc(name)}">＋ Agregar a la lista</button></div>
            <div class="hint">Se guardan en su lista «${esc(name)}» (el nombre no va dentro del código)${last.redeem_until && Date.parse(last.redeem_until) > Date.now() ? `, canjear antes del ${esc(new Date(last.redeem_until).toLocaleDateString('es-DO'))}` : ''}. Quien canjea tiene esos días gratis; después le sale ${mentor?.kind === 'mila' ? 'el precio de regalo (15 USD el primer mes, luego 20; el anual, 30 USD menos el primer año)' : mentor?.kind === 'influencer' ? 'el precio de influencer (17 USD el primer mes, luego 20)' : 'el precio de mentoría (15 USD el primer mes, luego 20); con «Para redes», 10 días gratis y el primer mes 17 USD, luego 20'}.</div>
            <textarea data-mmade rows="4" readonly hidden style="width:100%;margin-top:8px"></textarea>
          </div>
        </div>
        ${mentor?.kind === 'mila' ? '' : accountHtml(name) + premiumHtml(name)}
        ${checkoutHtml(name)}
        ${mentor?.kind === 'mila' ? '' : commissionHtml(name)}
        <h3>Alumnos</h3>
        <div class="row">${chip('', students.length)}${['pagando', 'pago_fallido', 'gratis', 'sin_tarjeta', 'sin_pagar', 'cancelo', 'otro_acceso'].filter(st => !['otro_acceso', 'sin_tarjeta', 'pago_fallido'].includes(st) || sum.count[st]).map(st => chip(st, sum.count[st])).join('')}</div>
        <div class="tablewrap"><table><thead><tr><th>Usuario</th><th>Correo</th><th title="El globo marca los códigos para redes">Código</th><th>Canjeó</th><th>Estado</th></tr></thead><tbody>${shown.length ? shown.map(s => {
          const st = MilaCore.mentorStudentState(s, now);
          const prize = st === 'pagando' && mentor?.kind !== 'mila' ? ` <button type="button" class="small" data-sprize="${esc(s.user_id)}" data-who="${esc(s.username || s.email || '')}">${icon('gift')} Dar premio de 1 mes</button>` : '';
          return `<tr><td><b>${esc(s.username || 'Sin usuario')}</b></td><td class="small">${esc(s.email || '')}</td><td class="small">${s.codes.map(c => esc(c) + (socialCodes.has(c) ? ' ' + icon('globe') : '')).join(', ')}</td><td class="small">${esc(date(s.redeemed_at))}</td><td><span class="tag ${STATE_TAGS[st]}">${esc(STATE_LABELS[st])}</span> <span class="small">${esc(detail(s))}</span>${prize}</td></tr>`;
        }).join('') : '<tr><td colspan="5" class="empty">Nadie en este grupo.</td></tr>'}</tbody></table></div>
        ${(() => { // «Para redes» codes get their own list and PDF (owner, 2026-11-24)
          const social = codes.filter(c => c.offer === 'mila'), course = codes.filter(c => c.offer !== 'mila');
          const free = list => list.filter(c => c.active && Number(c.uses) < Number(c.max_uses || 1)).length;
          const block = (list, offer, title) => `${title ? `<h3 style="margin-top:14px">${title}</h3>` : ''}<div class="row" style="margin-top:10px"><button type="button" data-mpdf="${esc(name)}" data-moffer="${offer}">${icon('file-text')} PDF ${offer === 'redes' ? 'de los códigos para redes' : social.length ? 'de los códigos del curso' : 'con todos sus códigos'}</button><span class="hint">Siempre al día: incluye los que agregues. Los ya usados salen tachados.</span></div>
            <details class="group" style="margin-top:8px"><summary>${offer === 'redes' ? 'Códigos para redes' : social.length ? 'Códigos del curso' : 'Sus códigos'}<small>${list.length} en total · ${free(list)} libres</small></summary><div class="list">${list.map(codeItem).join('')}</div></details>`;
          return social.length ? block(course, 'curso', `${icon('graduation-cap')} Códigos para su curso`) + block(social, 'redes', icon('globe') + ' Códigos para redes (10 días, primer mes 17 USD)')
            : block(course, 'curso', '');
        })()}
      </div>`;
    }).join('');
  }
  const usd = c => `${(Number(c || 0) / 100).toLocaleString('es-DO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD`;
  // 💰 Ganancias (owner, 2026-11-24): its own screen, opened from the button at the top right.
  // A period, a month of the chart or an origin can be picked; everything below follows it.
  let billing = null, earningsPeriod = 'month', earningsSource = null;
  // 💳 Próximos cobros (owner, 2026-12-05): read live from Paddle (admin-upcoming) the first time the tab opens.
  let earningsTab = 'mov', upcoming;
  async function loadUpcoming() {
    upcoming = 'loading'; renderEarnings();
    try {
      const c = await connection();
      const response = await fetch(`${c.url}/functions/v1/admin-upcoming`, { method: 'POST', headers: { apikey: c.key, Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' }, body: '{}' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(response.status === 404 ? 'Falta subir a Supabase la función de próximos cobros (admin-upcoming).' : data.error || `No se pudieron leer los próximos cobros (${response.status}).`);
      upcoming = data;
    } catch (error) { upcoming = { error: error.message }; }
    renderEarnings();
  }
  async function loadEarnings() {
    try {
      billing = await rpc('admin_billing_overview');
      renderEarnings();
    } catch (error) { $('earnings').innerHTML = `<div class="empty">${esc(error.status === 404 ? 'Falta aplicar en la base de datos la función de ganancias.' : error.message)}</div>`; }
  }
  // One section at a time, chosen in the menu on the left (owner's request 2026-11-29); Ganancias first.
  const SECTIONS = ['ganancias', 'enlinea', 'registros', 'accesos', 'mentoras', 'muestras', 'kits', 'preguntas', 'correos', 'avisos', 'errores', 'sugerencias'];
  let currentSection = '';
  function showSection(id) {
    if (!SECTIONS.includes(id)) id = 'ganancias';
    if (currentMentor && id !== 'mentoras') showMentor('');
    currentSection = id;
    for (const s of SECTIONS) $(s).classList.toggle('on', s === id);
    document.querySelectorAll('#sectionsNav [data-sec]').forEach(a => { if (a.dataset.sec === id) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
    document.querySelector('main').classList.toggle('wide', id === 'ganancias');
    if (location.hash !== '#' + id) history.replaceState(null, '', '#' + id);
    if (id === 'ganancias') renderEarnings();
    window.scrollTo({ top: 0 });
  }
  // [from, to) in UTC months, as 'YYYY-MM' (null = open).
  function earningsRange(period) {
    const d = new Date(), y = d.getUTCFullYear(), m = d.getUTCMonth();
    const key = (yy, mm) => new Date(Date.UTC(yy, mm, 1)).toISOString().slice(0, 7);
    if (period === 'month') return [key(y, m), null];
    if (period === 'last') return [key(y, m - 1), key(y, m)];
    if (period === '3m') return [key(y, m - 2), null];
    if (period === 'year') return [key(y, 0), null];
    if (/^m:\d{4}-\d{2}$/.test(period)) { const [yy, mm] = period.slice(2).split('-').map(Number); return [period.slice(2), key(yy, mm)]; }
    return [null, null];
  }
  const inRange = (month, [from, to]) => (!from || month >= from) && (!to || month < to);
  // 💳 Only people with a card count, at what Paddle will really charge them (owner, 2026-12-06); a yearly
  // plan counts a twelfth. Canceled, paused and failed payments don't count. null while Paddle is asked.
  function realMonthly() {
    if (upcoming === undefined) { loadUpcoming(); return null; }
    if (!upcoming || upcoming === 'loading' || upcoming.error) return null;
    const month = r => Math.round((Number(r.amount_cents) || 0) / (/year/i.test(r.interval) ? 12 : 1));
    const live = (upcoming.rows || []).filter(r => r.next_at && !r.cancel_at && !r.pause_at && r.status !== 'paused');
    const pay = live.filter(r => r.status === 'active'), tri = live.filter(r => r.status === 'trialing');
    return { fixed: pay.reduce((a, r) => a + month(r), 0), payers: pay.length, trial: tri.reduce((a, r) => a + month(r), 0), trials: tri.length };
  }
  // What reaches her of each dollar charged, from her past charges (after tax and Paddle's fee).
  const keepShare = () => {
    const c = (billing.payments || []).filter(p => p.kind === 'charge' && ['completed', 'paid'].includes(p.status) && Number(p.total_cents) > 0);
    const total = c.reduce((a, p) => a + Number(p.total_cents), 0);
    return total ? c.reduce((a, p) => a + Number(p.net_cents || 0), 0) / total : null;
  };
  const keepText = cents => { const k = keepShare(); return k == null ? '' : ` · te llega ≈ ${usd(Math.round(cents * k))}`; };
  // 🎯 How many card trials ended up paying (owner, 2026-12-06): admin_trial_conversion, asked once.
  let conversion;
  async function loadConversion() { conversion = 'loading'; try { conversion = await rpc('admin_trial_conversion'); } catch { conversion = null; } renderEarnings(); }
  function renderEarnings() {
    if (!billing || currentSection !== 'ganancias') return;
    if (conversion === undefined) loadConversion();
    const real = realMonthly();
    const range = earningsRange(earningsPeriod);
    const sameSource = s => earningsSource === null || (earningsSource === '' ? !mentorRows.some(m => m.name.toLowerCase() === String(s || '').toLowerCase()) : String(s || '').toLowerCase() === earningsSource.toLowerCase());
    const all = billing.payments || [];
    const inPeriod = all.filter(p => inRange(String(p.occurred_at || '').slice(0, 7), range));
    const shown = inPeriod.filter(p => sameSource(p.source));
    // Commissions of the charges in the period (they count in the month of the charge); what is owed is always today's.
    const commissions = { earnedCents: 0, paidCents: 0, owedCents: 0 }, waiting = [];
    for (const m of mentorRows) {
      if (m.kind === 'mila' || (earningsSource !== null && m.name.toLowerCase() !== String(earningsSource).toLowerCase())) continue;
      const key = m.name.toLowerCase(), payouts = mentorPayouts.filter(p => String(p.mentor || '').toLowerCase() === key);
      const c = MilaCore.mentorCommissions({ payments: mentorPayments.filter(p => String(p.mentor || '').toLowerCase() === key), payouts, now: Date.now(), kind: m.kind, from: m.commission_from });
      commissions.earnedCents += c.months.filter(x => inRange(x.month, range)).reduce((a, x) => a + x.commissionCents, 0);
      commissions.paidCents += payouts.filter(p => inRange(String(p.paid_at || '').slice(0, 7), range)).reduce((a, p) => a + Number(p.amount_cents || 0), 0);
      commissions.owedCents += c.owedCents;
      waiting.push(...c.pending.filter(x => x.estimateCents > 0));
    }
    // Commissions still in their 30 days (always as of today): shown so that money is not lost from sight.
    const waitCents = waiting.reduce((a, x) => a + x.estimateCents, 0);
    const nextRelease = waiting.map(x => x.releaseAt).sort()[0];
    const e = MilaCore.earningsSummary({ payments: shown, subscriptions: (billing.subscriptions || []).filter(s => sameSource(s.source)), partners: mentorRows, commissions, grants: grants.filter(g => sameSource(mentors.get(g.user_id))) });
    const bySource = MilaCore.earningsSummary({ payments: inPeriod, partners: mentorRows }).sources;
    const chart = MilaCore.earningsSummary({ payments: all.filter(p => sameSource(p.source)), partners: mentorRows }).months;
    const t = e.totals, sub = e.subscriptions;
    const pct = (a, b) => b > 0 ? Math.round(a / b * 100) : 0;
    const monthName = (m, long) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString('es-DO', { month: long ? 'long' : 'short', year: 'numeric' });
    const sourceName = s => s.source ? `${partnerBadge(s.kind).icon} ${esc(s.source)}` : `${icon('globe')} Público (sin código de socia)`;
    for (const b of $('earningsPeriods').querySelectorAll('button')) b.classList.toggle('on', b.dataset.period === earningsPeriod);
    // The chart: the last 12 months with charges, or at least the current one.
    const nowKey = new Date().toISOString().slice(0, 7);
    const months = chart.length ? chart.slice(-12) : [{ month: nowKey, keepCents: 0, grossCents: 0, charges: 0 }];
    const top = Math.max(1, ...months.map(m => m.keepCents));
    const parts = [['Impuestos', t.taxCents, '#64748b'], ['Comisión de Paddle', t.feeCents, '#8b5cf6'], ['Reembolsos', t.refundNetCents, '#f87171'], ['Comisiones de socias', t.commissionCents, '#fbbf24'], ['Tu ganancia', Math.max(0, t.realCents), 'var(--o)']];
    const filterLabel = [earningsPeriod.startsWith('m:') ? `<b>${esc(monthName(earningsPeriod.slice(2), true))}</b>` : '',
      earningsSource !== null ? `<b>${esc(earningsSource ? earningsSource : 'Público')}</b>` : ''].filter(Boolean);
    $('earnings').innerHTML = `
      ${filterLabel.length ? `<div class="eg-filter">Viendo solo ${filterLabel.join(' · ')} <button type="button" data-eclear>${icon('x')} Quitar filtro</button></div>` : ''}
      <div class="eg-kpis">
        <div class="eg-kpi"><span>Cobrado</span><b>${esc(usd(t.grossCents))}</b><small>${t.charges} ${t.charges === 1 ? 'cobro' : 'cobros'}${t.refunds ? ` · ${t.refunds} ${t.refunds === 1 ? 'reembolso' : 'reembolsos'}` : ''}</small></div>
        <div class="eg-kpi"><span>Te llega de Paddle</span><b>${esc(usd(t.keepCents))}</b><small>después de impuestos, Paddle y reembolsos</small></div>
        <div class="eg-kpi hero"><span>Tu ganancia real</span><b>${esc(usd(t.realCents))}</b><small>${pct(t.realCents, t.grossCents)} % de lo cobrado, ya sin comisiones</small></div>
        <div class="eg-kpi"><span>Les debes a tus socias</span><b>${esc(usd(t.commissionOwedCents))}</b><small>${esc(usd(t.commissionCents))} ganadas en el período · ${esc(usd(t.commissionPaidCents))} pagadas</small></div>
      </div>
      <div class="hint" style="margin:-6px 0 12px">Toca cualquier monto en dólares para verlo en pesos dominicanos.</div>
      ${funnelHtml(range)}
      ${waitCents > 0 ? `<div class="eg-wait">${icon('hourglass')} <span><b>En espera: ${esc(usd(waitCents))}</b> de comisiones que contarán en los próximos 30 días (${waiting.length} ${waiting.length === 1 ? 'cobro' : 'cobros'}; el primero cuenta el ${esc(new Date(nextRelease).toLocaleDateString('es-DO'))}). Todavía no se las debes: si hay un reembolso antes, no cuentan.</span></div>` : ''}
      <div class="eg-card"><h3>Adónde va cada dólar cobrado</h3>
        <div class="eg-stack" id="egStack">${t.grossCents > 0 ? parts.filter(p => p[1] > 0).map(([n, v, c], i) => `<i data-part="${i}" style="flex:${v};background:${c}" title="${esc(n)}: ${esc(usd(v))}"></i>`).join('') : ''}</div>
        <div class="eg-legend">${parts.map(([n, v, c], i) => `<div data-part="${i}" style="--c:${c}"><span>${esc(n)}</span><b>${esc(usd(v))}</b><small class="hint" style="margin:0">${pct(v, t.grossCents)} %</small></div>`).join('')}</div>
      </div>
      <div class="eg-card"><h3>Lo que te llega cada mes</h3>
        <div class="eg-chart">${months.map(m => `<button type="button" data-emonth="${esc(m.month)}" class="${earningsPeriod === 'm:' + m.month ? 'on ' : ''}${inRange(m.month, range) ? 'in' : ''}" title="${esc(monthName(m.month, true))}: ${m.charges} ${m.charges === 1 ? 'cobro' : 'cobros'}"><em>${esc(usd(m.keepCents))}</em><i style="height:${Math.max(2, Math.round(m.keepCents / top * 100))}%"></i></button>`).join('')}</div>
        <div class="eg-labels">${months.map(m => `<span>${esc(monthName(m.month))}</span>`).join('')}</div>
        <div class="hint">En naranja, los meses del período que estás viendo. Toca un mes para ver solo ese mes.</div>
      </div>
      <div class="eg-grid">
        <div class="eg-card"><h3>De dónde viene el dinero</h3>
          ${bySource.length ? `<div class="eg-src">${bySource.map(s => { const total = bySource.reduce((a, x) => a + x.grossCents, 0); return `<button type="button" data-esource="${esc(s.source)}" class="${earningsSource !== null && earningsSource.toLowerCase() === s.source.toLowerCase() ? 'on' : ''}"><span>${sourceName(s)}</span><b>${esc(usd(s.grossCents))}</b><small>${s.people} ${s.people === 1 ? 'persona pagó' : 'personas pagaron'} · te llega ${esc(usd(s.keepCents))}</small><small>${pct(s.grossCents, total)} %</small><span class="bar"><i style="width:${pct(s.grossCents, total)}%"></i></span></button>`; }).join('')}</div><div class="hint">Toca un origen para ver solo sus números.</div>` : '<div class="empty">Todavía no hay cobros en este período.</div>'}
        </div>
        <div class="eg-card"><h3>Suscripciones ahora</h3>
          <div class="eg-subs">
            <div class="wide"><b>${esc(usd(real ? real.fixed : sub.recurringCents))}</b><span>${real ? `entra fijo cada mes: lo que Paddle les cobrará a ${real.payers} ${real.payers === 1 ? 'persona que paga' : 'personas que pagan'}${esc(keepText(real.fixed))}` : 'entra fijo cada mes (aprox., precio de lista; preguntándole a Paddle…)'}</span></div>
            <div><b>${sub.active}</b><span>pagando · ${sub.monthly} mensual, ${sub.annual} anual</span></div>
            <div><b>${sub.trial}</b><span>en prueba gratis</span></div>
            <div><b>${sub.canceledThisMonth}</b><span>cancelaron este mes</span></div>
            <div><b>${sub.pastDue}</b><span>con un pago fallido</span></div>
            <div class="wide maybe"><b>${esc(usd(real ? real.fixed + real.trial : sub.potentialCents))}</b><span>si pagan las ${real ? real.trials : sub.trial} pruebas con tarjeta${esc(keepText(real ? real.fixed + real.trial : sub.potentialCents))}</span></div>
            ${conversion && conversion.ended ? `<div class="wide"><b>${Math.round(conversion.paid / conversion.ended * 100)} %</b><span>de las pruebas con tarjeta terminan pagando: ${conversion.paid} de ${conversion.ended} que ya terminaron${conversion.in_trial && conversion.paid ? ` · de las ${conversion.in_trial} en prueba ahora, pagarían unas ${Math.round(conversion.in_trial * conversion.paid / conversion.ended)}` : ''}</span></div>` : ''}
          </div>
        </div>
      </div>
      <div class="eg-card"><div class="eg-periods" style="margin-bottom:14px"><button type="button" data-etab="mov" class="${earningsTab === 'mov' ? 'on' : ''}">Movimientos</button><button type="button" data-etab="next" class="${earningsTab === 'next' ? 'on' : ''}">Próximos cobros</button></div>
        ${earningsTab === 'next' ? upcomingHtml(sameSource) : `${shown.length > 60 ? '<div class="hint" style="margin:0 0 10px">Los 60 más recientes.</div>' : ''}${shown.length ? `<div class="tablewrap"><table><thead><tr><th>Fecha</th><th>Persona</th><th>Tipo</th><th>Origen</th><th>Cobrado</th><th>Impuesto</th><th>Paddle</th><th>Te llega</th></tr></thead><tbody>${shown.slice(0, 60).map(p => `<tr><td>${esc(date(p.occurred_at))}</td><td>${personCell(p.user_id)}</td><td>${p.kind === 'refund' ? '<span class="tag warn">Reembolso</span>' : p.kind === 'charge' ? `<span class="tag ${['completed', 'paid'].includes(p.status) ? 'ok' : ''}">${['completed', 'paid'].includes(p.status) ? 'Cobro' : esc(p.status)}</span>` : esc(p.kind)}</td><td class="small">${esc(p.source || 'Público')}</td><td>${esc(usd(p.total_cents))}</td><td class="small">${esc(usd(p.tax_cents))}</td><td class="small">${esc(usd(p.fee_cents))}</td><td><b>${esc(usd(p.kind === 'refund' ? -Number(p.net_cents || 0) : p.net_cents))}</b></td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No hay movimientos en este período.</div>'}`}
      </div>`;
  }
  function upcomingHtml(sameSource) {
    if (upcoming === undefined) { loadUpcoming(); return '<div class="hint">Preguntándole a Paddle…</div>'; }
    if (upcoming === 'loading') return '<div class="hint">Preguntándole a Paddle…</div>';
    if (upcoming.error) return `<div class="empty">${esc(upcoming.error)}</div><button type="button" class="btn" data-enext-reload>Volver a intentar</button>`;
    const day = 864e5, now = Date.now();
    const paid = {};
    for (const p of billing.payments || []) if (p.user_id && p.kind === 'charge' && ['completed', 'paid'].includes(p.status) && Number(p.total_cents) > 0) {
      const x = paid[p.user_id] || (paid[p.user_id] = { n: 0, cents: 0, last: '' });
      x.n++; x.cents += Number(p.total_cents); if (String(p.occurred_at) > x.last) x.last = String(p.occurred_at);
    }
    const rows0 = (upcoming.rows || []).filter(r => sameSource(mentors.get(r.user_id)));
    // A cancelled one replaced by another live subscription of the same person is a switch, not a
    // cancellation (chistescontati, 2026-12-12: trial cancelled to start paying now).
    const rows = rows0.filter(r => !(r.cancel_at && r.user_id && rows0.some(o => o !== r && o.user_id === r.user_id && !o.cancel_at)));
    // A pause set for the end of the period (pause_at) isn't charged either (owner 2026-12-22, MilaTest5).
    const charging = rows.filter(r => r.next_at && !r.cancel_at && !r.pause_at && r.status !== 'paused');
    const within = d => charging.filter(r => Date.parse(r.next_at) - now <= d * day);
    const sum = list => list.reduce((a, r) => a + (Number(r.amount_cents) || 0), 0);
    // Rest of this month instead of 30 days (owner 2026-12-19: 30 days already reached next month's charges).
    const monthEnd = new Date(new Date(now).getFullYear(), new Date(now).getMonth() + 1, 1).getTime();
    const wMonth = charging.filter(r => Date.parse(r.next_at) < monthEnd);
    const monthLabel = new Date(monthEnd - 1).toLocaleDateString('es-DO', { day: 'numeric', month: 'long' });
    const w7 = within(7), firsts = charging.filter(r => r.status === 'trialing'), cancels = rows.filter(r => r.cancel_at), pauses = rows.filter(r => !r.cancel_at && (r.pause_at || r.status === 'paused'));
    const when = iso => { const d = Math.round((Date.parse(iso) - now) / day); return d <= 0 ? 'hoy' : d === 1 ? 'mañana' : `en ${d} días`; };
    const short = iso => new Date(iso).toLocaleDateString('es-DO', { day: 'numeric', month: 'short' });
    const what = r => {
      const h = paid[r.user_id];
      if (r.cancel_at) return `<span class="tag">Canceló</span> <span class="small">tiene acceso hasta el ${esc(short(r.cancel_at))}; no se le cobra</span>`;
      if (r.status === 'paused') return '<span class="tag">Pausada</span> <span class="small">no se le cobra y Premium está apagado</span>';
      if (r.pause_at) return `<span class="tag">Pausó</span> <span class="small">tiene acceso hasta el ${esc(short(r.pause_at))}; no se le cobra</span>`;
      if (r.status === 'past_due') return '<span class="tag warn">Pago fallido</span> <span class="small">Paddle vuelve a intentar</span>';
      if (r.status === 'trialing') return '<span class="tag warn">Primer cobro</span> <span class="small">termina su prueba</span>';
      return `<span class="tag ok">Cobro n.º ${(h?.n || 0) + 1}</span>`;
    };
    const history = r => { const h = paid[r.user_id]; return h ? `${h.n} ${h.n === 1 ? 'vez' : 'veces'} · ${esc(usd(h.cents))}<br><span class="small">último: ${esc(short(h.last))}</span>` : '<span class="small">Nunca ha pagado</span>'; };
    return `<div class="eg-subs" style="margin-bottom:14px">
        <div><b>${w7.length} · ${esc(usd(sum(w7)))}</b><span>en los próximos 7 días${esc(keepText(sum(w7)))}</span></div>
        <div><b>${wMonth.length} · ${esc(usd(sum(wMonth)))}</b><span>lo que queda de este mes (hasta el ${esc(monthLabel)})${esc(keepText(sum(wMonth)))}</span></div>
        <div><b>${firsts.length}</b><span>primer cobro al terminar la prueba (los más importantes de revisar)</span></div>
        <div><b>${cancels.length}</b><span>cancelaron y no se les cobrará</span></div>
        <div><b>${pauses.length}</b><span>pausaron y no se les cobrará</span></div>
      </div>
      ${rows.length ? `<div class="tablewrap"><table><thead><tr><th>Cuándo</th><th>Persona</th><th>Qué es</th><th>Monto</th><th>Ha pagado</th><th>Origen</th></tr></thead><tbody>${rows.map(r => `<tr>
        <td>${r.next_at && !r.cancel_at && !r.pause_at ? `<b>${esc(short(r.next_at))}</b><br><span class="small">${esc(when(r.next_at))}</span>` : '<span class="small">—</span>'}</td>
        <td>${personCell(r.user_id)}</td><td>${what(r)}</td>
        <td>${r.cancel_at || r.pause_at || r.amount_cents == null ? '<span class="small">—</span>' : `<b>${esc(usd(r.amount_cents))}</b>${r.discount ? '<br><span class="small">con descuento</span>' : ''}${r.exact ? '' : '<br><span class="small">precio de lista</span>'}`}</td>
        <td>${history(r)}</td><td class="small">${esc(mentors.get(r.user_id) || 'Público')}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No hay cobros programados.</div>'}
      <div class="hint">Lo que Paddle tiene programado ahora mismo (consultado ${esc(date(upcoming.at))}). El monto ya trae el descuento y los impuestos. No usa el filtro de mes.${upcoming.failed ? ` Paddle no respondió por ${upcoming.failed} ${upcoming.failed === 1 ? 'suscripción' : 'suscripciones'}.` : ''} <button type="button" class="btn" data-enext-reload>${icon('refresh-cw')} Actualizar</button></div>`;
  }
  function personCell(id) {
    const r = id && signups.find(x => x.user_id === id);
    return r ? `<button type="button" class="eg-person" data-eperson="${esc(id)}" title="Ver su ficha y sus pagos">${esc(r.username || r.email)}</button>` : '<span class="small">—</span>';
  }
  // 🔻 Embudo (owner, 2026-12-02): of the people who signed up in the period, how many got to each step.
  const funnels = {};
  async function loadFunnel(key, [from, to]) {
    funnels[key] = 'loading';
    try { funnels[key] = await rpc('admin_funnel', { p_from: from ? `${from}-01T00:00:00Z` : null, p_to: to ? `${to}-01T00:00:00Z` : null }); }
    catch (error) { funnels[key] = { error: error.status === 404 ? 'Falta aplicar en la base de datos la función del embudo.' : error.message }; }
    renderEarnings();
  }
  function funnelHtml(range) {
    const key = range.join('|'), f = funnels[key];
    if (f === undefined) loadFunnel(key, range);
    const head = '<h3>Embudo: de las personas que se registraron en este período</h3>';
    if (!f || f === 'loading') return `<div class="eg-card">${head}<div class="hint">Cargando…</div></div>`;
    if (f.error) return `<div class="eg-card">${head}<div class="empty">${esc(f.error)}</div></div>`;
    const n = k => Number(f[k]) || 0, top = Math.max(1, n('signed_up'));
    const steps = [['signed_up', 'Se registraron', ''],
      ...(n('confirmed') < n('signed_up') ? [['confirmed', 'Confirmaron su correo', '']] : []),
      ['started', 'Empezaron Premium', `${n('with_card')} con tarjeta (prueba de 7 días) · ${n('with_code')} con un código · ${n('gift')} de regalo`],
      ['paid', 'Pagaron al menos una vez', ''],
      ['paying', 'Siguen pagando hoy', '']];
    return `<div class="eg-card">${head}
      <div class="eg-funnel">${steps.map(([k, label, sub], i) => { const v = n(k), prev = i ? n(steps[i - 1][0]) : v; return `<div><span>${esc(label)}${sub ? `<small>${esc(sub)}</small>` : ''}</span><b>${v}</b><em>${i ? `${prev ? Math.round(v / prev * 100) : 0} % del paso anterior` : ''}</em><i style="width:${Math.max(2, Math.round(v / top * 100))}%"></i></div>`; }).join('')}</div>
      <div class="hint">Cuenta a toda la gente (sin filtro de origen) y sin tu cuenta. Quien se registró hace poco puede seguir en su prueba: todavía no ha tenido tiempo de pagar.</div></div>`;
  }
  // Tap a dollar amount: its value in Dominican pesos at today's rate (owner, 2026-12-12).
  async function dopRate() {
    const day = new Date().toISOString().slice(0, 10);
    let saved = null; try { saved = JSON.parse(localStorage.getItem('milaDopRate') || 'null'); } catch {}
    if (saved?.day === day) return saved;
    try {
      const rate = Number((await (await fetch('https://open.er-api.com/v6/latest/USD')).json())?.rates?.DOP);
      if (rate > 0) { const v = { rate, day }; localStorage.setItem('milaDopRate', JSON.stringify(v)); return v; }
    } catch {}
    return saved; // the last rate saved, or null
  }
  async function showDop(event) {
    $('dopBox')?.remove();
    const text = event.target.textContent || '';
    if (text.length > 160 || !/ USD/.test(text)) return;
    const box = Object.assign(document.createElement('div'), { id: 'dopBox' });
    box.style.left = Math.min(event.clientX, innerWidth - 260) + 'px'; box.style.top = (event.clientY + 14) + 'px';
    box.textContent = 'Buscando la tasa del peso…'; document.body.append(box);
    const r = await dopRate(), rows = MilaCore.usdToDop(text, r?.rate);
    if (!document.body.contains(box)) return;
    box.innerHTML = rows.length ? `${rows.map(x => `<div>${esc(x.usd)} ≈ <b>${esc(x.dop)}</b></div>`).join('')}<small>1 USD = ${esc(r.rate.toFixed(2))} DOP · ${r.day === new Date().toISOString().slice(0, 10) ? 'tasa de hoy' : `tasa del ${esc(r.day)}`}; tu banco o PayPal puede dar un poco distinto</small>`
      : 'No se pudo obtener la tasa del peso dominicano. Revisa tu internet.';
  }
  document.addEventListener('click', e => { if (!e.target.closest('#ganancias, #dopBox')) $('dopBox')?.remove(); });
  function earningsClick(event) {
    showDop(event);
    const b = event.target.closest('button');
    if (!b) return;
    if (b.dataset.eperson) openPerson(b.dataset.eperson, 'pagos');
    else if (b.dataset.etab) { earningsTab = b.dataset.etab; renderEarnings(); }
    else if (b.dataset.enextReload !== undefined) loadUpcoming();
    else if (b.dataset.period) { earningsPeriod = b.dataset.period; renderEarnings(); }
    else if (b.dataset.emonth) { earningsPeriod = earningsPeriod === 'm:' + b.dataset.emonth ? 'all' : 'm:' + b.dataset.emonth; renderEarnings(); }
    else if (b.dataset.esource !== undefined) { earningsSource = earningsSource !== null && earningsSource.toLowerCase() === b.dataset.esource.toLowerCase() ? null : b.dataset.esource; renderEarnings(); }
    else if (b.dataset.eclear !== undefined) { earningsSource = null; if (earningsPeriod.startsWith('m:')) earningsPeriod = 'all'; renderEarnings(); }
  }
  // Hovering a part of the dollar bar (or its legend) lights it up.
  function earningsHover(event) {
    const part = event.target.closest('[data-part]')?.dataset.part, stack = $('egStack');
    if (!stack) return;
    stack.classList.toggle('hl', part !== undefined);
    for (const i of stack.querySelectorAll('i')) i.classList.toggle('on', i.dataset.part === part);
  }
  function downloadEarningsCsv() {
    if (!billing) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff' + MilaCore.earningsCsv(billing.payments)], { type: 'text/csv;charset=utf-8' }));
    a.download = `mila-desk-pagos-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  function commissionHtml(name) {
    const key = name.toLowerCase();
    const payouts = mentorPayouts.filter(p => String(p.mentor || '').toLowerCase() === key);
    const row = mentorRows.find(m => m.name.toLowerCase() === key), kind = row?.kind || 'mentora';
    // New partners start on pause (owner, 2026-12-11): their people are saved, no commission until activated.
    if (row?.commission_from === null) return `<h3>Comisiones</h3><div class="alert warn">En pausa: sus referidos quedan guardados, pero no gana comisión.</div>
      <div class="row" style="margin-top:8px"><button type="button" class="primary" data-mcommission="${esc(row.name)}">${icon('banknote')} Activar comisiones</button><span class="hint">Gana por los cobros desde ese momento, también de los referidos que ya tiene.</span></div>`;
    const own = mentorPayments.filter(p => String(p.mentor || '').toLowerCase() === key);
    const c = MilaCore.mentorCommissions({ payments: own, payouts, now: Date.now(), kind, from: row?.commission_from });
    const monthName = m => new Date(`${m}-15T12:00:00Z`).toLocaleDateString('es-DO', { month: 'long', year: 'numeric' });
    return `<h3>Comisiones</h3>
      <div class="stats">${[[usd(c.pendingEstimateCents), `próximas comisiones, aprox. (${c.pendingCount} ${c.pendingCount === 1 ? 'cobro' : 'cobros'} de menos de 30 días)`], [usd(c.owedCents), 'por pagarle'], [usd(c.earnedCents), 'ganado en total'], [usd(c.paidCents), 'ya pagado']].map(([n, t]) => `<div class="stat"><b>${esc(n)}</b><span>${esc(t)}</span></div>`).join('')}</div>
      <div class="hint">Sobre lo que te queda a ti de cada cobro (después del impuesto y la comisión de Paddle), menos reembolsos. Un cobro cuenta a los 30 días. ${kind === 'influencer' ? 'Influencer: una sola vez por persona, en su primer cobro: 5 USD si es mensual, 15 USD si es anual.' : `Plan mensual: 25 % fijo, sin importar cuántos alumnos paguen. Plan anual: 25 USD fijos por cada año pagado.`} Con menos de 50 USD por pagar, se acumula.</div>
      ${c.months.length ? `<div class="tablewrap"><table><thead><tr><th>Mes del cobro</th><th>Mensuales</th><th>Neto tuyo</th><th>%</th><th>Fijos (anual o influencer)</th><th>Comisión</th></tr></thead><tbody>${c.months.slice().reverse().map(m => `<tr><td>${esc(monthName(m.month))}</td><td>${m.students}</td><td>${esc(usd(m.netCents))}</td><td>${m.students ? Math.round(m.rate * 100) + ' %' : '—'}</td><td>${m.fixedCount ? `${m.fixedCount} · ${esc(usd(m.fixedCents))}` : '—'}</td><td><b>${esc(usd(m.commissionCents))}</b></td></tr>`).join('')}</tbody></table></div>` : '<div class="hint">Todavía no hay cobros con 30 días. Los pagos se guardan desde el 16 de noviembre de 2026.</div>'}
      <div class="row" style="margin-top:8px"><button type="button" class="${c.canPay ? 'primary' : ''}" data-mpayout="${esc(name)}" data-owed="${c.owedCents}">${icon('banknote')} Registrar un pago a ${esc(name)}</button>${c.canPay ? '' : c.owedCents > 0 ? '<span class="hint">Todavía no llega a 50 USD: se acumula para el próximo mes.</span>' : ''}</div>
      ${payouts.length ? `<div class="list" style="margin-top:8px">${payouts.map(p => `<div class="item"><div><b>${esc(usd(p.amount_cents))}</b><small>pagado el ${esc(new Date(`${p.paid_at}T12:00:00`).toLocaleDateString('es-DO'))}${p.note ? ` · ${esc(p.note)}` : ''}</small></div></div>`).join('')}</div>` : ''}`;
  }
  // Opening a mentor shows only her panel, like another screen of this page; «Volver» or any
  // menu link brings the whole page back. Never a new Chrome tab.
  function showMentor(name) {
    currentMentor = name;
    $('app').classList.toggle('mentor-view', !!name);
    $('sectionsNav').classList.toggle('mentor-view', !!name);
    renderMentors();
    window.scrollTo({ top: 0 });
  }
  async function mentorClick(event) {
    const b = event.target.closest('button'); if (!b) return;
    const card = b.closest('[data-mentor-card]'); const msg = $('mentorMsg');
    if (b.dataset.mopen || b.dataset.mback !== undefined) {
      showMentor(b.dataset.mopen || ''); msg.textContent = ''; return;
    }
    if (b.dataset.mview) { window.open(chrome.runtime.getURL(`socia.html?socia=${encodeURIComponent(b.dataset.mview)}`), '_blank'); return; }
    if (b.dataset.mfilter !== undefined) { mentorFilter.set(b.dataset.mentor.toLowerCase(), b.dataset.mfilter); renderMentors(); return; }
    if (b.dataset.mcheckout || b.dataset.mcheckoutoff) {
      if (b.dataset.mcheckoutoff && !confirm('¿Quitar este descuento del mentor? Los alumnos ya ligados se quedan con ella.')) return;
      b.disabled = true;
      try {
        if (b.dataset.mcheckoutoff) await rpc('admin_remove_checkout_discount', { p_discount_id: b.dataset.mcheckoutoff });
        else await rpc('admin_set_checkout_code', { p_mentor: b.dataset.mcheckout, p_code: card.querySelector('[data-mccode]').value, p_discount_id: card.querySelector('[data-mcdsc]').value });
        msg.textContent = b.dataset.mcheckoutoff ? 'Descuento quitado.' : 'Código ligado al mentor.';
        await loadMentorPanel();
      } catch (error) {
        msg.textContent = /format/.test(error.message) ? 'Revisa el código (6 a 40 letras o números) y el ID del descuento (empieza con dsc_).' : /code in use/.test(error.message) ? 'Ese código ya existe para otra cosa: usa otro nombre.' : error.message;
        b.disabled = false;
      }
      return;
    }
    // Rename a partner (owner, 2026-11-30): her row, codes and payouts change together.
    if (b.dataset.mrenamesave) {
      const old = b.dataset.mrenamesave, name = card.querySelector('[data-mrename]').value.trim();
      if (!name) { msg.textContent = 'Escribe el nombre nuevo.'; return; }
      if (name === old) { msg.textContent = 'El nombre no cambió.'; return; }
      if (!confirm(`¿Cambiar el nombre «${old}» por «${name}»?`)) return;
      b.disabled = true;
      try {
        const r = await rpc('admin_rename_mentor', { p_old: old, p_new: name });
        if (!r?.ok) { msg.textContent = r?.reason === 'taken' ? `Ya hay otro afiliado o lista que se llama ${name}.` : r?.reason === 'bad_name' ? 'El nombre debe tener entre 1 y 80 letras.' : 'No se encontró ese afiliado.'; b.disabled = false; return; }
        mentorFilter.delete(old.toLowerCase());
        currentMentor = name; // keep her card open while codes and lists reload under the new name
        await loadAccess();
        showMentor(name);
        msg.textContent = `Nombre cambiado: ${name}.`;
      } catch (error) { msg.textContent = error.message; b.disabled = false; }
      return;
    }
    if (b.dataset.ppremium) {
      const rule = b.dataset.ppremium, name = b.dataset.pname, min = Number(card.querySelector('[data-ppmin]')?.value) || 20;
      // With her own subscription (paying or in trial) nothing changes for her: no warning.
      if (rule === 'paga' && !partnerPremium[name]?.pays && !confirm(`${name} pierde su Premium gratis ahora y tendrá que poner su tarjeta. ¿Seguir?`)) return;
      b.disabled = true;
      try {
        const r = await rpc('admin_set_partner_premium', { p_name: name, p_rule: rule, p_min: Math.min(500, Math.max(1, Math.round(min))) });
        if (!r?.ok) throw new Error('No se encontró a esa socia.');
        msg.textContent = r.done === 'gift' ? `${name}: ahora tiene Premium gratis.` : r.done === 'removed' ? `${name}: se le quitó el Premium gratis.` : r.done === 'alert' ? `${name}: tiene su propia suscripción; te llega un correo para cancelarla.` : `Guardado: ${name}.`;
        await loadMentorPanel();
      } catch (error) { msg.textContent = error.message; b.disabled = false; }
      return;
    }
    if (b.dataset.mcommission) {
      const name = b.dataset.mcommission;
      if (!confirm(`¿Activar las comisiones de ${name}? Ganará por los cobros desde este momento. No se puede volver a poner en pausa.`)) return;
      b.disabled = true;
      try {
        if (!await rpc('admin_activate_commissions', { p_name: name })) throw new Error('No se encontró a esa persona.');
        msg.textContent = `Comisiones activadas: ${name}.`;
        await loadMentorPanel();
      } catch (error) { msg.textContent = error.message; b.disabled = false; }
      return;
    }
    if (b.dataset.msave) {
      b.disabled = true;
      try {
        const kind = card.querySelector('[data-mkind]').value;
        if (kind !== (mentorRows.find(m => m.name.toLowerCase() === b.dataset.msave.toLowerCase())?.kind || 'mentora')) await rpc('admin_set_mentor_kind', { p_name: b.dataset.msave, p_kind: kind });
        const startedAt = card.querySelector('[data-mstart]').value || null;
        await rpc('admin_save_mentor', { p_name: b.dataset.msave, p_started_at: startedAt, p_active: card.querySelector('[data-mactive]').checked, p_notes: card.querySelector('[data-mnotes]').value });
        msg.textContent = `Guardado: ${b.dataset.msave}.`;
        // A mentor's alliance gives her 1 year of Premium from its start: extend her access to
        // that day, never shorten it (no end date, admin, or a later date stay as they are).
        const yearEnd = kind === 'mentora' ? MilaCore.mentorFreeYearEnd(startedAt) : null, a = mentorAccount(b.dataset.msave);
        // Only for «No paga Premium»: the other two rules decide her access themselves.
        if (yearEnd && a && (partnerPremium[b.dataset.msave]?.rule || 'gratis') === 'gratis' && !partnerPremium[b.dataset.msave]?.pays && a.plan !== 'admin' && !(a.plan && !a.expires_at) && !(Date.parse(a.expires_at || '') >= Date.parse(endOfDay(yearEnd)))) {
          const r = await rpc('admin_grant_access', { p_who: a.email, p_expires_at: endOfDay(yearEnd), p_note: `Mentor ${a.name}: año gratis de la alianza` });
          if (r?.ok) msg.textContent += ` Su año de Premium gratis quedó hasta el ${yearEnd.split('-').reverse().join('/')}.`;
        }
        await loadMentorPanel();
      } catch (error) { msg.textContent = error.message; b.disabled = false; }
      return;
    }
    if (b.dataset.mnew !== undefined || b.dataset.mlink || b.dataset.munlink) {
      const box = b.closest('.item, [data-mentor-card]');
      const name = b.dataset.mnew !== undefined ? box.querySelector('[data-newname]').value.trim() : b.dataset.mlink || b.dataset.munlink;
      const who = b.dataset.munlink ? '' : box.querySelector('[data-mwho]').value.trim();
      if (!name) { msg.textContent = 'Escribe el nombre del mentor.'; return; }
      if (!b.dataset.munlink && !who) { msg.textContent = 'Escribe el correo o el usuario de su cuenta.'; return; }
      if (b.dataset.munlink && !confirm(`¿Desvincular la cuenta de ${name}? No se le quita el acceso ni se borra nada.`)) return;
      if (b.dataset.mnew !== undefined && mentorNames().some(n => n.toLowerCase() === name.toLowerCase())) { msg.textContent = `Ya existe el mentor ${name}: ábrela para vincular su cuenta.`; return; }
      b.disabled = true;
      try {
        const r = await rpc('admin_link_mentor_account', { p_name: name, p_who: who });
        if (!r?.ok) { msg.textContent = r?.reason === 'taken' ? `Esa cuenta ya está vinculada al mentor ${r.mentor}.` : LINK_ERRORS[r?.reason] || 'No se pudo vincular.'; b.disabled = false; return; }
        msg.textContent = b.dataset.munlink ? `Cuenta desvinculada de ${name}.` : `Cuenta vinculada a ${name}.`;
        await loadMentorPanel();
        // New partners start on «Paga Premium» (owner, 2026-12-16). Her subscription or trial stays as it is;
        // someone who has a gift keeps it until the admin decides.
        const acc = b.dataset.munlink ? null : mentorAccount(name);
        if (acc && !['regalo', 'admin'].includes(acc.plan) && (partnerPremium[name]?.rule || 'gratis') === 'gratis') {
          await rpc('admin_set_partner_premium', { p_name: name, p_rule: 'paga', p_min: 20 });
          await loadMentorPanel();
        }
        if (b.dataset.mnew !== undefined) showMentor(name);
      } catch (error) { msg.textContent = error.message; b.disabled = false; }
      return;
    }
    if (b.dataset.mgrant || b.dataset.mrevoke) {
      const a = mentorAccount(b.dataset.mgrant || b.dataset.mrevoke); if (!a) return;
      const who = a.username || a.email;
      const until = card.querySelector('[data-muntil]').value;
      const when = until ? `hasta el ${until.split('-').reverse().join('/')}` : 'sin fecha de fin';
      if (!confirm(b.dataset.mrevoke ? `¿Quitarle el acceso a ${who}?` : `¿Dar acceso Premium a ${who}, ${when}?`)) return;
      b.disabled = true;
      try {
        if (b.dataset.mrevoke) await rpc('admin_revoke_access', { p_user_id: a.user_id });
        else { const r = await rpc('admin_grant_access', { p_who: a.email, p_expires_at: endOfDay(until), p_note: `Mentor ${a.name}` }); if (!r?.ok) throw new Error('No se encontró la cuenta.'); }
        msg.textContent = b.dataset.mrevoke ? `Acceso quitado a ${who}.` : `Acceso Premium dado a ${who}, ${when}.`;
        await Promise.all([loadMentorPanel(), loadAccess()]);
      } catch (error) { msg.textContent = error.message; b.disabled = false; }
      return;
    }
    if (b.dataset.mpayout) {
      const name = b.dataset.mpayout, owed = Number(b.dataset.owed) || 0;
      const raw = prompt(`¿Cuánto le pagaste a ${name}? (USD)`, owed > 0 ? (owed / 100).toFixed(2) : '');
      if (raw === null) return;
      const cents = Math.round(Number(String(raw).replace(',', '.')) * 100);
      if (!Number.isFinite(cents) || cents <= 0) { msg.textContent = 'Escribe una cantidad mayor que 0.'; return; }
      const note = prompt('Nota (opcional): cómo se pagó, referencia…', '') || '';
      b.disabled = true;
      try {
        await rpc('admin_add_mentor_payout', { p_mentor: name, p_amount_cents: cents, p_paid_at: null, p_note: note });
        msg.textContent = `Registrado: ${usd(cents)} pagados a ${name}.`;
        await loadMentorPanel();
      } catch (error) { msg.textContent = error.message; b.disabled = false; }
      return;
    }
    if (b.dataset.sprize) {
      if (!confirm(`¿Dar el premio a ${b.dataset.who}? Paddle no le cobrará su próximo mes y después vuelve a cobrarle normal. Si todavía tenía el descuento de mentoría, el premio lo reemplaza.`)) return;
      b.disabled = true;
      try {
        const c = await connection();
        const response = await fetch(`${c.url}/functions/v1/admin-prize`, {
          method: 'POST', headers: { apikey: c.key, Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: b.dataset.sprize })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `No se pudo dar el premio (${response.status}).`);
        msg.textContent = `Premio aplicado a ${b.dataset.who}. Su próximo cobro${data.next_billed_at ? ` (${date(data.next_billed_at)})` : ''} será de 0 USD.`;
        b.innerHTML = `${icon('check')} Premio dado`;
        return;
      } catch (error) { msg.textContent = error.message; }
      b.disabled = false;
      return;
    }
    if (b.dataset.mpdf) {
      const name = b.dataset.mpdf;
      const social = b.dataset.moffer === 'redes';
      const codes = allCodes.filter(c => String(c.label || '').trim().toLowerCase() === name.toLowerCase() && (c.offer === 'mila') === social)
        .sort((a, b) => Date.parse(a.created_at || 0) - Date.parse(b.created_at || 0) || a.code.localeCompare(b.code));
      if (!codes.length) { msg.textContent = social ? 'Este mentor no tiene códigos para redes.' : 'Este mentor no tiene códigos.'; return; }
      const last = codes[codes.length - 1];
      const until = last.redeem_until && Date.parse(last.redeem_until) > Date.now() ? new Date(last.redeem_until).toLocaleDateString('es-DO') : '';
      printPdf({ codes: codes.map(c => c.code), label: `${codes[0].label || name}${social ? ' · para redes' : allCodes.some(c => c.offer === 'mila' && String(c.label || '').trim().toLowerCase() === name.toLowerCase()) ? ' · curso' : ''}`, days: Number(last.access_days) > 0 ? Number(last.access_days) : 30, until,
        used: codes.filter(c => Number(c.uses) >= Number(c.max_uses || 1)).map(c => c.code) });
      return;
    }
    if (b.dataset.madd) {
      const name = b.dataset.madd, count = Math.max(1, Math.min(300, Math.floor(Number(card.querySelector('[data-mcount]').value) || 0)));
      const codes = allCodes.filter(c => String(c.label || '').trim().toLowerCase() === name.toLowerCase());
      const last = codes.slice().sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))[0] || {};
      const days = Math.floor(Number(card.querySelector('[data-mdays]').value) || 0), social = !!card.querySelector('[data-msocial]')?.checked;
      if (days < 1 || days > 3650) { msg.textContent = 'Escribe los días gratis (por ejemplo, 14).'; return; }
      const redeemUntil = last.redeem_until && Date.parse(last.redeem_until) > Date.now() ? last.redeem_until : null;
      if (!confirm(`¿Crear ${count} códigos más para ${name} (${days} días${social ? ', para redes: primer mes 17 USD' : ''})?`)) return;
      b.disabled = true;
      const made = await makeCodes({ count, label: codes[0]?.label || name, days, redeemUntil, msg });
      let marked = 0;
      if (social) for (const code of made) { try { if (await rpc('admin_set_beta_code_offer', { p_code: code, p_offer: 'mila' })) marked++; } catch {} }
      b.disabled = false;
      if (!made.length) return;
      if (social && marked < made.length) msg.textContent = `Se crearon ${made.length} códigos, pero ${made.length - marked} no quedaron como «para redes». Desactívalos y vuelve a intentarlo.`;
      else if (made.length === count) msg.textContent = `Listo: ${made.length} códigos nuevos${social ? ' para redes' : ''} para ${name}. Aparecen abajo para copiarlos.`;
      await loadAccess();
      const box = document.querySelector(`[data-mentor-card="${CSS.escape(name)}"] [data-mmade]`);
      if (box) { box.value = made.join('\n'); box.hidden = false; box.select(); }
      return;
    }
    if (b.closest('.item')) accessClick(event); // copy, disable or delete one of her codes
  }

  // ── Free Samples: pending requests and categories ───────────────────────────────
  async function proofUrl(path) {
    if (!path) return '';
    const c = await connection();
    const response = await fetch(`${c.url}/storage/v1/object/sign/free-sample-proofs/${String(path).split('/').map(encodeURIComponent).join('/')}`, {
      method: 'POST', headers: { apikey: c.key, Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: 3600 })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) return '';
    const signed = data?.signedURL || data?.signedUrl || data?.signed_url || '';
    return !signed ? '' : signed.startsWith('http') ? signed : `${c.url}/storage/v1${signed.startsWith('/') ? signed : '/' + signed}`;
  }
  async function lookupCategories(brand) {
    const res = await chrome.runtime.sendMessage({ type: 'MILA_FREE_SAMPLE_CATEGORIES', brand });
    if (!res?.ok) throw new Error(res?.error || 'No se pudieron leer las categorías de Amazon.');
    return MilaCore.knownSampleCategories(res.nodes);
  }
  async function loadApproved() {
    const base = 'free_sample_submissions?select=id,brand_name', query = '&status=eq.approved&order=submitted_at.desc';
    try { approved = await request(`${base},categories_checked_at${query}`); categoriesReady = true; }
    catch (error) { if (error.status !== 400) throw error; categoriesReady = false; approved = await request(`${base}${query}`); }
    $('fillBtn').hidden = !categoriesReady;
  }
  // 🎁 Personas de confianza (owner, 2026-12-05): they send brands without the screenshot.
  async function loadTrusted() {
    try {
      const rows = await rpc('admin_free_sample_trusted');
      $('trustList').innerHTML = (Array.isArray(rows) && rows.length) ? rows.map(r => `<div class="item"><div><b>${esc(r.username || 'Sin usuario')}</b><small>${esc(r.email || '')} · desde ${esc(date(r.added_at))}</small></div><div class="actions"><button type="button" class="small" data-untrust="${esc(r.user_id)}">Quitar</button></div></div>`).join('')
        : '<div class="empty">Nadie todavía: todas las personas envían la captura.</div>';
    } catch (error) { $('trustList').innerHTML = ''; $('trustMsg').textContent = error.status === 404 ? 'Falta activar en la base de datos «Personas de confianza».' : error.message; }
  }
  async function setTrusted(who, on) {
    $('trustMsg').textContent = '';
    try {
      const r = await rpc('admin_free_sample_trust', { p_who: who, p_on: on });
      if (!r?.ok) { $('trustMsg').textContent = r?.reason === 'ambiguous' ? 'Hay más de una cuenta con ese dato: usa el correo.' : 'No se encontró esa cuenta.'; return; }
      if (on) $('trustWho').value = '';
      loadTrusted();
    } catch (error) { $('trustMsg').textContent = error.status === 404 ? 'Falta activar en la base de datos «Personas de confianza».' : error.message; }
  }
  $('trustAdd').addEventListener('click', () => { const who = $('trustWho').value.trim(); if (who) setTrusted(who, true); });
  $('trustList').addEventListener('click', e => { const b = e.target.closest('[data-untrust]'); if (b && confirm('¿Quitarla de personas de confianza? Tendrá que enviar la captura otra vez.')) setTrusted(b.dataset.untrust, false); });
  async function loadSamples() {
    const box = $('sampleCards'), msg = $('sampleMsg');
    msg.textContent = '';
    box.innerHTML = '<div class="empty">Cargando…</div>';
    try {
      const [rows] = await Promise.all([
        request('free_sample_submissions?select=id,brand_name,submitted_by,proof_image_path,submitted_at&status=eq.pending&order=submitted_at.desc'),
        loadApproved()
      ]);
      if (!Array.isArray(rows) || !rows.length) { box.innerHTML = `<div class="empty">No hay solicitudes pendientes. Marcas aprobadas: ${approved.length}.</div>`; return; }
      const ids = [...new Set(rows.map(r => String(r.submitted_by || '')).filter(id => /^[0-9a-f-]{36}$/i.test(id)))];
      const profiles = ids.length ? await request(`profiles?select=id,username&id=in.(${ids.join(',')})`).catch(() => []) : [];
      const names = new Map((Array.isArray(profiles) ? profiles : []).map(p => [String(p.id), String(p.username || 'Sin usuario')]));
      const cards = [];
      for (const row of rows) {
        const url = await proofUrl(row.proof_image_path).catch(() => '');
        const proof = url ? `<img src="${esc(url)}" alt="Prueba de ${esc(row.brand_name)}">` : `<div class="hint">${row.proof_image_path ? 'No se pudo cargar la prueba.' : 'Sin prueba (persona de confianza).'}</div>`;
        cards.push(`<div class="card" data-sample="${esc(row.id)}" data-brand="${esc(row.brand_name)}"><b>${esc(row.brand_name)}</b>`
          + `<div class="label">Enviado por</div><div>${esc(names.get(String(row.submitted_by)) || 'Sin usuario')} · <span class="hint">${esc(date(row.submitted_at))}</span></div>`
          + `<div class="label">Campañas</div><a href="${esc(MilaCore.freeSampleCampaignUrl(row.brand_name))}" target="_blank" rel="noopener">Ver campañas de ${esc(row.brand_name)} ${icon('arrow-up-right')}</a>`
          + `<div class="label">Prueba</div>${proof}`
          + `<div class="actions" style="margin-top:12px"><button type="button" class="primary" data-review="approved">Aprobar</button><button type="button" class="danger" data-review="rejected">Rechazar</button></div></div>`);
      }
      box.innerHTML = cards.join('');
    } catch (error) { box.innerHTML = '<div class="empty">No se pudieron cargar las solicitudes.</div>'; msg.textContent = error.message; }
  }
  async function review(button) {
    const card = button.closest('[data-sample]'), status = button.dataset.review;
    if (!card || !confirm(status === 'approved' ? '¿Aprobar esta solicitud de Free Sample?' : '¿Rechazar esta solicitud de Free Sample?')) return;
    card.querySelectorAll('button').forEach(b => { b.disabled = true; });
    try {
      const c = await connection();
      let categories = {};
      if (status === 'approved' && categoriesReady) {
        try { categories = { category_nodes: await lookupCategories(card.dataset.brand), categories_checked_at: new Date().toISOString() }; }
        catch { categories = { category_nodes: [] }; }
      }
      await request(`free_sample_submissions?id=eq.${encodeURIComponent(card.dataset.sample)}&status=eq.pending`, {
        method: 'PATCH', prefer: 'return=minimal',
        body: { status, reviewed_at: new Date().toISOString(), reviewed_by: c.userId, ...categories }
      });
      $('sampleMsg').textContent = `${card.dataset.brand}: ${status === 'approved' ? 'aprobada' : 'rechazada'}.`;
      await loadSamples();
    } catch (error) { card.querySelectorAll('button').forEach(b => { b.disabled = false; }); $('sampleMsg').textContent = error.message; }
  }
  // One brand at a time with a pause, so Amazon never gets a burst. Brands checked in the
  // last 24 hours are skipped, so closing the tab only pauses the work.
  async function fillCategories() {
    if (filling || !categoriesReady) return;
    const msg = $('fillMsg');
    const due = approved.filter(x => !x.categories_checked_at || Date.now() - Date.parse(x.categories_checked_at) > FILL_AGAIN_AFTER);
    if (!due.length) { msg.textContent = 'Todas las marcas se revisaron en las últimas 24 horas.'; return; }
    filling = true; $('fillBtn').disabled = true;
    let found = 0, empty = 0;
    try {
      for (const [index, item] of due.entries()) {
        if (index) await new Promise(resolve => setTimeout(resolve, FILL_PAUSE));
        msg.textContent = `Revisando ${index + 1} de ${due.length}: ${item.brand_name}. Si cierras esta pestaña, se retoma al volver a pulsar.`;
        const nodes = await lookupCategories(item.brand_name);
        const checkedAt = new Date().toISOString();
        await request(`free_sample_submissions?id=eq.${encodeURIComponent(item.id)}&status=eq.approved`, {
          method: 'PATCH', prefer: 'return=minimal', body: { ...(nodes.length ? { category_nodes: nodes } : {}), categories_checked_at: checkedAt }
        });
        item.categories_checked_at = checkedAt;
        if (nodes.length) found++; else empty++;
      }
      msg.textContent = `Listo: ${found} con categorías de Amazon${empty ? ` y ${empty} sin campañas abiertas` : ''}.`;
    } catch (error) { msg.textContent = `Se detuvo: ${error.message} Puedes volver a pulsar para seguir.`; }
    finally { filling = false; $('fillBtn').disabled = false; }
  }

  // ── 🤖 Preguntas a Mila (owner, 2026-12-02): questions to the assistant, without who asked ──
  async function loadAsk() {
    $('askMsg').textContent = '';
    try {
      const d = await rpc('admin_ai_questions', { p_only_unknown: $('askFilter').value === 'unknown', p_limit: 300 }) || {};
      const days = Array.isArray(d.days) ? d.days : [], today = days[days.length - 1] || {};
      $('askBadge').hidden = !today.unknown; $('askBadge').textContent = today.unknown || '';
      $('askStats').innerHTML = [[today.total || 0, 'hoy'], [days.reduce((a, x) => a + (x.total || 0), 0), 'en 14 días'], [d.total || 0, 'guardadas'], [d.unknown || 0, 'Mila no supo']]
        .map(([n, t]) => `<div class="stat"><b>${n}</b><span>${t}</span></div>`).join('');
      $('askDays').textContent = days.some(x => x.total) ? 'Por día: ' + days.filter(x => x.total).map(x => `${x.day.slice(8)}/${x.day.slice(5, 7)}: ${x.total}${x.unknown ? ` (${x.unknown} sin respuesta)` : ''}`).join(' · ') : '';
      const rows = askRows = Array.isArray(d.rows) ? d.rows : [];
      const fixes = askFixes = Array.isArray(d.fixes) ? d.fixes : [];
      const lines = t => esc(t).replace(/\n/g, '<br>');
      $('askFixCount').textContent = ` (${fixes.length})`;
      $('askFixes').innerHTML = fixes.length ? fixes.map((f, i) => `<div class="fb"><div class="fb-top"><div class="fb-text"><b>${esc(f.question)}</b></div><div class="row"><button type="button" data-fix-edit="${i}">Editar</button><button type="button" class="danger" data-fix-del="${i}">Quitar</button></div></div><div class="fb-text">${lines(f.answer)}</div></div>`).join('')
        : '<div class="empty">Todavía no corregiste ninguna respuesta.</div>';
      $('askList').innerHTML = rows.length ? rows.map((r, i) => `<div class="fb${r.known ? '' : ' new'}"><div class="fb-top"><div>${r.known ? '<span class="tag ok">Respondió</span>' : '<span class="tag warn">Mila no supo</span>'} <span class="tag">${r.lang === 'en' ? 'Inglés' : 'Español'}</span></div><div class="row"><span class="fb-meta">${esc(date(r.at))}</span><button type="button" data-fix-q="${i}">Corregir</button></div></div><div class="fb-text">${esc(r.question)}</div>`
        + (r.answer ? `<details class="ans"><summary>Ver lo que respondió Mila</summary><div class="fb-text">${lines(r.answer)}</div></details>` : '<div class="hint">La respuesta no se guardó (pregunta de antes del 2 de diciembre).</div>') + '</div>').join('')
        : '<div class="empty">Todavía no hay preguntas con este filtro.</div>';
    } catch (error) {
      $('askList').innerHTML = '';
      $('askMsg').textContent = error.status === 404 ? 'Falta aplicar en la base de datos la función de «Preguntas a Mila».' : error.message;
    }
  }
  // ✏️ Corregir a Mila (owner, 2026-12-02): the correction is used by the assistant for everyone.
  let askRows = [], askFixes = [], askFixId = null;
  function openFix(question, answer, id = null) {
    askFixId = id; $('askFixQ').value = question || ''; $('askFixA').value = answer || '';
    $('askFix').hidden = false; $('askFix').scrollIntoView({ behavior: 'smooth', block: 'center' }); $('askFixA').focus();
  }
  async function saveFix(e) {
    e.preventDefault();
    const button = $('askFix').querySelector('button[type=submit]');
    button.disabled = true; $('askMsg').textContent = '';
    try {
      await rpc('admin_ai_fix_save', { p_question: $('askFixQ').value, p_answer: $('askFixA').value, p_id: askFixId });
      $('askFix').hidden = true; $('askFixFold').open = true;
      await loadAsk();
      $('askMsg').textContent = 'Corrección guardada. Mila ya la usa en la próxima pregunta.';
    } catch (error) { $('askMsg').textContent = error.message; }
    finally { button.disabled = false; }
  }
  async function askListClick(e) {
    const q = e.target.closest('[data-fix-q]'), ed = e.target.closest('[data-fix-edit]'), del = e.target.closest('[data-fix-del]');
    if (q) { const r = askRows[q.dataset.fixQ]; if (r) openFix(r.question, r.answer); }
    if (ed) { const f = askFixes[ed.dataset.fixEdit]; if (f) openFix(f.question, f.answer, f.id); }
    if (del) {
      const f = askFixes[del.dataset.fixDel];
      if (!f || !confirm('¿Quitar esta corrección? Mila volverá a responder solo con el manual.')) return;
      try { await rpc('admin_ai_fix_delete', { p_id: f.id }); await loadAsk(); $('askMsg').textContent = 'Corrección quitada.'; }
      catch (error) { $('askMsg').textContent = error.message; }
    }
  }
  // ── 🧯 Errores (owner, 2026-12-02): what failed in the extension, grouped ──
  const ERROR_PLACES = { fondo: 'Segundo plano', analisis: 'Análisis' };
  const errPlace = p => ERROR_PLACES[p] || (p.startsWith('pagina:') ? 'Página ' + p.slice(7) : p);
  // ✉️ Correos (owner, 2026-12-03): every automatic email sent, and sending one by hand from a card.
  const MAIL_KINDS = {
    invite: ['Invitación a Premium', '2 horas después de registrarse, si no tiene Premium. Una vez.'],
    card: ['Te falta poner tu tarjeta', '24 horas después de poner un código que pide tarjeta, si no la puso. Una vez.'],
    results: ['Esto ya lograste con Mila.Desk', 'El día 5 de su Premium (prueba o código), con sus resultados. Una vez.'],
    payment: ['No pudimos cobrar tu suscripción', '1 hora después de un cobro fallido y otra vez a los 3 días si sigue sin pagar. Como mucho 2 al mes.'],
    reminder: ['¿Ya les escribiste a 100 marcas?', 'Si tiene Premium y lleva 7 días sin abrir Mila.Desk. Como mucho cada 14 días.']
  };
  let mailRows = [];
  const mailName = k => MAIL_KINDS[k]?.[0] || k;
  async function loadMail() {
    $('mailMsg').textContent = '';
    try { const rows = await rpc('admin_email_log', { p_user: null, p_days: Number($('mailDays').value) || 30 }); mailRows = Array.isArray(rows) ? rows : []; renderMail(); }
    catch (error) { $('mailRows').innerHTML = ''; $('mailMsg').textContent = error.status === 404 ? 'Falta aplicar en la base de datos la función de correos.' : error.message; }
  }
  function renderMail() {
    const kind = $('mailKind').value, q = $('mailSearch').value.trim().toLowerCase();
    const list = mailRows.filter(r => (!kind || r.kind === kind) && (!q || String(r.username || '').toLowerCase().includes(q)));
    $('mailStats').innerHTML = Object.keys(MAIL_KINDS).map(k => `<div class="stat"><b>${mailRows.filter(r => r.kind === k).length}</b><span>${esc(mailName(k))}</span></div>`).join('');
    $('mailRows').innerHTML = list.length ? list.slice(0, 500).map(r => `<tr><td>${esc(date(r.sent_at))}</td><td>${r.user_id ? `<button type="button" class="eg-person" data-mailperson="${esc(r.user_id)}">${esc(r.username || 'Sin usuario')}</button>` : '—'}</td><td>${esc(mailName(r.kind))}</td><td>${r.manual ? '<span class="tag ok">Lo enviaste tú</span>' : '<span class="tag">Automático</span>'}</td></tr>`).join('')
      : '<tr><td colspan="4" class="empty">No se envió ningún correo en este periodo.</td></tr>';
  }
  async function sendMail(user, kind) {
    const c = await connection();
    const res = await fetch(`${c.url}/functions/v1/engagement-email`, { method: 'POST', headers: { apikey: c.key, Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ admin_send: { user, kind } }) }).catch(() => null);
    const data = res ? await res.json().catch(() => ({})) : {};
    if (!res?.ok || !data.sent) throw new Error(data.error || 'No se pudo enviar. Comprueba tu conexión.');
  }
  // The «Correos» tab of a person's card: what she got and a button for each email.
  async function showPersonMail(box, id) {
    const pane = box.querySelector('[data-odpane="correos"]');
    let rows = [];
    try { rows = await rpc('admin_email_log', { p_user: id, p_days: 365 }) || []; }
    catch (error) { pane.innerHTML = `<div class="empty">${esc(error.message)}</div>`; return; }
    const last = k => rows.find(r => r.kind === k);
    const recent = rows[0] && Date.now() - Date.parse(rows[0].sent_at) < 864e5;
    pane.innerHTML = `<h3>Lo que ha recibido</h3>
      ${rows.length ? `<div class="list">${rows.map(r => `<div class="item"><div><b>${esc(mailName(r.kind))}</b><small>${esc(date(r.sent_at))} · ${r.manual ? 'lo enviaste tú' : 'automático'}</small></div></div>`).join('')}</div>` : '<div class="hint">Todavía no ha recibido ningún correo automático.</div>'}
      <h3 style="margin-top:14px">Enviarle uno ahora</h3>
      <div class="hint" style="margin-bottom:8px">Para que no lo marque como spam: no se puede repetir el mismo correo en 3 días ni enviar otro si recibió uno en las últimas 24 horas. Si se lo envías tú, el automático ya no le llega.</div>
      <div class="list">${Object.entries(MAIL_KINDS).map(([k, [name, when]]) => { const l = last(k), same = l && Date.now() - Date.parse(l.sent_at) < 3 * 864e5; return `<div class="item"><div><b>${esc(name)}</b><small>${esc(when)}${l ? ` Último: ${esc(date(l.sent_at))}.` : ''}</small></div><button type="button" data-mailsend="${k}" data-user="${esc(id)}" ${same || recent ? 'disabled' : ''}>${icon('send')} Enviar</button></div>`; }).join('')}</div>
      <div class="msg" data-mailmsg role="status"></div>`;
  }
  // Avisos en vivo (owner, 2026-12-03): table announcements, only admins write (RLS).
  let annRows = [];
  const miami = iso => MilaCore.miamiText(iso);
  // 📣 Who it reached, who read it and the poll answers, as small tiles (owner, 2026-12-05).
  function statsHtml(st, a) {
    if (!st) return '';
    const poll = MilaCore.announcementPoll(a.poll);
    const tile = (n, t, on) => `<div class="stat"${on ? ' style="border-color:#1f6b3a"' : ''}><b${on ? ' style="color:#4ade80"' : ''}>${n}</b><span>${t}</span></div>`;
    const tiles = [tile(st.reached, 'le pudo salir (aprox.)'), tile(st.reads, st.reads === 1 ? 'lo leyó' : 'lo leyeron'),
      ...(poll ? poll.options.map((o, i) => tile((st.choices || [])[i] || 0, esc(o), !i)) : [])];
    const names = (st.people || []).map(p => `${esc(p.username || 'Sin usuario')}${poll && poll.options[p.choice] ? ` (${esc(poll.options[p.choice])})` : ''}`);
    return `<div class="stats ann-stats">${tiles.join('')}</div>${names.length ? `<details class="ans"><summary>Ver quién lo leyó (${names.length})</summary><small>${names.join(', ')}</small></details>` : ''}`;
  }
  // The notice in small, as people see it (owner, 2026-12-05); a click opens the full preview.
  function miniHtml(a) {
    const poll = MilaCore.announcementPoll(a.poll);
    const links = [[a.link_url, a.link_label], [a.link2_url, a.link2_label]].filter(l => /^https:\/\/\S+$/.test(l[0] || ''));
    return `<button type="button" class="ann-mini" data-annpreview="${esc(a.id)}" title="Ver el aviso en grande">`
      + (/^https:\/\/\S+$/.test(a.image_url || '') ? `<img class="pic" src="${esc(a.image_url)}" alt="" referrerpolicy="no-referrer">` : '')
      + `<span class="lab">Aviso de Mila.Desk</span><b class="tt">${esc(a.title || 'Título del aviso')}</b>`
      + (a.expires_at ? `<span class="when">${esc(miami(a.expires_at))} (hora de Miami)</span>` : '')
      + `<span class="bd">${esc(a.body || 'Aquí va tu mensaje.')}</span>`
      + (poll ? `<span class="pl">${poll.q ? `<b>${esc(poll.q)}</b>` : ''}${poll.options.map((o, i) => `<i${i ? '' : ' class="on"'}>${esc(o)}</i>`).join('')}</span>` : '')
      + (links.length ? `<span class="pl">${links.map(([u, l], i) => `<i${i ? '' : ' class="on"'}>${esc(l || 'Abrir enlace')}</i>`).join('')}</span>` : '')
      + `</button>`;
  }
  // 💬 WhatsApp community button in everyone's Configuración (app_links, owner 2026-12-06). Empty hides it.
  async function loadWaLink() {
    try { $('waLink').value = (await request('app_links?select=url&key=eq.whatsapp_community'))[0]?.url || ''; } catch {}
  }
  $('waSave')?.addEventListener('click', async () => {
    const url = $('waLink').value.trim();
    if (url && !/^https:\/\/chat\.whatsapp\.com\/[A-Za-z0-9]{10,40}$/.test(url)) { $('waMsg').textContent = 'Pega un enlace de invitación de WhatsApp (https://chat.whatsapp.com/…).'; return; }
    try {
      await request('app_links?on_conflict=key', { method: 'POST', body: { key: 'whatsapp_community', url: url || null, updated_at: new Date().toISOString() }, prefer: 'resolution=merge-duplicates,return=minimal' });
      $('waMsg').textContent = url ? 'Guardado: todos lo ven en unos minutos.' : 'Guardado: el botón queda escondido.';
    } catch (error) { $('waMsg').textContent = error.message; }
  });
  // Notice types (owner, 2026-12-09): each one shows only its fields; hidden fields are not published.
  const ANN_KINDS = {
    clase: { show: ['img', 'zoom', 'community', 'when', 'class', 'poll'], title: 'Clase en vivo hoy a las 8 pm', label: 'Entrar a Zoom', label2: 'Unirme a la comunidad' },
    comunidad: { show: ['img', 'community', 'when'], title: 'Únete a la comunidad de WhatsApp', label2: 'Unirme a la comunidad' },
    novedad: { show: ['img', 'zoom', 'when'], title: 'Nuevo en Mila.Desk', label: 'Ver más' },
    recordatorio: { show: ['img', 'zoom', 'community', 'when', 'class'], title: 'Recordatorio: la clase empieza en 1 hora', label: 'Entrar a Zoom', label2: 'Unirme a la comunidad' },
    general: { show: ['img', 'zoom', 'community', 'when', 'class', 'poll'], title: 'Título del aviso' }
  };
  const AUDIENCES = { all: 'A todos', paying: 'Solo quien paga', trial: 'Solo en prueba o días gratis', free: 'Solo sin plan' };
  const annShown = id => !$(id).closest('[data-ann]')?.hidden;
  const annVal = id => annShown(id) ? $(id).value.trim() : '';
  function annKind() {
    const k = ANN_KINDS[$('annKind').value] || ANN_KINDS.general;
    document.querySelectorAll('#avisos [data-ann]').forEach(el => { el.hidden = !k.show.includes(el.dataset.ann); });
    $('annTitle').placeholder = `Título (por ejemplo: ${k.title})`;
    if (k.label && !$('annLinkLabel').value) $('annLinkLabel').value = k.label;
    if (k.label2 && !$('annLinkLabel2').value) $('annLinkLabel2').value = k.label2;
    annLive();
  }
  // Messages under the form: errors in red, so nothing fails without saying why (owner, 2026-12-09).
  function annSay(text, error = false) { $('annMsg').textContent = text; $('annMsg').classList.toggle('err', error); }
  // The form as a notice row (the same shape as the table), for the live preview and for publishing.
  function formAnn() {
    const poll = formPoll(), en = $('annEnOn').checked;
    return { title: $('annTitle').value.trim(), body: $('annBody').value.trim(), audience: $('annAudience').value,
      link_url: annVal('annLink'), link_label: annVal('annLinkLabel'), link2_url: annVal('annLink2'), link2_label: annVal('annLinkLabel2'),
      expires_at: MilaCore.miamiToIso(annVal('annUntil')), starts_at: MilaCore.miamiToIso(annVal('annStart')), remind_at: MilaCore.miamiToIso(annVal('annRemind')),
      poll: typeof poll === 'object' ? poll : null, pollError: typeof poll === 'string' ? poll : '', image_url: annVal('annImg'),
      title_en: en ? $('annTitleEn').value.trim() : '', body_en: en ? $('annBodyEn').value.trim() : '' };
  }
  function annLive() {
    try {
      const a = formAnn();
      $('annLive').innerHTML = miniHtml({ ...a, id: 'live' }) + (a.audience !== 'all' ? `<div class="hint">Le sale: ${esc(AUDIENCES[a.audience])}</div>` : '');
      $('annAudWarn').hidden = a.audience === 'all';
    } catch (error) { annSay(`No se pudo dibujar la vista previa: ${error.message}`, true); }
  }
  function annImage(url) {
    $('annImg').value = url || '';
    $('annImgThumb').hidden = !url; $('annImgRemove').hidden = !url;
    if (url) $('annImgThumb').src = url;
    annLive();
  }
  // The picture goes to the public bucket announcement-images (only admins upload; migration 20261210010000).
  async function uploadAnnImage(file) {
    if (!file) return;
    if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) { annSay('La imagen debe ser PNG, JPG, WEBP o GIF.', true); return; }
    if (file.size > 2 * 1024 * 1024) { annSay('La imagen pesa más de 2 MB. Usa una más liviana.', true); return; }
    annSay('Subiendo la imagen…');
    try {
      const c = await connection();
      const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${file.type.split('/')[1].replace('jpeg', 'jpg')}`;
      const response = await fetch(`${c.url}/storage/v1/object/announcement-images/${name}`, {
        method: 'POST', headers: { apikey: c.key, Authorization: `Bearer ${c.token}`, 'Content-Type': file.type }, body: file });
      if (!response.ok) throw new Error(response.status === 404 || response.status === 400 ? 'Falta activar en la base de datos las imágenes de avisos.' : `La nube respondió con un error (${response.status}).`);
      annImage(`${c.url}/storage/v1/object/public/announcement-images/${name}`);
      annSay('Imagen lista.');
    } catch (error) { annSay(`No se pudo subir la imagen: ${error.message}`, true); }
    finally { $('annImgFile').value = ''; }
  }
  function clearAnnForm() {
    for (const id of ['annTitle', 'annBody', 'annLink', 'annLinkLabel', 'annUntil', 'annStart', 'annRemind', 'annTitleEn', 'annBodyEn']) $(id).value = '';
    $('annPollOn').checked = false; $('annPoll').hidden = true; $('annEnOn').checked = false; $('annEn').hidden = true;
    $('annAudience').value = 'all'; annImage('');
    annKind();
  }
  // «Usar de nuevo» (owner, 2026-12-09): copies an old notice into the form, to change it and publish it as a new one.
  function reuseAnnouncement(a) {
    $('annKind').value = 'general'; annKind();
    $('annTitle').value = a.title || ''; $('annBody').value = a.body || ''; $('annAudience').value = a.audience || 'all';
    $('annLink').value = a.link_url || ''; $('annLinkLabel').value = a.link_label || '';
    $('annLink2').value = a.link2_url || ''; $('annLinkLabel2').value = a.link2_label || '';
    for (const id of ['annUntil', 'annStart', 'annRemind']) $(id).value = ''; // old times already passed
    const poll = MilaCore.announcementPoll(a.poll);
    $('annPollOn').checked = !!poll; $('annPoll').hidden = !poll;
    if (poll) { $('annPollQ').value = poll.q || ''; document.querySelectorAll('[data-annopt]').forEach((i, n) => { i.value = poll.options[n] || ''; }); }
    const en = !!(a.title_en && a.body_en);
    $('annEnOn').checked = en; $('annEn').hidden = !en; $('annTitleEn').value = a.title_en || ''; $('annBodyEn').value = a.body_en || '';
    annImage(a.image_url || '');
    $('annTitle').scrollIntoView({ behavior: 'smooth', block: 'center' });
    annSay('Copiado al formulario: cámbialo si quieres, pon las horas nuevas y publícalo como aviso nuevo.');
  }
  // Lost by accident in dc569b2: without it «Vista previa» and «Publicar aviso» did nothing (owner, 2026-12-09).
  function formPoll() {
    if (!$('annPollOn').checked || !annShown('annPollOn')) return null;
    const options = [...document.querySelectorAll('[data-annopt]')].map(i => i.value.trim()).filter(Boolean);
    return options.length < 2 ? 'La encuesta necesita al menos 2 respuestas.' : { q: $('annPollQ').value.trim(), options };
  }
  async function loadAnnouncements() {
    try {
      const rows = await request('announcements?select=*&order=sent_at.desc&limit=30');
      // 📣 Who it reached, who read it and who will attend (owner, 2026-12-05); missing before the migration.
      const stats = new Map((await rpc('admin_announcement_stats').catch(() => []) || []).map(x => [x.id, x]));
      const now = Date.now();
      annRows = rows;
      // The community link stays filled in with the last one used (owner, 2026-12-03).
      const last = rows.find(r => r.link2_url);
      if (last && !$('annLink2').value) { $('annLink2').value = last.link2_url; $('annLinkLabel2').value = last.link2_label || ''; }
      $('annList').innerHTML = rows.length ? rows.map(a => {
        const expired = a.expires_at && Date.parse(a.expires_at) <= now;
        const waiting = a.starts_at && Date.parse(a.starts_at) > now;
        const state = !a.active ? '<span class="tag">Apagado</span>' : expired ? '<span class="tag">Terminó</span>' : waiting ? '<span class="tag warn">Programado</span>' : '<span class="tag ok">Saliendo</span>';
        return `<div class="item ann-item">${miniHtml(a)}`
          + `<div class="ann-when">${state} <small>${a.starts_at ? 'Empieza ' + esc(miami(a.starts_at)) : 'Enviado ' + esc(miami(a.sent_at))}${a.remind_at ? ' · recordatorio ' + esc(miami(a.remind_at)) : ''}${a.expires_at ? ' · se cierra ' + esc(miami(a.expires_at)) : ''} (hora de Miami)</small></div>`
          + `<div class="ann-when">${a.audience && a.audience !== 'all' ? `<span class="tag warn">${esc(AUDIENCES[a.audience] || a.audience)}</span> ` : ''}${a.title_en && a.body_en ? '<span class="tag">Con inglés</span>' : ''}</div>`
          + `<div class="row ann-actions"><button type="button" data-annpreview="${esc(a.id)}">${icon('eye')} Ver</button><button type="button" data-annreuse="${esc(a.id)}">${icon('pencil')} Usar de nuevo</button><button type="button" data-annresend="${esc(a.id)}">${icon('repeat')} Enviar de nuevo</button>`
          + `<button type="button" data-anntoggle="${esc(a.id)}" data-on="${a.active ? 1 : 0}">${a.active ? 'Apagar' : 'Encender'}</button>`
          + `<button type="button" data-anndelete="${esc(a.id)}" title="Eliminar">${icon('trash-2')} Eliminar</button></div>`
          + `${statsHtml(stats.get(a.id), a)}</div>`;
      }).join('') : '<div class="empty">Todavía no hay avisos.</div>';
    } catch (error) { $('annList').innerHTML = `<div class="empty">${esc(error.status === 404 ? 'Falta crear en la base de datos la tabla de avisos.' : error.message)}</div>`; }
  }
  // Shows the notice exactly as people will see it (the same poster as on Creator Connections).
  function previewAnnouncement(a) {
    if (!globalThis.MilaNoticePoster) { annSay('No se pudo abrir la vista previa. Recarga la página.', true); return; }
    const ok = u => /^https:\/\/\S+$/.test(u || '') ? u : '';
    const link = ok(a.link_url), link2 = ok(a.link2_url);
    MilaNoticePoster.preview({ poll: MilaCore.announcementPoll(a.poll), until: a.expires_at || '', id: 'preview', title: a.title || 'Título del aviso', body: a.body || 'Aquí va tu mensaje.', link, linkLabel: link ? (a.link_label || '') : '', link2, link2Label: link2 ? (a.link2_label || '') : '', sent_at: '', image: ok(a.image_url) });
  }
  async function createAnnouncement() {
    const a = formAnn();
    if (!a.title || !a.body) return annSay('Escribe el título y el mensaje.', true);
    if (a.pollError) return annSay(a.pollError, true);
    if ($('annEnOn').checked && (!a.title_en || !a.body_en)) return annSay('Escribe el título y el mensaje en inglés, o quita la versión en inglés.', true);
    if ((a.link_url && !/^https:\/\/\S+$/.test(a.link_url)) || (a.link2_url && !/^https:\/\/\S+$/.test(a.link2_url))) return annSay('El enlace debe empezar con https:// y no llevar espacios.', true);
    if (annVal('annUntil') && (!a.expires_at || Date.parse(a.expires_at) <= Date.now())) return annSay('Esa fecha y hora de la clase (de Miami) ya pasó.', true);
    if (a.remind_at && a.expires_at && Date.parse(a.remind_at) >= Date.parse(a.expires_at)) return annSay('El recordatorio debe ser antes de la hora de la clase.', true);
    if (a.remind_at && a.starts_at && Date.parse(a.remind_at) <= Date.parse(a.starts_at)) return annSay('El recordatorio debe ser después de «Empieza a salir».', true);
    $('annCreate').disabled = true; annSay('Publicando…');
    try {
      await request('announcements', { method: 'POST', body: { title: a.title, body: a.body, link_url: a.link_url || null, link_label: a.link_url ? (a.link_label || null) : null,
        ...(a.link2_url ? { link2_url: a.link2_url, link2_label: a.link2_label || null } : {}), expires_at: a.expires_at,
        ...(a.starts_at ? { starts_at: a.starts_at } : {}), ...(a.remind_at ? { remind_at: a.remind_at } : {}), ...(a.poll ? { poll: a.poll } : {}),
        ...(a.audience !== 'all' ? { audience: a.audience } : {}), ...(a.image_url ? { image_url: a.image_url } : {}),
        ...(a.title_en && a.body_en ? { title_en: a.title_en, body_en: a.body_en } : {}) }, prefer: 'return=minimal' });
      const link2 = $('annLink2').value, label2 = $('annLinkLabel2').value; // the community link stays for the next notice
      clearAnnForm(); $('annLink2').value = link2; $('annLinkLabel2').value = label2; annLive();
      annSay(a.starts_at ? 'Programado: empieza a salir a la hora que pusiste.' : `Publicado. Le sale ${a.audience === 'all' ? 'a todos' : 'a «' + AUDIENCES[a.audience].toLowerCase() + '»'} en los próximos minutos.`);
      loadAnnouncements();
    } catch (error) { annSay(/audience|image_url|title_en/.test(error.message) ? 'Falta activar en la base de datos las mejoras de avisos.' : /poll/.test(error.message) ? 'Falta activar en la base de datos las encuestas.' : error.message, true); }
    finally { $('annCreate').disabled = false; }
  }
  async function loadErrors() {
    $('errMsg').textContent = '';
    try {
      const rows = await rpc('admin_client_errors', { p_days: Number($('errDays').value) || 7 });
      const all = Array.isArray(rows) ? rows : [];
      // «Marcar como solucionado» (owner, 2026-12-05): solved ones go to the end and don't count, unless
      // they happened again after being marked (last_at after resolved_at).
      const solved = r => r.resolved_at && Date.parse(r.last_at) <= Date.parse(r.resolved_at);
      const list = all.filter(r => !solved(r)), done = all.filter(solved);
      const people = new Set(list.flatMap(r => (r.users || []).map(u => u.user_id)));
      $('errBadge').hidden = !list.length; $('errBadge').textContent = list.length || '';
      $('errStats').innerHTML = [[list.length, 'tipos de error'], [list.reduce((a, r) => a + (r.total || 0), 0), 'veces'], [people.size, 'personas']]
        .map(([n, t]) => `<div class="stat"><b>${n}</b><span>${t}</span></div>`).join('');
      const card = (r, isDone) => `<div class="fb"${isDone ? ' style="opacity:.6"' : ''}><div class="fb-top"><div><span class="tag ${isDone ? 'ok' : 'warn'}">${esc(errPlace(r.place))}</span> <span class="tag">${r.total} ${r.total === 1 ? 'vez' : 'veces'} · ${r.people} ${r.people === 1 ? 'persona' : 'personas'}</span>${isDone ? ' <span class="tag ok">Solucionado</span>' : r.resolved_at ? ' <span class="tag warn">Volvió a pasar</span>' : ''}</div><div class="fb-meta">Última: ${esc(date(r.last_at))}</div></div>`
        + `<div class="fb-text">${esc(r.message)}</div>`
        + `<div class="fb-meta">${(r.versions || []).length ? 'Versión ' + esc(r.versions.join(', ')) + ' · ' : ''}${(r.users || []).map(u => `<a href="#" data-err-person="${esc(u.user_id)}">${esc(u.username || 'Sin usuario')}</a>`).join(', ')}</div>`
        + `<div class="row" style="margin-top:8px"><button type="button" class="small" data-err-resolve="${isDone ? '0' : '1'}" data-place="${esc(r.place)}" data-message="${esc(r.message)}">${isDone ? 'Quitar «solucionado»' : `${icon('check')} Marcar como solucionado`}</button></div></div>`;
      $('errList').innerHTML = (list.length ? list.map(r => card(r, false)).join('') : '<div class="empty">No hay errores sin solucionar en este periodo.</div>')
        + (done.length ? `<h3 style="margin-top:16px">Solucionados (${done.length})</h3>` + done.map(r => card(r, true)).join('') : '');
    } catch (error) {
      $('errList').innerHTML = '';
      $('errMsg').textContent = error.status === 404 ? 'Falta aplicar en la base de datos la función de errores.' : error.message;
    }
  }

  // ── Suggestions and bug reports (25.35.0) ───────────────────────────────────────
  const FEEDBACK_KINDS = { suggestion: 'Sugerencia', bug: 'Error' };
  const FEEDBACK_STATUS = { new: ['Nuevo', 'warn'], seen: ['Visto', ''], resolved: ['Resuelto', 'ok'] };
  let feedback = [];
  async function loadFeedback() {
    const msg = $('feedbackMsg');
    msg.textContent = '';
    try {
      const rows = await rpc('admin_feedback', { p_limit: 300 });
      feedback = Array.isArray(rows) ? rows : [];
      renderFeedback();
    } catch (error) {
      $('feedbackList').innerHTML = '<div class="empty">No se pudieron cargar los mensajes.</div>';
      msg.textContent = error.status === 404 ? 'Falta aplicar en la base de datos la función de sugerencias.' : error.message;
    }
  }
  function renderFeedback() {
    const fresh = feedback.filter(r => r.status === 'new').length;
    $('feedbackNewBadge').hidden = !fresh;
    $('feedbackNewBadge').textContent = fresh;
    $('feedbackStats').innerHTML = [
      [fresh, 'nuevos'],
      [feedback.filter(r => r.kind === 'suggestion').length, 'sugerencias'],
      [feedback.filter(r => r.kind === 'bug').length, 'errores'],
      [feedback.filter(r => r.status === 'resolved').length, 'resueltos']
    ].map(([n, t]) => `<div class="stat"><b>${n}</b><span>${t}</span></div>`).join('');
    const kind = $('feedbackKind').value, status = $('feedbackStatus').value;
    const list = feedback.filter(r => (!kind || r.kind === kind) && (!status || (status === 'open' ? r.status !== 'resolved' : r.status === status)));
    $('feedbackList').innerHTML = list.length ? list.map(r => {
      const [label, tone] = FEEDBACK_STATUS[r.status] || [r.status, ''];
      const subject = encodeURIComponent(r.kind === 'bug' ? 'Tu reporte en Mila.Desk' : 'Tu sugerencia para Mila.Desk');
      const tech = [r.app_version && `Versión ${r.app_version}`, r.browser].filter(Boolean).join(' · ') || 'Sin datos técnicos';
      const actions = [
        r.status !== 'seen' && r.status !== 'resolved' ? `<button type="button" data-fb="${esc(r.id)}" data-to="seen">Marcar visto</button>` : '',
        r.status !== 'resolved' ? `<button type="button" class="primary" data-fb="${esc(r.id)}" data-to="resolved">Resuelto</button>` : '',
        r.status !== 'new' ? `<button type="button" data-fb="${esc(r.id)}" data-to="new">Volver a nuevo</button>` : ''
      ].join('');
      return `<div class="fb${r.status === 'new' ? ' new' : ''}"><div class="fb-top"><div><span class="tag">${FEEDBACK_KINDS[r.kind] || esc(r.kind)}</span> <span class="tag ${tone}">${esc(label)}</span></div><div class="fb-meta">${esc(date(r.created_at))}</div></div>`
        + `<div class="fb-text">${esc(r.message)}</div>`
        + `<div class="fb-top"><div><div class="fb-who">${esc(r.username || 'Sin usuario')}<small>${esc(r.email || '')}</small></div><div class="fb-meta">${esc(tech)}</div></div>`
        + `<div class="actions">${r.email ? `<a href="mailto:${esc(r.email)}?subject=${subject}">Responder por correo</a>` : ''}${actions}</div></div></div>`;
    }).join('') : '<div class="empty">No hay mensajes con este filtro.</div>';
  }
  async function setFeedbackStatus(button) {
    button.disabled = true;
    try {
      await rpc('admin_set_feedback_status', { p_id: button.dataset.fb, p_status: button.dataset.to });
      const row = feedback.find(r => r.id === button.dataset.fb);
      if (row) row.status = button.dataset.to;
      renderFeedback();
    } catch (error) { $('feedbackMsg').textContent = error.message; button.disabled = false; }
  }

  // ── Media kits: link name change requests (the name is fixed; only an admin changes it) ──
  async function loadKits() {
    const box = $('kitList');
    $('kitMsg').textContent = '';
    try {
      const rows = await rpc('media_kit_slug_requests');
      const list = Array.isArray(rows) ? rows : [];
      $('kitBadge').hidden = !list.length; $('kitBadge').textContent = String(list.length);
      box.innerHTML = list.length ? list.map(r => `<div class="card" data-kit="${esc(r.user_id)}"><b>${esc(r.email || 'Sin correo')}</b>`
        + `<div>${esc(r.slug)} ${icon('arrow-right')} <b>${esc(r.requested_slug)}</b> · <span class="hint">${esc(date(r.requested_at))}</span></div>`
        + (r.taken ? `<div class="hint">${icon('triangle-alert')} Ese nombre ya lo usa otro media kit: no se puede aceptar.</div>` : '')
        + `<div class="actions" style="margin-top:10px"><button type="button" class="primary" data-kit-accept="1"${r.taken ? ' disabled' : ''}>Aceptar cambio</button><button type="button" class="danger" data-kit-accept="0">Rechazar</button></div></div>`).join('')
        : '<div class="empty">No hay solicitudes de cambio de nombre.</div>';
    } catch (error) { box.innerHTML = '<div class="empty">No se pudieron cargar las solicitudes.</div>'; $('kitMsg').textContent = error.message; }
  }
  async function reviewKit(button) {
    const card = button.closest('[data-kit]'), accept = button.dataset.kitAccept === '1';
    if (!card || !confirm(accept ? '¿Aceptar el cambio? El enlace anterior dejará de funcionar ahora mismo.' : '¿Rechazar la solicitud? El enlace se queda igual.')) return;
    card.querySelectorAll('button').forEach(b => { b.disabled = true; });
    try {
      const slug = await rpc('review_media_kit_slug', { p_user: card.dataset.kit, p_accept: accept });
      await loadKits();
      $('kitMsg').textContent = accept ? `Listo: el nuevo enlace es mila-desk.com/kit/?u=${slug}` : 'Solicitud rechazada.';
    } catch (error) { card.querySelectorAll('button').forEach(b => { b.disabled = false; }); $('kitMsg').textContent = /23505|duplicate/i.test(error.message) ? 'Ese nombre ya lo usa otro media kit.' : error.message; }
  }

  async function start() {
    try {
      const c = await connection();
      me = c.userId;
      const admin = await rpc('is_admin');
      if (admin !== true) throw new Error('Esta página es solo para administradores de Mila.Desk.');
      $('who').textContent = 'Solo tú ves esta página. Cada acción se comprueba también en la base de datos.';
      $('app').hidden = false; $('sectionsNav').hidden = false; document.body.classList.add('side-on');
      showSection(location.hash.slice(1));
      await Promise.all([loadOnline(), loadSignups(), loadAccess(), loadSamples(), loadTrusted(), loadKits(), loadFeedback(), loadEarnings(), loadAsk(), loadErrors(), loadMail(), loadAnnouncements(), loadWaLink()]);
      setInterval(() => { if (!document.hidden) loadOnline(); }, 60000);
    } catch (error) {
      $('who').textContent = '';
      $('locked').hidden = false;
      $('locked').textContent = error.message;
    }
  }

  $('askRefresh').addEventListener('click', loadAsk);
  $('askFilter').addEventListener('change', loadAsk);
  $('askFix').addEventListener('submit', saveFix);
  $('askFixCancel').addEventListener('click', () => { $('askFix').hidden = true; });
  $('askList').addEventListener('click', askListClick);
  $('askFixes').addEventListener('click', askListClick);
  $('errRefresh').addEventListener('click', loadErrors);
  $('errDays').addEventListener('change', loadErrors);
  $('errList').addEventListener('click', async e => {
    const r = e.target.closest('[data-err-resolve]'); if (!r) return;
    r.disabled = true;
    try { await rpc('admin_error_resolve', { p_place: r.dataset.place, p_message: r.dataset.message, p_resolved: r.dataset.errResolve === '1' }); await loadErrors(); }
    catch (error) { r.disabled = false; $('errMsg').textContent = error.status === 404 ? 'Falta activar en la base de datos «Marcar como solucionado».' : error.message; }
  });
  $('errList').addEventListener('click', e => { const a = e.target.closest('[data-err-person]'); if (!a) return; e.preventDefault(); if (people.some(p => p.user_id === a.dataset.errPerson)) openPerson(a.dataset.errPerson); else $('errMsg').textContent = 'Esa persona no sale en «En línea» (no ha abierto la extensión en estos días).'; });
  $('signupsRefresh').addEventListener('click', loadSignups);
  $('signupSearch').addEventListener('input', renderSignups);
  $('signupOnlyFree').addEventListener('change', renderSignups);
  $('signupStats').addEventListener('click', e => { const b = e.target.closest('[data-sview]'); if (b) { signupView = b.dataset.sview; renderSignups(); } });
  $('signupRows').addEventListener('click', e => { const u = e.target.closest('[data-unlink]'); if (u) return unlinkAmazon(u); const b = e.target.closest('[data-grant-email]'); if (b) grantFromSignups(b); });
  $('accessRefresh').addEventListener('click', loadAccess);
  $('grantSearch').addEventListener('input', renderGrants);
  $('mentoras').addEventListener('click', e => { if (!e.target.closest('summary')) mentorClick(e); });
  $('mentoras').addEventListener('change', e => { // «Para redes» codes give 10 days by default
    if (!e.target.matches('[data-msocial]')) return;
    const days = e.target.closest('[data-mentor-card]')?.querySelector('[data-mdays]'); if (days) days.value = e.target.checked ? 10 : 14;
  });
  $('mentorsRefresh').addEventListener('click', loadAccess);
  $('sectionsNav').addEventListener('click', e => { const a = e.target.closest('[data-sec]'); if (!a) return; e.preventDefault(); if (currentMentor) showMentor(''); showSection(a.dataset.sec); });
  $('grantBtn').addEventListener('click', grantAccess);
  $('grantWho').addEventListener('keydown', e => { if (e.key === 'Enter') grantAccess(); });
  $('codeCreate').addEventListener('click', createCode);
  $('codeCount').addEventListener('input', createLabel);
  $('codeCopyAll').addEventListener('click', async () => { try { await navigator.clipboard.writeText($('codeBatchList').value); $('accessMsg').textContent = 'Códigos copiados.'; } catch { $('codeBatchList').select(); } });
  $('codeCsv').addEventListener('click', downloadCsv);
  $('codePdf').addEventListener('click', () => printPdf(batch));
  $('accesos').addEventListener('click', e => { if (e.target.closest('#codeList,#grantList') && !e.target.closest('summary')) accessClick(e); });
  $('onlineRefresh').addEventListener('click', loadOnline);
  $('onlineStats').addEventListener('click', e => { const b = e.target.closest('[data-online]'); if (b) { onlineView = b.dataset.online; renderOnline(); } });
  $('earningsRefresh').addEventListener('click', async () => { for (const k in funnels) delete funnels[k]; await loadMentorPanel(); await loadEarnings(); });
  $('onlineCard').addEventListener('click', () => showSection('enlinea'));
  $('onlineSearch').addEventListener('input', renderOnline);
  $('onlinePlan').addEventListener('change', renderOnline);
  $('onlineList').addEventListener('click', e => {
    if (e.target.closest('[data-avatar]')) return;
    const p = e.target.closest('[data-person]'); if (!p) return;
    // A click on or right around the photo (its green ring, its edge) opens the storefront too (owner 2026-12-14).
    const av = p.querySelector('a.av[href]'), r = av?.getBoundingClientRect();
    if (r && e.clientX >= r.left - 8 && e.clientX <= r.right + 8 && e.clientY >= r.top - 8 && e.clientY <= r.bottom + 8) { window.open(av.href, '_blank', 'noopener'); return; }
    openPerson(p.dataset.person);
  });
  $('onlineList').addEventListener('keydown', e => { const p = e.target.closest('[data-person]'); if (p && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openPerson(p.dataset.person); } });
  $('onlineDetail').addEventListener('click', e => {
    if (e.target === $('onlineDetail') || e.target.closest('[data-odclose]')) { $('onlineDetail').hidden = true; return; }
    const send = e.target.closest('[data-mailsend]');
    if (send) {
      const box = $('onlineDetail'), msg = box.querySelector('[data-mailmsg]');
      if (!confirm(`¿Enviarle ahora «${mailName(send.dataset.mailsend)}»?`)) return;
      send.disabled = true; msg.textContent = 'Enviando…';
      sendMail(send.dataset.user, send.dataset.mailsend)
        .then(async () => { await showPersonMail(box, send.dataset.user); box.querySelector('[data-mailmsg]').textContent = 'Enviado.'; loadMail(); })
        .catch(error => { send.disabled = false; msg.textContent = error.message; });
      return;
    }
    const tab = e.target.closest('[data-odtab]'); if (!tab) return;
    const box = $('onlineDetail');
    for (const b of box.querySelectorAll('[data-odtab]')) b.classList.toggle('on', b === tab);
    for (const pane of box.querySelectorAll('[data-odpane]')) pane.hidden = pane.dataset.odpane !== tab.dataset.odtab;
    if (tab.dataset.odtab === 'usos') showUsos(box, tab.dataset.user);
    if (tab.dataset.odtab === 'correos') showPersonMail(box, tab.dataset.user);
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') $('onlineDetail').hidden = true; });
  $('ganancias').addEventListener('click', earningsClick);
  $('mailKind').innerHTML += Object.entries(MAIL_KINDS).map(([k, [n]]) => `<option value="${k}">${esc(n)}</option>`).join('');
  $('mailKinds').innerHTML = Object.values(MAIL_KINDS).map(([n, w]) => `<div class="item"><div><b>${esc(n)}</b><small>${esc(w)}</small></div></div>`).join('');
  for (const id of ['mailKind', 'mailSearch']) $(id).addEventListener('input', renderMail);
  $('mailDays').addEventListener('change', loadMail);
  $('mailRefresh').addEventListener('click', loadMail);
  $('mailRows').addEventListener('click', e => { const b = e.target.closest('[data-mailperson]'); if (b) openPerson(b.dataset.mailperson, 'correos'); });
  $('ganancias').addEventListener('mouseover', earningsHover);
  $('earningsCsv').addEventListener('click', downloadEarningsCsv);
  // Straight to Paddle's transaction list (owner, 2026-12-03).
  $('annCreate').addEventListener('click', createAnnouncement);
  // Reminder one hour before the class (the datetime-local value is Miami wall time: just subtract the hour).
  $('annHourBefore').addEventListener('click', () => {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec($('annUntil').value);
    if (!m) { annSay('Primero pon la fecha y hora de la clase.', true); return; }
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 1, +m[5]));
    $('annRemind').value = d.toISOString().slice(0, 16);
    annSay(''); annLive();
  });
  $('annPreview').addEventListener('click', () => { try { previewAnnouncement(formAnn()); } catch (error) { annSay(error.message, true); } });
  $('annLive').addEventListener('click', () => { try { previewAnnouncement(formAnn()); } catch (error) { annSay(error.message, true); } });
  $('annPollOn').addEventListener('change', () => { $('annPoll').hidden = !$('annPollOn').checked; annLive(); });
  $('annEnOn').addEventListener('change', () => { $('annEn').hidden = !$('annEnOn').checked; annLive(); });
  $('annKind').addEventListener('change', annKind);
  $('annClear').addEventListener('click', () => { clearAnnForm(); annSay(''); });
  $('annImgFile').addEventListener('change', () => uploadAnnImage($('annImgFile').files[0]));
  $('annImgRemove').addEventListener('click', () => annImage(''));
  // Live preview while writing (owner, 2026-12-09).
  $('avisos').addEventListener('input', e => { if (e.target.closest('.grid2 > div:first-child')) annLive(); });
  annKind();
  $('annRefresh').addEventListener('click', loadAnnouncements);
  $('annList').addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.annpreview) { const a = annRows.find(r => r.id === b.dataset.annpreview); if (a) previewAnnouncement(a); return; }
    if (b.dataset.annreuse) { const a = annRows.find(r => r.id === b.dataset.annreuse); if (a) reuseAnnouncement(a); return; }
    const id = b.dataset.annresend || b.dataset.anntoggle || b.dataset.anndelete; if (!id) return;
    if (b.dataset.anndelete && !confirm('¿Borrar este aviso? Ya no le saldrá a nadie.')) return;
    b.disabled = true;
    try {
      const path = `announcements?id=eq.${encodeURIComponent(id)}`;
      if (b.dataset.annresend) await request(path, { method: 'PATCH', body: { sent_at: new Date().toISOString(), active: true }, prefer: 'return=minimal' });
      else if (b.dataset.anntoggle) await request(path, { method: 'PATCH', body: { active: b.dataset.on !== '1' }, prefer: 'return=minimal' });
      else await request(path, { method: 'DELETE', prefer: 'return=minimal' });
      annSay(b.dataset.annresend ? 'Enviado de nuevo: le vuelve a salir a todos, también a quien ya lo cerró.' : '');
      loadAnnouncements();
    } catch (error) { annSay(error.message, true); b.disabled = false; }
  });
  $('paddleOpen').addEventListener('click', () => window.open('https://vendors.paddle.com/transactions-v2', '_blank', 'noopener'));
  $('samplesRefresh').addEventListener('click', loadSamples);
  $('sampleCards').addEventListener('click', e => { const b = e.target.closest('[data-review]'); if (b) review(b); });
  $('fillBtn').addEventListener('click', fillCategories);
  $('kitsRefresh').addEventListener('click', loadKits);
  $('kitList').addEventListener('click', e => { const b = e.target.closest('[data-kit-accept]'); if (b) reviewKit(b); });
  $('feedbackRefresh').addEventListener('click', loadFeedback);
  $('feedbackKind').addEventListener('change', renderFeedback);
  $('feedbackStatus').addEventListener('change', renderFeedback);
  $('feedbackList').addEventListener('click', e => { const b = e.target.closest('[data-fb]'); if (b) setFeedbackStatus(b); });
  start();
})();
