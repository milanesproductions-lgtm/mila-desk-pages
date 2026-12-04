// 📲 Publicar en redes, fase 1 (owner's go-ahead 2026-12-04, drawing approved: disenos/publicar.html).
// The video never leaves this browser. Texts: one for all accounts, or her own per account, with or without AI
// (ai-social). Each network gets «Copiar y abrir» (copy the final text, open its upload page) and «Ya lo publiqué».
// Accounts (network + @name, nothing secret) and the history go to her own rows: social_accounts / social_posts.
// Publishing and scheduling by itself waits for each network's approval (route B).
(function () {
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const NETS = MilaCore.SOCIAL_NETS;
  const IC = { instagram: ['ig', 'IG'], facebook: ['fb', 'f'], tiktok: ['tt', 'TT'], pinterest: ['pin', 'P'] };
  const ic = n => `<span class="ic ${IC[n][0]}">${IC[n][1]}</span>`;
  const REQ = {
    instagram: 'Para publicar solo, Instagram pedirá una cuenta de <b>creador o de empresa</b> (se cambia gratis).',
    facebook: 'Publica en tus <b>páginas</b> de Facebook (no en el perfil personal).',
    tiktok: 'Cualquier cuenta. TikTok <b>no</b> funciona con ManyChat.',
    pinterest: 'El pin lleva tu enlace del producto. Necesita una cuenta de empresa (se cambia gratis).'
  };
  // Route B (2026-12-04): TikTok and Pinterest first; Instagram and Facebook wait for Meta's business check.
  const CAN_CONNECT = { tiktok: true, pinterest: true };
  let conn = null, accounts = [], cur = '', post = null;
  const custom = {}, pinTitle = {}, done = {};

  async function connection() {
    if (conn) return conn;
    const r = await chrome.runtime.sendMessage({ type: 'MILA_ADMIN_CONNECTION' });
    if (!r?.ok) throw new Error(r?.error || 'Inicia sesión.');
    return (conn = r);
  }
  async function api(path, { method = 'GET', body, prefer } = {}) {
    const c = await connection();
    const res = await fetch(`${c.url}/rest/v1/${path}`, { method, headers: { apikey: c.key, Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json', ...(prefer ? { Prefer: prefer } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (res.status === 401) { conn = null; throw new Error('Tu sesión venció: recarga la página.'); }
    const data = res.status === 204 ? null : await res.json().catch(() => null);
    if (!res.ok) throw new Error(res.status === 404 ? 'Falta activar esta página en la base de datos.' : /duplicate|23505/.test(JSON.stringify(data)) ? 'Esa cuenta ya está anotada.' : (data?.message || 'No se pudo guardar.'));
    return data;
  }

  // ---------- Texts ----------
  const opts = () => ({ word: $('word').value, bio: $('bio').checked, disclose: $('disclose').checked, lang: $('lang').value });
  const textOf = a => MilaCore.socialText({ ...opts(), network: a.network, text: custom[a.id] ?? $('all').value });
  const handle = a => (a.network === 'facebook' || a.network === 'pinterest' ? '' : '@') + a.handle;

  function renderNets() {
    if (!accounts.length) {
      $('nets').innerHTML = '';
      $('netBox').innerHTML = '<div class="tip">Anota tus cuentas en <b>Mis cuentas</b> para ver y personalizar el texto de cada una.</div>';
      return;
    }
    if (!accounts.some(a => a.id === cur)) cur = accounts[0].id;
    $('nets').innerHTML = accounts.map(a => `<button type="button" class="net${a.id === cur ? ' on' : ''}" data-acc="${esc(a.id)}">${ic(a.network)}${esc(handle(a))}${custom[a.id] != null ? '<span class="own" title="Texto propio"></span>' : ''}</button>`).join('');
    const a = accounts.find(x => x.id === cur), net = NETS[a.network], own = custom[a.id] != null, final = textOf(a);
    const tip = a.network === 'tiktok' ? '<div class="tip warn">TikTok <b>no</b> funciona con ManyChat: ahí se usa «El enlace está en mi perfil».</div>'
      : net.manychat ? '<div class="tip">Si pones una palabra para ManyChat, aquí se agrega «Comenta PALABRA y te envío el enlace».</div>'
      : '<div class="tip">En Pinterest el pin lleva tu enlace del producto: pégalo en el campo «Enlace».</div>';
    $('netBox').innerHTML = `<div class="row"><b style="display:flex;gap:6px;align-items:center">${ic(a.network)}${esc(net.name)} · ${esc(handle(a))}</b>
      <div class="mode" style="margin-left:auto"><button type="button" data-m="0" class="${own ? '' : 'on'}">Igual que todas</button><button type="button" data-m="1" class="${own ? 'on' : ''}">Personalizar</button></div></div>
      ${own ? `<label class="f" for="own">Texto solo para esta cuenta</label><textarea id="own" rows="4" maxlength="4000">${esc(custom[a.id])}</textarea>` : ''}
      ${a.network === 'pinterest' ? `<label class="f" for="pinT">Título del pin <span class="count">hasta ${net.titleMax}</span></label><input type="text" id="pinT" maxlength="${net.titleMax}" value="${esc(pinTitle[a.id] || $('product').value)}">` : ''}
      <label class="f">Así sale en ${esc(net.name)} <span class="count${final.length > net.max ? ' over-limit' : ''}" id="cntFinal">${final.length} / ${net.max}</span></label>
      <div class="final" id="final">${esc(final) || '<span style="color:var(--tx3)">Todavía no hay texto.</span>'}</div>${tip}`;
  }
  // Only the preview changes while she types, so the field keeps the cursor.
  function refreshFinal() {
    const a = accounts.find(x => x.id === cur);
    if (a && $('final')) {
      const final = textOf(a), max = NETS[a.network].max;
      $('final').textContent = final; $('cntFinal').textContent = `${final.length} / ${max}`; $('cntFinal').classList.toggle('over-limit', final.length > max);
    }
    $('cntAll').textContent = `${$('all').value.length} letras`;
    renderPub();
  }

  // ---------- Publish ----------
  function renderPub() {
    if (!accounts.length) { $('pub').innerHTML = '<div class="empty">Primero anota tus cuentas en «Mis cuentas».</div>'; return; }
    $('pub').innerHTML = accounts.map(a => {
      const over = textOf(a).length > NETS[a.network].max, isDone = done[a.id];
      return `<div class="acc${isDone ? ' done' : ''}">${ic(a.network)}<span class="who"><b>${esc(handle(a))}</b><small>${isDone ? 'Publicado' : esc(NETS[a.network].name) + (custom[a.id] != null ? ' · texto propio' : '')}${over ? ' · <span class="over-limit">texto muy largo</span>' : ''}</small></span>
        <span class="acts"><button type="button" class="btn${isDone ? '' : ' pri'}" data-open="${esc(a.id)}">Copiar y abrir</button>${a.network === 'pinterest' ? `<button type="button" class="btn" data-pintitle="${esc(a.id)}">Copiar título</button>${$('link').value.trim() ? `<button type="button" class="btn" data-pinlink="1">Copiar enlace</button>` : ''}` : ''}<button type="button" class="btn" data-done="${esc(a.id)}">${isDone ? 'Desmarcar' : 'Ya lo publiqué'}</button></span></div>`;
    }).join('') + (Object.values(done).some(Boolean) ? '<button type="button" class="btn" id="fresh" style="margin-top:4px">Empezar otra publicación</button>' : '');
  }
  const copy = async text => { try { await navigator.clipboard.writeText(text); return true; } catch { return false; } };
  // The history row is made on the first «Ya lo publiqué» and updated after; texts are saved as they went out.
  async function saveDone() {
    const targets = accounts.map(a => ({ account: a.id, network: a.network, handle: a.handle, text: textOf(a), done_at: done[a.id] || null }));
    const body = { product: $('product').value.trim().slice(0, 300), link: $('link').value.trim().slice(0, 500), targets };
    if (post) await api(`social_posts?id=eq.${encodeURIComponent(post)}`, { method: 'PATCH', body: { ...body, updated_at: new Date().toISOString() }, prefer: 'return=minimal' });
    else post = (await api('social_posts', { method: 'POST', body, prefer: 'return=representation' }))?.[0]?.id || null;
  }
  $('pub').addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b) return;
    const msg = $('pubMsg'); msg.textContent = '';
    if (b.id === 'fresh') {
      post = null; for (const k of Object.keys(done)) delete done[k]; for (const k of Object.keys(custom)) delete custom[k];
      for (const id of ['all', 'note', 'product', 'link']) $(id).value = '';
      $('vid').hidden = true; $('vid').removeAttribute('src'); renderNets(); refreshFinal(); return;
    }
    const a = accounts.find(x => x.id === (b.dataset.open || b.dataset.done || b.dataset.pintitle));
    if (b.dataset.pinlink) { msg.textContent = await copy($('link').value.trim()) ? 'Enlace copiado.' : 'No se pudo copiar.'; return; }
    if (!a) return;
    if (b.dataset.pintitle) { msg.textContent = await copy(pinTitle[a.id] || $('product').value.trim()) ? 'Título copiado.' : 'No se pudo copiar.'; return; }
    if (b.dataset.open) {
      const text = textOf(a);
      if (!text.trim()) { msg.textContent = 'Escribe primero el texto.'; return; }
      const ok = await copy(text);
      window.open(NETS[a.network].upload, '_blank', 'noopener');
      msg.textContent = ok ? `Texto copiado. En ${NETS[a.network].name}: sube el video y pega el texto.` : 'No se pudo copiar: copia el texto de la vista previa.';
      return;
    }
    done[a.id] = done[a.id] ? null : new Date().toISOString();
    renderPub();
    try { await saveDone(); loadHistory(); } catch (error) { msg.textContent = error.message; }
  });

  // ---------- AI ----------
  $('ai').addEventListener('click', async () => {
    const product = $('product').value.trim();
    if (product.length < 3) { $('aiMsg').textContent = 'Escribe primero el producto.'; $('product').focus(); return; }
    $('ai').disabled = true; $('aiMsg').textContent = 'Escribiendo…';
    try {
      const c = await connection();
      const res = await fetch(`${c.url}/functions/v1/ai-social`, { method: 'POST', headers: { apikey: c.key, Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ product, note: $('note').value.trim(), lang: $('lang').value }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.texts) throw new Error(data.error || 'La IA no está disponible todavía.');
      const t = data.texts;
      $('all').value = t.general;
      for (const a of accounts) { if (t[a.network]) custom[a.id] = t[a.network]; if (a.network === 'pinterest' && t.pinterest_title) pinTitle[a.id] = t.pinterest_title; }
      $('aiMsg').textContent = `Listo (${data.used} de ${data.limit} hoy). Puedes cambiar cualquier texto.`;
      renderNets(); refreshFinal();
    } catch (error) { $('aiMsg').textContent = error.message; }
    finally { $('ai').disabled = false; }
  });

  // ---------- Text events ----------
  $('nets').addEventListener('click', e => { const b = e.target.closest('[data-acc]'); if (b) { cur = b.dataset.acc; renderNets(); } });
  $('netBox').addEventListener('click', e => {
    const b = e.target.closest('[data-m]'); if (!b) return;
    if (b.dataset.m === '1') custom[cur] = custom[cur] ?? $('all').value; else delete custom[cur];
    renderNets(); refreshFinal();
  });
  $('netBox').addEventListener('input', e => {
    if (e.target.id === 'own') custom[cur] = e.target.value;
    if (e.target.id === 'pinT') pinTitle[cur] = e.target.value;
    refreshFinal();
  });
  for (const id of ['all', 'word', 'link']) $(id).addEventListener('input', refreshFinal);
  for (const id of ['bio', 'disclose', 'lang']) $(id).addEventListener('change', refreshFinal);

  // ---------- Video (local only) ----------
  function pickVideo(f) {
    if (!f || !/^video\//.test(f.type)) return;
    const v = $('vid'); if (v.src) URL.revokeObjectURL(v.src);
    v.src = URL.createObjectURL(f); v.hidden = false;
    if (!$('product').value) $('product').placeholder = 'Escribe el producto de este video';
  }
  $('file').addEventListener('change', () => pickVideo($('file').files[0]));
  const drop = $('drop');
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); pickVideo(e.dataTransfer.files[0]); });

  // ---------- Accounts ----------
  function renderConn() {
    $('conn').innerHTML = Object.entries(NETS).map(([n, net]) => {
      const mine = accounts.filter(a => a.network === n);
      return `<div class="card"><h2>${ic(n)}${esc(net.name)}</h2><div class="req">${REQ[n]}</div>
        ${mine.map(a => `<div class="acc${a.connected_at ? ' done' : ''}"><div class="who"><b>${esc(handle(a))}</b><small>${a.connected_at ? 'Conectada: Mila.Desk puede publicar aquí' : 'Anotada'}</small></div><button type="button" class="btn" data-del="${esc(a.id)}">${a.connected_at ? 'Desconectar' : 'Quitar'}</button></div>`).join('')}
        ${CAN_CONNECT[n] ? `<button type="button" class="btn pri" data-connect="${n}" style="margin-top:4px">Conectar ${esc(net.name)}</button>` : '<div class="tip" style="margin-top:4px">Publicar sola en ' + esc(net.name) + ': <b>próximamente</b>. Por ahora usa «Copiar y abrir».</div>'}
        <form class="add" data-net="${n}"><input type="text" maxlength="60" placeholder="${n === 'facebook' ? 'Nombre de tu página' : n === 'pinterest' ? 'Tu usuario de Pinterest' : '@tuusuario'}" aria-label="Cuenta de ${esc(net.name)}"><button type="submit" class="btn">Agregar</button></form></div>`;
    }).join('') + '<div class="msg" id="connMsg" role="status"></div>';
  }
  $('conn').addEventListener('submit', async e => {
    e.preventDefault();
    const f = e.target, h = f.querySelector('input').value.trim().replace(/^@+/, '');
    if (!h) return;
    try { await api('social_accounts', { method: 'POST', body: { network: f.dataset.net, handle: h }, prefer: 'return=minimal' }); await loadAccounts(); }
    catch (error) { $('connMsg').textContent = error.message; }
  });
  $('conn').addEventListener('click', async e => {
    const net = e.target.closest('[data-connect]')?.dataset.connect;
    if (net) {
      $('connMsg').textContent = 'Abriendo ' + NETS[net].name + '…';
      try {
        const c = await connection();
        const res = await fetch(`${c.url}/functions/v1/social-connect`, { method: 'POST', headers: { apikey: c.key, Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'start', network: net }) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !/^https:\/\/www\.(tiktok|pinterest)\.com\//.test(data.url || '')) throw new Error(data.error || 'Conectar todavía no está disponible.');
        location.href = data.url;
      } catch (error) { $('connMsg').textContent = error.message; }
      return;
    }
    const id = e.target.closest('[data-del]')?.dataset.del; if (!id) return;
    try { await api(`social_accounts?id=eq.${encodeURIComponent(id)}`, { method: 'DELETE' }); delete custom[id]; delete done[id]; await loadAccounts(); }
    catch (error) { $('connMsg').textContent = error.message; }
  });
  async function loadAccounts() {
    try { accounts = await api('social_accounts?select=id,network,handle,connected_at&order=created_at') || []; }
    catch (error) { accounts = []; $('pubMsg').textContent = error.message; }
    renderConn(); renderNets(); refreshFinal();
  }

  // ---------- History ----------
  async function loadHistory() {
    try {
      const rows = await api('social_posts?select=id,product,targets,created_at&order=created_at.desc&limit=50') || [];
      $('histList').innerHTML = rows.length ? rows.map(p => `<div class="item"><div><b>${esc(p.product || 'Sin producto')}</b><small>${esc(new Date(p.created_at).toLocaleString('es', { dateStyle: 'medium', timeStyle: 'short' }))}</small>
        <div class="chips">${(p.targets || []).map(t => `<span class="chip ${t.done_at ? 'ok' : 'wait'}">${IC[t.network] ? ic(t.network) : ''}${esc((t.network === 'facebook' || t.network === 'pinterest' ? '' : '@') + t.handle)} · ${t.done_at ? 'publicado' : 'pendiente'}</span>`).join('')}</div></div>
        <div class="row"><button type="button" class="btn" data-hdel="${esc(p.id)}">Quitar</button></div></div>`).join('')
        : '<div class="empty">Aquí verás lo que publiques: en qué cuentas y cuándo.</div>';
    } catch (error) { $('histList').innerHTML = `<div class="empty">${esc(error.message)}</div>`; }
  }
  $('histList').addEventListener('click', async e => {
    const id = e.target.closest('[data-hdel]')?.dataset.hdel; if (!id) return;
    try { await api(`social_posts?id=eq.${encodeURIComponent(id)}`, { method: 'DELETE' }); if (post === id) post = null; loadHistory(); } catch {}
  });

  document.querySelector('.tabs').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x === b));
    document.querySelectorAll('.view').forEach(v => v.classList.toggle('on', v.id === b.dataset.view));
  });

  if (location.hash === '#cuentas') document.querySelector('[data-view=cuentas]').click();
  refreshFinal();
  loadAccounts();
  loadHistory();
})();
