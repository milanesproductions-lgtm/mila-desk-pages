// 📲 Return page of «Conectar» (2026-12-04): hands the network's one-time code to social-connect, which checks
// it belongs to this person and keeps the account's keys on the server. The code is removed from the address.
(async function () {
  const q = new URLSearchParams(location.search);
  const code = q.get('code') || '', state = q.get('state') || '', denied = q.get('error');
  history.replaceState(null, '', location.pathname);
  const show = (title, msg) => { document.getElementById('title').textContent = title; document.getElementById('msg').textContent = msg; };
  if (denied || !code) { show('No se conectó', 'No diste el permiso o la red no lo envió. Puedes volver a intentarlo desde «Mis cuentas».'); return; }
  try {
    const c = await chrome.runtime.sendMessage({ type: 'MILA_ADMIN_CONNECTION' });
    const res = await fetch(`${c.url}/functions/v1/social-connect`, { method: 'POST', headers: { apikey: c.key, Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'finish', code, state }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || 'No se pudo conectar. Inténtalo de nuevo.');
    show('¡Cuenta conectada!', `${data.network === 'tiktok' ? 'TikTok' : 'Pinterest'} · ${data.handle}. Ya puedes volver a Publicar en redes.`);
  } catch (error) { show('No se conectó', error.message); }
})();
