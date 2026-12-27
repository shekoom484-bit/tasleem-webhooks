const $ = (sel) => document.querySelector(sel);

let statusFilter = '';

const when = (ms) => {
  if (!ms) return '—';
  const diff = Math.round((ms - Date.now()) / 1000);
  if (diff <= 0) return 'الآن';
  if (diff < 60) return `بعد ${diff} ث`;
  return `بعد ${Math.round(diff / 60)} د`;
};

const escapeHtml = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const LABELS = { pending: 'في الانتظار', delivering: 'قيد الإرسال', delivered: 'تم', dead: 'ميتة' };

async function load() {
  const [stats, list] = await Promise.all([
    fetch('/api/stats').then((r) => r.json()),
    fetch(`/api/deliveries${statusFilter ? `?status=${statusFilter}` : ''}`).then((r) => r.json()),
  ]);

  $('#stats').innerHTML = `
    <div class="stat pending"><div class="muted small">في الانتظار</div><div class="n">${stats.pending}</div></div>
    <div class="stat delivered"><div class="muted small">تم تسليمها</div><div class="n">${stats.delivered}</div></div>
    <div class="stat dead"><div class="muted small">في طابور الأموات</div><div class="n">${stats.dead}</div></div>
    <div class="stat"><div class="muted small">وجهات مسجلة</div><div class="n">${stats.endpoints}</div></div>`;

  $('#rows').innerHTML = list.deliveries
    .map(
      (d) => `
      <tr>
        <td data-label="الحدث"><code>${escapeHtml(d.event_type)}</code></td>
        <td data-label="الوجهة">${escapeHtml(d.endpoint_name)}</td>
        <td data-label="الحالة"><span class="badge ${d.status}">${LABELS[d.status] || d.status}</span></td>
        <td data-label="المحاولات"><span dir="ltr">${d.attempts} / ${d.max_attempts}</span></td>
        <td data-label="المحاولة القادمة" class="muted">${d.status === 'pending' ? when(d.next_attempt_at) : '—'}</td>
        <td data-label="آخر خطأ">${d.last_error ? `<span class="err">${escapeHtml(d.last_error)}</span>` : '<span class="muted">—</span>'}</td>
        <td data-label="">${
          d.status === 'dead' || d.status === 'delivered'
            ? `<button class="ghost tiny" data-replay="${d.id}">أعد المحاولة</button>`
            : ''
        }</td>
      </tr>`
    )
    .join('');
}

document.addEventListener('click', async (event) => {
  const replay = event.target.closest('[data-replay]');
  if (replay) {
    await fetch(`/api/deliveries/${replay.dataset.replay}/replay`, { method: 'POST' });
    await load();
  }
  const chip = event.target.closest('.chip');
  if (chip) {
    statusFilter = chip.dataset.status;
    document.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === chip));
    await load();
  }
});

$('#publish').addEventListener('click', async () => {
  await fetch('/api/events', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'invoice.created', data: { invoice: `INV-2026-${Math.floor(Math.random() * 9000 + 1000)}`, total: 1250 } }),
  });
  await load();
});

await load();
setInterval(load, 2000);
