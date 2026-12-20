import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
const getEl = (s, r = document) => r.querySelector(s);
const getEls = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uuid = () => crypto.randomUUID();
const today = () => new Date().toLocaleDateString('sv-SE');

const TYPES = {
  diary: { label: 'ไดอารี่', icon: '📓', fields: ['title', 'date'] },
  album: { label: 'อัลบั้ม', icon: '🖼️', fields: ['title', 'date'] },
  book:  { label: 'หนังสือ', icon: '📖', fields: ['chapter'] },
  other: { label: 'อื่น ๆ', icon: '🗂️', fields: ['title', 'date', 'chapter'] },
};
const FIELD_LABEL = { title: 'หัวข้อหน้า', date: 'วันที่', chapter: 'บทที่' };
const COLORS = ['#6c8ebf', '#e57373', '#f6b26b', '#93c47d', '#8e7cc3', '#4dd0e1', '#f48fb1', '#795548', '#37474f', '#212121'];

const S = {
  user: null, started: false, loaded: false,
  notebooks: [], myShares: [], current: null, pages: [],
  editing: new Set(), collapsed: new Set(), selected: new Set(), lastRange: null,
};

const idb = (() => {
  let dbp;
  const open = () => dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open('notes-app', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction('kv', mode); const req = fn(t.objectStore('kv'));
      t.oncomplete = () => res(req?.result); t.onerror = () => rej(t.error);
    });
  };
  return {
    get: k => run('readonly', s => s.get(k)),
    set: (k, v) => run('readwrite', s => s.put(v, k)),
    del: k => run('readwrite', s => s.delete(k)),
  };
})();

function toast(msg) {
  const t = getEl('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 2800);
}
function openDialog(d) {
  return new Promise(res => {
    d.returnValue = ''; if (!d.open) d.showModal();
    d.addEventListener('close', () => res(d.returnValue), { once: true });
  });
}
const setSync = t => { getEl('#sync-status').textContent = t; };
function showView(name) { for (const v of ['auth', 'home', 'notebook']) getEl('#view-' + v).hidden = v !== name; }
function fmtDate(d, long = false) {
  if (!d) return '';
  return new Date(d + 'T00:00:00').toLocaleDateString('th-TH', long
    ? { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }
    : { day: 'numeric', month: 'short', year: 'numeric' });
}
function pageLabel(p) {
  const f = TYPES[S.current.type].fields;
  return [f.includes('chapter') && p.chapter ? 'บทที่ ' + p.chapter : '',
          f.includes('title') ? p.title : '',
          f.includes('date') ? fmtDate(p.page_date) : ''].filter(Boolean).join(' · ') || '(ไม่มีหัวข้อ)';
}
const roleOf = nb => {
  if (nb.owner_id === S.user.id) return 'owner';
  const s = S.myShares.find(x => x.notebook_id === nb.id && x.status === 'accepted');
  return s ? s.permission : null;
};
const canEdit = nb => ['owner', 'edit'].includes(roleOf(nb));
const shareOf = nb => S.myShares.find(x => x.notebook_id === nb.id);
const sortPages = () => S.pages.sort((a, b) => (a.position || 0) - (b.position || 0));
const cachePages = () => S.current &&
  idb.set('pages:' + S.current.id, S.pages.filter(p => !p._draft).map(({ _draft, ...p }) => p));
function coverStyle(nb) {
  return nb.cover_type === 'image' && nb.cover_image
    ? `background-image:url("${esc(nb.cover_image)}")`
    : `background-color:${esc(nb.cover_color || '#6c8ebf')}`;
}

const ALLOWED = new Set(['P','DIV','BR','B','STRONG','I','EM','U','S','SPAN','FONT','A','IMG','FIGURE','FIGCAPTION','UL','OL','LI','H1','H2','H3','BLOCKQUOTE','HR']);
const DANGEROUS = new Set(['SCRIPT','STYLE','IFRAME','OBJECT','EMBED','LINK','META']);
function sanitize(html) {
  const root = new DOMParser().parseFromString(`<div>${html || ''}</div>`, 'text/html').body.firstChild;
  (function walk(node) {
    for (const el of [...node.children]) {
      walk(el);
      if (!ALLOWED.has(el.tagName)) { DANGEROUS.has(el.tagName) ? el.remove() : el.replaceWith(...el.childNodes); continue; }
      for (const a of [...el.attributes]) {
        const n = a.name.toLowerCase(), v = a.value.trim();
        const ok = (n === 'href' && /^(https?:|mailto:)/i.test(v))
          || (n === 'src' && /^(https:|data:image\/)/i.test(v))
          || (n === 'style' && /^[\s\w\-:;#(),.%]*$/.test(v) && !/url|expression/i.test(v))
          || (n === 'color' && /^#?\w+$/.test(v))
          || ['alt', 'target', 'rel'].includes(n);
        if (!ok) el.removeAttribute(a.name);
      }
      if (el.tagName === 'A') { el.target = '_blank'; el.rel = 'noopener noreferrer'; }
    }
  })(root);
  return root.innerHTML;
}

async function compressImage(file, max = 1600, q = 0.82) {
  const img = await new Promise((res, rej) => {
    const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(file);
  });
  const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
  const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
  x.drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(img.src);
  const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', q));
  return blob && blob.size < file.size ? blob : file;
}
async function uploadImage(file, compress, sub = 'img') {
  if (!navigator.onLine) throw new Error('ต้องเชื่อมต่ออินเทอร์เน็ตเพื่ออัปโหลดรูป');
  let blob = file;
  if (compress && !/gif|svg/.test(file.type)) blob = await compressImage(file);
  const ext = blob === file ? ((file.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg') : 'jpg';
  const path = `${S.user.id}/${sub}/${uuid()}.${ext}`;
  const { error } = await sb.storage.from('images').upload(path, blob, { contentType: blob.type || file.type, cacheControl: '31536000' });
  if (error) throw error;
  return sb.storage.from('images').getPublicUrl(path).data.publicUrl;
}

async function copyRich(html, text) {
  try {
    await navigator.clipboard.write([new ClipboardItem({
      'text/html': new Blob([html], { type: 'text/html' }),
      'text/plain': new Blob([text], { type: 'text/plain' }),
    })]);
  } catch { await navigator.clipboard.writeText(text); }
}
function htmlToText(html) {
  const d = document.createElement('div');
  d.style.cssText = 'position:fixed;left:-9999px;top:0;white-space:pre-wrap';
  d.innerHTML = html; document.body.append(d);
  const t = d.innerText.trim(); d.remove(); return t;
}

async function startApp() {
  S.notebooks = (await idb.get('nbs:' + S.user.id)) || [];
  S.myShares = (await idb.get('shares:' + S.user.id)) || [];
  showView('home'); renderHome(); updateBadge(); route();
  await flushOutbox();
  await refreshAll();
  subscribeRealtime();
}

async function refreshAll() {
  if (!S.user) return;
  if (!navigator.onLine) { setSync('ออฟไลน์ (ใช้ข้อมูลในเครื่อง)'); return; }
  setSync('กำลังซิงค์…');
  const [nb, sh] = await Promise.all([
    sb.from('notebooks').select('*').order('updated_at', { ascending: false }),
    sb.from('shares').select('*').eq('recipient_id', S.user.id),
  ]);
  if (nb.error || sh.error) { setSync('ซิงค์ไม่สำเร็จ'); return; }
  S.notebooks = nb.data; S.myShares = sh.data; S.loaded = true;
  await idb.set('nbs:' + S.user.id, S.notebooks);
  await idb.set('shares:' + S.user.id, S.myShares);
  renderHome(); updateBadge();
  if (S.current) {
    const cur = S.notebooks.find(n => n.id === S.current.id);
    if (!cur) { toast('บันทึกนี้ถูกลบหรือยกเลิกการแชร์แล้ว'); location.hash = '#/'; }
    else { S.current = cur; renderNotebookHeader(); loadPages(); }
  } else if (location.hash.startsWith('#/nb/')) route();
  cacheAllPages();
  setSync('ซิงค์แล้ว ✓');
}

async function cacheAllPages() {
  const ids = S.notebooks.map(n => n.id); if (!ids.length) return;
  const { data } = await sb.from('pages').select('*').in('notebook_id', ids).order('position');
  if (!data) return;
  const by = {}; for (const p of data) (by[p.notebook_id] ||= []).push(p);
  for (const id of ids) if (id !== S.current?.id) await idb.set('pages:' + id, by[id] || []);
}

async function pushPage(row) {
  if (navigator.onLine) {
    const { error } = await sb.from('pages').upsert(row);
    if (!error) return 'ok';
    if (error.code) { toast('บันทึกไม่สำเร็จ: ' + error.message); return 'error'; }
  }
  const ob = (await idb.get('outbox')) || [];
  const i = ob.findIndex(x => x.id === row.id); i >= 0 ? ob[i] = row : ob.push(row);
  await idb.set('outbox', ob); return 'queued';
}
async function flushOutbox() {
  if (!navigator.onLine) return;
  const ob = (await idb.get('outbox')) || []; if (!ob.length) return;
  const rest = [];
  for (const row of ob) { const { error } = await sb.from('pages').upsert(row); if (error && !error.code) rest.push(row); }
  await idb.set('outbox', rest);
  if (ob.length > rest.length) toast(`ซิงค์ ${ob.length - rest.length} หน้าที่บันทึกตอนออฟไลน์แล้ว`);
}

let channel, refreshTimer;
const debounceRefresh = () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(refreshAll, 400); };
function subscribeRealtime() {
  channel?.unsubscribe();
  channel = sb.channel('sync-' + S.user.id)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'shares', filter: `recipient_id=eq.${S.user.id}` }, p => {
      if (p.eventType === 'INSERT' && p.new.status === 'pending') notifyInvite(p.new);
      debounceRefresh();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'notebooks' }, debounceRefresh)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'pages' }, onPageChange)
    .subscribe(st => { if (st === 'SUBSCRIBED') setSync('ซิงค์อัตโนมัติ ✓'); });
}
async function onPageChange({ eventType, new: n, old: o }) {
  if (eventType === 'DELETE') {
    if (S.pages.some(p => p.id === o.id) && !S.editing.has(o.id)) {
      S.pages = S.pages.filter(p => p.id !== o.id); renderPages(); cachePages();
    }
    return;
  }
  const list = (await idb.get('pages:' + n.notebook_id)) || [];
  const i = list.findIndex(p => p.id === n.id); i >= 0 ? list[i] = n : list.push(n);
  await idb.set('pages:' + n.notebook_id, list);
  if (S.current?.id === n.notebook_id) {
    if (S.editing.has(n.id)) { toast('มีผู้อื่นแก้ไขหน้านี้ — ถ้าคุณกดบันทึก จะทับฉบับของเขา'); return; }
    const j = S.pages.findIndex(p => p.id === n.id); j >= 0 ? S.pages[j] = n : S.pages.push(n);
    sortPages(); renderPages();
  }
}
async function notifyInvite(s) {
  toast(`📩 มีคำเชิญแชร์ "${s.notebook_title}"`);
  if ('Notification' in window && Notification.permission === 'granted') {
    const reg = await navigator.serviceWorker?.getRegistration();
    reg?.showNotification('มีคำเชิญแชร์บันทึก', {
      body: `"${s.notebook_title}" — แตะเพื่อดูและกดยอมรับ`, icon: 'icon-192.png',
      tag: 'invite-' + s.id, data: { url: './#/invites' },
    });
  }
}

function route() {
  if (!S.user) return;
  const m = location.hash.match(/^#\/nb\/([\w-]+)/);
  if (m) return openNotebook(m[1]);
  S.current = null; showView('home'); renderHome();
  if (location.hash === '#/invites') { history.replaceState(null, '', '#/'); invitesDialog(); }
}

function renderHome() {
  getEl('#cover-grid').innerHTML =
    `<button class="cover new" id="btn-new-nb"><span>＋</span><small>สร้างบันทึกใหม่</small></button>` +
    S.notebooks.map(nb => `<a class="cover" href="#/nb/${nb.id}" style='${coverStyle(nb)}'>
      <span class="cover-type" title="${TYPES[nb.type].label}">${TYPES[nb.type].icon}</span>
      ${nb.owner_id !== S.user.id ? '<span class="cover-shared" title="แชร์มาจากผู้อื่น">👥</span>' : ''}
      <span class="cover-title">${esc(nb.title)}</span></a>`).join('');
  getEl('#btn-new-nb').onclick = () => editNotebookDialog(null);
}
function updateBadge() {
  const n = S.myShares.filter(s => s.status === 'pending').length;
  const b = getEl('#invite-badge'); b.hidden = !n; b.textContent = n;
}

async function editNotebookDialog(nb) {
  const d = getEl('#dlg-nb'), f = getEl('form', d), E = f.elements; f.reset();
  getEl('#dlg-nb-h').textContent = nb ? 'แก้ไขปก / ข้อมูลบันทึก' : 'สร้างบันทึกใหม่';
  let coverImage = nb?.cover_image || null, pendingFile = null;
  if (nb) {
    E.type.value = nb.type; E.title.value = nb.title;
    E.cover_type.value = nb.cover_type; E.cover_color.value = nb.cover_color || '#6c8ebf';
  }
  const preview = () => {
    const p = getEl('#cover-preview'), src = pendingFile ? URL.createObjectURL(pendingFile) : coverImage;
    p.style.backgroundColor = E.cover_color.value;
    p.style.backgroundImage = E.cover_type.value === 'image' && src ? `url("${src}")` : 'none';
    p.textContent = E.title.value || 'ชื่อบันทึก';
  };
  getEl('#swatches').innerHTML = COLORS.map(c => `<button type="button" style="background:${c}" data-c="${c}"></button>`).join('');
  getEl('#swatches').onclick = e => {
    const c = e.target.dataset.c; if (!c) return;
    E.cover_color.value = c; E.cover_type.value = 'color'; preview();
  };
  f.oninput = preview;
  E.cover_file.onchange = () => { pendingFile = E.cover_file.files[0] || null; if (pendingFile) E.cover_type.value = 'image'; preview(); };
  preview();
  if (await openDialog(d) !== 'ok') return;
  try {
    if (E.cover_type.value === 'image' && pendingFile) coverImage = await uploadImage(pendingFile, true, 'covers');
    const row = {
      type: E.type.value, title: E.title.value.trim(),
      cover_type: E.cover_type.value === 'image' && coverImage ? 'image' : 'color',
      cover_color: E.cover_color.value, cover_image: coverImage,
    };
    if (nb) {
      const { error } = await sb.from('notebooks').update(row).eq('id', nb.id); if (error) throw error;
    } else {
      const { data, error } = await sb.from('notebooks').insert(row).select().single(); if (error) throw error;
      S.notebooks.unshift(data); location.hash = '#/nb/' + data.id;
    }
    await refreshAll();
  } catch (e) { toast('ผิดพลาด: ' + e.message); }
}

async function openNotebook(id) {
  const nb = S.notebooks.find(n => n.id === id);
  if (!nb) { if (S.loaded) { toast('ไม่พบบันทึกนี้'); location.hash = '#/'; } return; }
  if (S.current?.id !== id) {
    S.editing.clear(); S.collapsed.clear(); S.selected.clear(); getEl('#pages').innerHTML = '';
    S.pages = (await idb.get('pages:' + id)) || []; sortPages();
  }
  S.current = nb;
  showView('notebook'); renderNotebookHeader(); renderPages(); window.scrollTo(0, 0);
  loadPages();
}
async function loadPages() {
  if (!navigator.onLine || !S.current) return;
  const id = S.current.id;
  const { data, error } = await sb.from('pages').select('*').eq('notebook_id', id).order('position');
  if (error || S.current?.id !== id) return;
  const map = new Map(data.map(p => [p.id, p]));
  ((await idb.get('outbox')) || []).filter(r => r.notebook_id === id).forEach(r => map.set(r.id, { ...map.get(r.id), ...r }));
  S.pages = [...map.values(), ...S.pages.filter(p => p._draft)]; sortPages();
  await cachePages(); renderPages();
}
function renderNotebookHeader() {
  const nb = S.current, role = roleOf(nb), sh = shareOf(nb);
  getEl('#nb-title').textContent = `${TYPES[nb.type].icon} ${nb.title}`;
  getEl('#nb-role').textContent = role === 'owner' ? '' : role === 'edit' ? '👥 แชร์มา · แก้ไขได้' : '👥 แชร์มา · อ่านอย่างเดียว';
  getEl('#act-cover').hidden = getEl('#act-share').hidden = role !== 'owner';
  getEl('#act-clone').hidden = role === 'owner' || !sh?.allow_copy;
  getEl('#act-delete').textContent = role === 'owner' ? '🗑 ลบบันทึก' : '🚪 ออกจากการแชร์';
  getEl('#fab-add').hidden = !canEdit(nb);
}

function toolbarHtml() {
  return `<div class="toolbar">
    <select class="tb-scope" title="ใช้รูปแบบกับ"><option value="sel">เฉพาะที่เลือก</option><option value="all">ทั้งหน้า</option></select>
    <button type="button" class="tb-bold" title="ตัวหนา"><b>B</b></button>
    <label class="tb-colorwrap" title="สีตัวอักษร">A<input type="color" class="tb-color" value="#d32f2f"></label>
    <button type="button" class="tb-link">🔗 ลิงก์</button>
    <button type="button" class="tb-img">🖼️ รูป</button>
  </div>`;
}
function pageEl(p) {
  const nb = S.current, editing = S.editing.has(p.id), fields = TYPES[nb.type].fields;
  const el = document.createElement('article');
  el.className = 'page' + (S.collapsed.has(p.id) ? ' collapsed' : '') + (editing ? ' editing' : '');
  el.dataset.id = p.id;
  const metaView = fields.map(f => {
    const v = f === 'date' ? fmtDate(p.page_date) : f === 'chapter' ? (p.chapter ? 'บทที่ ' + p.chapter : '') : p.title;
    return v ? `<span class="meta-${f}">${esc(v)}</span>` : '';
  }).join('') || '<span class="muted">(ไม่มีหัวข้อ)</span>';
  const metaEdit = fields.map(f => `<label class="fld"><span>${FIELD_LABEL[f]}</span>${f === 'date'
    ? `<input type="date" data-f="page_date" value="${esc(p.page_date || '')}">`
    : `<input data-f="${f}" value="${esc(p[f] || '')}" placeholder="${FIELD_LABEL[f]}">`}</label>`).join('');
  const btns = !canEdit(nb) ? '' : editing
    ? `<button type="button" class="primary save">💾 บันทึก</button><button type="button" class="cancel">ยกเลิก</button>`
    : `<button type="button" class="edit">✏️ แก้ไข</button><button type="button" class="icon del" title="ลบหน้า">🗑</button>`;
  el.innerHTML = `
    <header class="page-head">
      ${p._draft ? '' : `<input type="checkbox" class="sel" ${S.selected.has(p.id) ? 'checked' : ''} title="เลือกหน้านี้">`}
      <button type="button" class="icon toggle" title="ซ่อน/แสดงเนื้อหา">${S.collapsed.has(p.id) ? '▸' : '▾'}</button>
      <div class="meta">${editing ? metaEdit : metaView}</div>
      <div class="page-btns">${btns}</div>
    </header>
    ${editing ? toolbarHtml() : ''}
    <div class="content ${editing ? 'editable' : 'note'}" ${editing ? 'contenteditable="true"' : ''} data-ph="เริ่มเขียน…">${sanitize(p.content)}</div>`;
  return el;
}
function renderPages() {
  const wrap = getEl('#pages');
  if (!S.pages.length) {
    wrap.innerHTML = `<p class="empty">ยังไม่มีหน้า${canEdit(S.current) ? ' — กดปุ่ม + เพื่อเพิ่มหน้าแรก' : ''}</p>`;
    return updateSelectAll();
  }
  const existing = new Map(getEls('.page', wrap).map(el => [el.dataset.id, el]));
  const frag = document.createDocumentFragment();
  for (const p of S.pages) {
    const old = existing.get(p.id);
    frag.append(old && S.editing.has(p.id) ? old : pageEl(p));
  }
  wrap.replaceChildren(frag); updateSelectAll();
}
function replaceCard(id) {
  const p = S.pages.find(x => x.id === id), old = getEl(`.page[data-id="${id}"]`);
  if (p && old) old.replaceWith(pageEl(p));
}
function updateSelectAll() {
  const saved = S.pages.filter(p => !p._draft);
  getEl('#act-selall').checked = saved.length > 0 && saved.every(p => S.selected.has(p.id));
}
function placeCaretEnd(ed) {
  ed.focus(); const r = document.createRange(); r.selectNodeContents(ed); r.collapse(false);
  const s = getSelection(); s.removeAllRanges(); s.addRange(r);
}

function addPage() {
  const nb = S.current; if (!canEdit(nb)) return;
  const pos = Math.max(0, ...S.pages.map(p => p.position || 0)) + 1;
  const hasCh = TYPES[nb.type].fields.includes('chapter');
  const p = {
    id: uuid(), notebook_id: nb.id, position: pos, title: '', content: '', _draft: true,
    chapter: hasCh ? String(S.pages.filter(x => x.chapter).length + 1) : '',
    page_date: nb.type === 'book' ? null : today(),
  };
  S.pages.push(p); S.editing.add(p.id); renderPages();
  const el = getEl(`.page[data-id="${p.id}"]`);
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  getEl('.content', el).focus();
}
function startEdit(id) {
  S.editing.add(id); S.collapsed.delete(id); replaceCard(id);
  placeCaretEnd(getEl(`.page[data-id="${id}"] .content`));
}
function cancelEdit(p) {
  if (p._draft) S.pages = S.pages.filter(x => x.id !== p.id);
  S.editing.delete(p.id); renderPages();
}
async function savePage(el, p) {
  const row = {
    id: p.id, notebook_id: S.current.id, position: p.position,
    title: p.title || '', page_date: p.page_date || null, chapter: p.chapter || '',
  };
  getEls('[data-f]', el).forEach(i => { row[i.dataset.f] = i.value || (i.dataset.f === 'page_date' ? null : ''); });
  row.content = sanitize(getEl('.content', el).innerHTML);
  row.updated_at = new Date().toISOString();
  Object.assign(p, row); delete p._draft;
  S.editing.delete(p.id); replaceCard(p.id);
  await cachePages();
  const r = await pushPage(row);
  if (r === 'ok') toast('บันทึกแล้ว ✓');
  else if (r === 'queued') toast('บันทึกในเครื่องแล้ว — จะซิงค์เมื่อออนไลน์');
}
async function deletePage(p) {
  if (!confirm(`ลบหน้า "${pageLabel(p)}" ?`)) return;
  S.pages = S.pages.filter(x => x.id !== p.id); S.editing.delete(p.id); S.selected.delete(p.id);
  renderPages(); await cachePages();
  const ob = (await idb.get('outbox')) || []; await idb.set('outbox', ob.filter(r => r.id !== p.id));
  const { error } = await sb.from('pages').delete().eq('id', p.id);
  toast(error ? 'ลบไม่สำเร็จ: ' + error.message : 'ลบหน้าแล้ว');
}

document.addEventListener('selectionchange', () => {
  const sel = getSelection(); if (!sel.rangeCount) return;
  const r = sel.getRangeAt(0), n = r.commonAncestorContainer;
  const host = n.nodeType === 1 ? n : n.parentElement;
  const ed = host && host.closest('.content.editable');
  if (ed) S.lastRange = { ed, range: r.cloneRange() };
});
function focusEditor(ed, all = false) {
  ed.focus();
  let r;
  if (all) { r = document.createRange(); r.selectNodeContents(ed); }
  else if (S.lastRange?.ed === ed && ed.contains(S.lastRange.range.startContainer)) r = S.lastRange.range;
  else { r = document.createRange(); r.selectNodeContents(ed); r.collapse(false); }
  const s = getSelection(); s.removeAllRanges(); s.addRange(r);
}
function fmt(el, cmd, val) {
  const ed = getEl('.content.editable', el), all = getEl('.tb-scope', el).value === 'all';
  focusEditor(ed, all);
  document.execCommand('styleWithCSS', false, cmd === 'foreColor');
  document.execCommand(cmd, false, val);
  if (all) getSelection().collapseToEnd();
}
async function insertLink(el) {
  const ed = getEl('.content.editable', el);
  const saved = S.lastRange?.ed === ed ? S.lastRange.range.cloneRange() : null;
  const d = getEl('#dlg-link'), f = getEl('form', d), E = f.elements; f.reset();
  E.text.value = saved && !saved.collapsed ? saved.toString() : '';
  if (await openDialog(d) !== 'ok') return;
  let url = E.url.value.trim(); if (!/^(https?:|mailto:)/i.test(url)) url = 'https://' + url;
  const text = E.text.value.trim() || url;
  S.lastRange = saved ? { ed, range: saved } : null;
  focusEditor(ed);
  document.execCommand('insertHTML', false, `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>&nbsp;`);
}
function placeBlocks(ed, range, html) {
  const tpl = document.createElement('template'); tpl.innerHTML = html + '<p><br></p>';
  const after = tpl.content.lastChild;
  let anchor = null, atStart = false;
  if (range && ed.contains(range.startContainer)) {
    if (range.startContainer === ed) { anchor = ed.childNodes[range.startOffset - 1] || null; atStart = !anchor && ed.childNodes.length > 0; }
    else { let n = range.startContainer; while (n.parentNode !== ed) n = n.parentNode; anchor = n; }
  }
  if (anchor) anchor.after(tpl.content); else if (atStart) ed.prepend(tpl.content); else ed.append(tpl.content);
  ed.focus();
  const r = document.createRange(); r.setStart(after, 0); r.collapse(true);
  const s = getSelection(); s.removeAllRanges(); s.addRange(r);
}
async function insertImage(el) {
  const ed = getEl('.content.editable', el);
  const saved = S.lastRange?.ed === ed ? S.lastRange.range.cloneRange() : null;
  const d = getEl('#dlg-img'), f = getEl('form', d), E = f.elements; f.reset(); getEl('#img-info').textContent = '';
  E.file.onchange = () => {
    const fs = [...E.file.files], total = fs.reduce((s, x) => s + x.size, 0);
    getEl('#img-info').textContent = fs.length ? `${fs.length} รูป · ต้นฉบับรวม ${(total / 1048576).toFixed(1)} MB` : '';
  };
  if (await openDialog(d) !== 'ok') return;
  const files = [...E.file.files]; if (!files.length) return;
  const compress = E.quality.value === 'compressed', caption = E.caption.value.trim();
  toast('กำลังอัปโหลดรูป…');
  try {
    const urls = []; for (const file of files) urls.push(await uploadImage(file, compress));
    placeBlocks(ed, saved, urls.map(u => `<figure><img src="${esc(u)}" alt=""><figcaption>${esc(caption)}</figcaption></figure>`).join(''));
    toast('เพิ่มรูปแล้ว');
  } catch (e) { toast('อัปโหลดไม่สำเร็จ: ' + e.message); }
}

async function pickPages(title, okText, extra = '') {
  const d = getEl('#dlg-pick'); getEl('#pick-h').textContent = title; getEl('#pick-ok').textContent = okText;
  getEl('#pick-extra').innerHTML = extra;
  const saved = S.pages.filter(p => !p._draft);
  const pre = S.selected.size ? S.selected : new Set(saved.map(p => p.id));
  getEl('#pick-list').innerHTML = saved.map((p, i) =>
    `<label class="chk"><input type="checkbox" value="${p.id}" ${pre.has(p.id) ? 'checked' : ''}> ${i + 1}. ${esc(pageLabel(p))}</label>`
  ).join('') || '<p class="muted">ยังไม่มีหน้าที่บันทึกไว้</p>';
  const all = getEl('#pick-all'), boxes = getEls('#pick-list input');
  const sync = () => { all.checked = boxes.length > 0 && boxes.every(b => b.checked); };
  all.onchange = () => boxes.forEach(b => b.checked = all.checked);
  boxes.forEach(b => b.onchange = sync); sync();
  if (await openDialog(d) !== 'ok') return null;
  const ids = new Set(boxes.filter(b => b.checked).map(b => b.value));
  if (!ids.size) { toast('ยังไม่ได้เลือกหน้า'); return null; }
  return { pages: saved.filter(p => ids.has(p.id)), E: getEl('form', d).elements };
}
async function copyPages() {
  const targets = S.notebooks.filter(canEdit);
  const r = await pickPages('คัดลอกหน้า', 'คัดลอก', `<fieldset><legend>คัดลอกไปที่</legend>
    <label><input type="radio" name="mode" value="clip" checked> คลิปบอร์ด (นำไปวางที่แอปอื่นได้)</label>
    <label><input type="radio" name="mode" value="dup"> ทำสำเนาหน้าไปยังบันทึก:</label>
    <select name="target">${targets.map(n => `<option value="${n.id}" ${n.id === S.current.id ? 'selected' : ''}>${esc(n.title)}</option>`).join('')}</select>
  </fieldset>`);
  if (!r) return;
  if (r.E.mode.value === 'clip') {
    const html = r.pages.map(p => `<h3>${esc(pageLabel(p))}</h3>${sanitize(p.content)}`).join('<hr>');
    const text = r.pages.map(p => `【${pageLabel(p)}】\n${htmlToText(sanitize(p.content))}`).join('\n\n──────────\n\n');
    await copyRich(html, text); toast(`คัดลอก ${r.pages.length} หน้าแล้ว`);
  } else {
    const tid = r.E.target.value;
    const { data: last } = await sb.from('pages').select('position').eq('notebook_id', tid).order('position', { ascending: false }).limit(1);
    const base = last?.[0]?.position || 0;
    const rows = r.pages.map((p, i) => ({ id: uuid(), notebook_id: tid, position: base + i + 1, title: p.title, page_date: p.page_date, chapter: p.chapter, content: p.content }));
    const { error } = await sb.from('pages').insert(rows);
    if (error) return toast('ผิดพลาด: ' + error.message);
    toast(`ทำสำเนา ${rows.length} หน้าแล้ว`); if (tid === S.current.id) loadPages();
  }
}
function printHead(nb, p, i) {
  switch (nb.type) {
    case 'diary': return `<div class="p-date">${esc(fmtDate(p.page_date, true))}</div><h2>${esc(p.title)}</h2>`;
    case 'album': return `<h2>${esc(p.title)}</h2><div class="p-date">${esc(fmtDate(p.page_date, true))}</div>`;
    case 'book':  return `<div class="p-chapno">บทที่ ${esc(p.chapter || i + 1)}</div>`;
    default: return `<div class="p-meta"><span>${p.chapter ? 'บทที่ ' + esc(p.chapter) : ''}</span><span>${esc(fmtDate(p.page_date, true))}</span></div><h2>${esc(p.title)}</h2>`;
  }
}
async function printPdf() {
  const r = await pickPages('พิมพ์เป็น PDF', '🖨️ พิมพ์ / บันทึก PDF', `<label class="chk"><input type="checkbox" name="cover" checked> พิมพ์หน้าปกด้วย</label>`);
  if (!r) return;
  const nb = S.current; document.body.dataset.print = nb.type;
  getEl('#print-area').innerHTML =
    (r.E.cover.checked ? `<section class="p-cover" style='${coverStyle(nb)}'><div class="p-cover-title"><small>${TYPES[nb.type].label}</small><h1>${esc(nb.title)}</h1></div></section>` : '') +
    r.pages.map((p, i) => `<section class="p-page p-${nb.type}">${printHead(nb, p, i)}<div class="p-content">${sanitize(p.content)}</div></section>`).join('');
  await Promise.all(getEls('#print-area img').map(img => img.complete ? 0 : new Promise(res => { img.onload = img.onerror = res; })));
  await document.fonts?.ready;
  window.print();
}
window.addEventListener('afterprint', () => { getEl('#print-area').innerHTML = ''; delete document.body.dataset.print; });

async function emailsOf(ids) {
  if (!ids.length) return {};
  const { data } = await sb.from('profiles').select('id,email').in('id', [...new Set(ids)]);
  return Object.fromEntries((data || []).map(p => [p.id, p.email]));
}
async function renderShareList(nb) {
  const { data: shares } = await sb.from('shares').select('*').eq('notebook_id', nb.id);
  const em = await emailsOf((shares || []).map(s => s.recipient_id));
  const ST = { pending: '⏳ รอตอบรับ', accepted: '✅ ยอมรับแล้ว', declined: '❌ ปฏิเสธ' };
  getEl('#share-list').innerHTML = (shares || []).map(s => `<div class="share-row" data-id="${s.id}">
    <span class="grow">${esc(em[s.recipient_id] || '?')}<br><small class="muted">${ST[s.status]}</small></span>
    <select class="sh-perm"><option value="read" ${s.permission === 'read' ? 'selected' : ''}>อ่านอย่างเดียว</option><option value="edit" ${s.permission === 'edit' ? 'selected' : ''}>แก้ไขได้</option></select>
    <label class="chk small"><input type="checkbox" class="sh-copy" ${s.allow_copy ? 'checked' : ''}> ให้บันทึกสำเนา</label>
    <button type="button" class="icon sh-del" title="ยกเลิกการแชร์">✕</button></div>`).join('') || '<p class="muted">ยังไม่ได้แชร์กับใคร</p>';
}
async function shareDialog() {
  const nb = S.current, d = getEl('#dlg-share'), f = getEl('form', d), E = f.elements; f.reset();
  const { data: groups } = await sb.from('groups').select('id,name');
  E.group.innerHTML = (groups || []).map(g => `<option value="${g.id}">${esc(g.name)}</option>`).join('')
    || '<option value="">(ยังไม่มีกลุ่ม — สร้างได้ที่ปุ่ม 👥 หน้าหลัก)</option>';
  const toggle = () => { E.email.hidden = E.to.value !== 'email'; E.group.hidden = E.to.value !== 'group'; };
  E.to.onchange = toggle; toggle();
  f.onsubmit = async e => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    try {
      let ids = [], groupId = null;
      if (E.to.value === 'email') {
        const email = E.email.value.trim().toLowerCase(); if (!email) return toast('กรอกอีเมลผู้รับ');
        const { data } = await sb.from('profiles').select('id').eq('email', email).maybeSingle();
        if (!data) return toast('ไม่พบผู้ใช้นี้ (ผู้รับต้องสมัครสมาชิกในแอปนี้ก่อน)');
        ids = [data.id];
      } else {
        groupId = E.group.value; if (!groupId) return;
        const { data } = await sb.from('group_members').select('user_id').eq('group_id', groupId);
        ids = (data || []).map(m => m.user_id);
      }
      ids = ids.filter(id => id !== S.user.id);
      if (!ids.length) return toast('ไม่มีผู้รับ');
      const rows = ids.map(rid => ({ notebook_id: nb.id, notebook_title: nb.title, recipient_id: rid, group_id: groupId, permission: E.perm.value, allow_copy: E.allow_copy.checked }));
      const { error } = await sb.from('shares').upsert(rows, { onConflict: 'notebook_id,recipient_id' });
      if (error) throw error;
      await sb.from('shares').update({ status: 'pending' }).eq('notebook_id', nb.id).in('recipient_id', ids).eq('status', 'declined');
      toast(`ส่งคำเชิญถึง ${ids.length} คนแล้ว`); E.email.value = ''; renderShareList(nb);
    } catch (err) { toast('ผิดพลาด: ' + err.message); }
  };
  await renderShareList(nb); openDialog(d);
}
async function renderGroups() {
  const { data: groups } = await sb.from('groups').select('*').order('created_at');
  const { data: mem } = await sb.from('group_members').select('*');
  const em = await emailsOf((mem || []).map(m => m.user_id));
  getEl('#group-list').innerHTML = (groups || []).map(g => {
    const own = g.owner_id === S.user.id, ms = (mem || []).filter(m => m.group_id === g.id);
    return `<div class="group" data-id="${g.id}">
      <div class="row"><b class="grow">👥 ${esc(g.name)}</b>${own ? '<button type="button" class="g-del small">ลบกลุ่ม</button>' : '<button type="button" class="g-leave small">ออกจากกลุ่ม</button>'}</div>
      <div class="chips">${ms.map(m => `<span class="chip">${esc(em[m.user_id] || '?')}${own && m.user_id !== S.user.id ? `<button type="button" class="g-rm" data-uid="${m.user_id}">✕</button>` : ''}</span>`).join('')}</div>
      ${own ? '<div class="row"><input type="email" class="g-email grow" placeholder="เพิ่มสมาชิกด้วยอีเมล"><button type="button" class="g-add">เพิ่ม</button></div>' : ''}
    </div>`;
  }).join('') || '<p class="muted">ยังไม่มีกลุ่ม</p>';
}
async function groupsDialog() {
  const d = getEl('#dlg-groups'), f = getEl('form', d);
  f.onsubmit = async e => {
    if (e.submitter?.value !== 'create') return;
    e.preventDefault();
    const name = f.elements.gname.value.trim(); if (!name) return;
    const { data: g, error } = await sb.from('groups').insert({ name }).select().single();
    if (error) return toast(error.message);
    await sb.from('group_members').insert({ group_id: g.id, user_id: S.user.id });
    f.elements.gname.value = ''; renderGroups();
  };
  await renderGroups(); openDialog(d);
}
async function invitesDialog() {
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
  const pend = S.myShares.filter(s => s.status === 'pending');
  const em = await emailsOf(pend.map(s => s.shared_by));
  getEl('#invite-list').innerHTML = pend.map(s => `<div class="share-row" data-id="${s.id}">
    <span class="grow"><b>${esc(s.notebook_title)}</b><br><small class="muted">จาก ${esc(em[s.shared_by] || '?')} · ${s.permission === 'edit' ? 'แก้ไขได้' : 'อ่านอย่างเดียว'}${s.allow_copy ? ' · บันทึกสำเนาได้' : ''}</small></span>
    <button type="button" class="primary inv-acc">ยอมรับ</button><button type="button" class="inv-dec">ปฏิเสธ</button></div>`).join('')
    || '<p class="muted">ไม่มีคำเชิญใหม่</p>';
  openDialog(getEl('#dlg-invites'));
}

function bindUI() {
  const creds = () => ({ email: getEl('#auth-email').value.trim(), password: getEl('#auth-pass').value });
  getEl('#btn-login').onclick = async () => {
    const { error } = await sb.auth.signInWithPassword(creds());
    getEl('#auth-msg').textContent = error ? 'เข้าสู่ระบบไม่สำเร็จ: ' + error.message : '';
  };
  getEl('#btn-signup').onclick = async () => {
    const { data, error } = await sb.auth.signUp(creds());
    getEl('#auth-msg').textContent = error ? error.message : (data.session ? '' : 'สมัครแล้ว — กรุณายืนยันอีเมลก่อนเข้าสู่ระบบ');
  };
  getEl('#btn-logout').onclick = async () => { if (confirm('ออกจากระบบ?')) { channel?.unsubscribe(); await sb.auth.signOut(); location.hash = ''; } };
  getEl('#btn-invites').onclick = invitesDialog;
  getEl('#btn-groups').onclick = groupsDialog;
  getEl('#btn-back').onclick = () => {
    if (S.editing.size && !confirm('มีหน้าที่ยังไม่ได้บันทึก ออกเลยไหม?')) return;
    S.editing.clear(); location.hash = '#/';
  };
  getEl('#fab-add').onclick = addPage;
  getEl('#act-cover').onclick = () => editNotebookDialog(S.current);
  getEl('#act-share').onclick = shareDialog;
  getEl('#act-copy').onclick = copyPages;
  getEl('#act-print').onclick = printPdf;
  getEl('#act-copysel').addEventListener('mousedown', e => e.preventDefault());
  getEl('#act-copysel').onclick = async () => {
    const sel = getSelection(), t = sel.toString();
    if (!t.trim()) return toast('ลากคลุมข้อความ/บรรทัดที่ต้องการก่อน แล้วกดปุ่มนี้');
    const d = document.createElement('div'); d.append(sel.getRangeAt(0).cloneContents());
    await copyRich(sanitize(d.innerHTML), t); toast('คัดลอกข้อความที่เลือกแล้ว');
  };
  getEl('#act-selall').onchange = e => {
    S.pages.filter(p => !p._draft).forEach(p => e.target.checked ? S.selected.add(p.id) : S.selected.delete(p.id));
    getEls('#pages .sel').forEach(c => c.checked = e.target.checked);
  };
  getEl('#act-expand').onclick = () => {
    const collapse = S.pages.some(p => !S.collapsed.has(p.id));
    S.pages.forEach(p => collapse ? S.collapsed.add(p.id) : S.collapsed.delete(p.id));
    getEls('#pages .page').forEach(el => { el.classList.toggle('collapsed', collapse); getEl('.toggle', el).textContent = collapse ? '▸' : '▾'; });
  };
  getEl('#act-clone').onclick = async () => {
    const { data, error } = await sb.rpc('copy_notebook', { nb: S.current.id });
    if (error) return toast(error.message);
    await refreshAll(); location.hash = '#/nb/' + data; toast('บันทึกเป็นสำเนาของคุณแล้ว');
  };
  getEl('#act-delete').onclick = async () => {
    const nb = S.current;
    if (nb.owner_id === S.user.id) {
      if (!confirm(`ลบ "${nb.title}" และทุกหน้าอย่างถาวร?`)) return;
      const { error } = await sb.from('notebooks').delete().eq('id', nb.id); if (error) return toast(error.message);
    } else {
      if (!confirm('นำบันทึกที่แชร์นี้ออกจากรายการของคุณ?')) return;
      await sb.from('shares').delete().eq('id', shareOf(nb).id);
    }
    await idb.del('pages:' + nb.id); S.current = null; location.hash = '#/'; refreshAll();
  };

  const P = getEl('#pages');
  P.addEventListener('mousedown', e => { if (e.target.closest('.toolbar button')) e.preventDefault(); });
  P.addEventListener('click', e => {
    const btn = e.target.closest('button'), el = e.target.closest('.page'); if (!btn || !el) return;
    const id = el.dataset.id, p = S.pages.find(x => x.id === id); if (!p) return;
    const c = btn.classList;
    if (c.contains('toggle')) {
      const col = !S.collapsed.has(id); col ? S.collapsed.add(id) : S.collapsed.delete(id);
      el.classList.toggle('collapsed', col); btn.textContent = col ? '▸' : '▾';
    }
    else if (c.contains('edit')) startEdit(id);
    else if (c.contains('save')) savePage(el, p);
    else if (c.contains('cancel')) cancelEdit(p);
    else if (c.contains('del')) deletePage(p);
    else if (c.contains('tb-bold')) fmt(el, 'bold');
    else if (c.contains('tb-link')) insertLink(el);
    else if (c.contains('tb-img')) insertImage(el);
  });
  P.addEventListener('change', e => {
    const el = e.target.closest('.page'); if (!el) return;
    if (e.target.matches('.sel')) { e.target.checked ? S.selected.add(el.dataset.id) : S.selected.delete(el.dataset.id); updateSelectAll(); }
    if (e.target.matches('.tb-color')) fmt(el, 'foreColor', e.target.value);
  });
  P.addEventListener('paste', e => {
    if (!e.target.closest?.('.content.editable')) return;
    const html = e.clipboardData.getData('text/html'); if (!html) return;
    e.preventDefault(); document.execCommand('insertHTML', false, sanitize(html));
  });

  getEl('#share-list').addEventListener('change', async e => {
    const row = e.target.closest('.share-row'); if (!row) return;
    const patch = e.target.matches('.sh-perm') ? { permission: e.target.value } : { allow_copy: e.target.checked };
    const { error } = await sb.from('shares').update(patch).eq('id', row.dataset.id);
    toast(error ? error.message : 'อัปเดตสิทธิ์แล้ว');
  });
  getEl('#share-list').addEventListener('click', async e => {
    if (!e.target.closest('.sh-del') || !confirm('ยกเลิกการแชร์กับคนนี้?')) return;
    await sb.from('shares').delete().eq('id', e.target.closest('.share-row').dataset.id);
    renderShareList(S.current);
  });
  getEl('#group-list').addEventListener('click', async e => {
    const g = e.target.closest('.group'); if (!g) return; const gid = g.dataset.id;
    if (e.target.closest('.g-add')) {
      const email = getEl('.g-email', g).value.trim().toLowerCase(); if (!email) return;
      const { data: u } = await sb.from('profiles').select('id').eq('email', email).maybeSingle();
      if (!u) return toast('ไม่พบผู้ใช้นี้ (ต้องสมัครสมาชิกก่อน)');
      const { error } = await sb.from('group_members').insert({ group_id: gid, user_id: u.id });
      if (error) return toast(error.code === '23505' ? 'เป็นสมาชิกอยู่แล้ว' : error.message);
    } else if (e.target.closest('.g-rm')) {
      await sb.from('group_members').delete().match({ group_id: gid, user_id: e.target.closest('.g-rm').dataset.uid });
    } else if (e.target.closest('.g-del')) {
      if (!confirm('ลบกลุ่มนี้?')) return; await sb.from('groups').delete().eq('id', gid);
    } else if (e.target.closest('.g-leave')) {
      if (!confirm('ออกจากกลุ่มนี้?')) return;
      await sb.from('group_members').delete().match({ group_id: gid, user_id: S.user.id });
    } else return;
    renderGroups();
  });
  getEl('#invite-list').addEventListener('click', async e => {
    const b = e.target.closest('.inv-acc,.inv-dec'); if (!b) return;
    const accept = b.classList.contains('inv-acc');
    const { error } = await sb.rpc('respond_share', { sid: b.closest('.share-row').dataset.id, accept });
    if (error) return toast(error.message);
    toast(accept ? 'ยอมรับแล้ว — บันทึกปรากฏที่หน้าหลัก' : 'ปฏิเสธแล้ว');
    await refreshAll(); invitesDialog();
  });

  window.addEventListener('hashchange', route);
  window.addEventListener('online', async () => { await flushOutbox(); refreshAll(); });
  window.addEventListener('offline', () => setSync('ออฟไลน์'));
  document.addEventListener('visibilitychange', async () => {
    if (!document.hidden && S.user) { await flushOutbox(); refreshAll(); }
  });
  window.addEventListener('beforeunload', e => { if (S.editing.size) { e.preventDefault(); e.returnValue = ''; } });
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js');
bindUI();
sb.auth.onAuthStateChange((_ev, session) => {
  const u = session?.user ?? null;
  if ((u?.id || null) === (S.user?.id || null) && S.started) return;
  S.user = u; S.started = true; S.current = null; S.loaded = false;
  setTimeout(() => (u ? startApp() : showView('auth')), 0);
});