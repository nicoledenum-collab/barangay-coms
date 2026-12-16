import { supabase } from './supabase-client.js';
 
const STATUSES = ['Pending', 'Verified', 'Assigned', 'In Progress', 'Resolved', 'Rejected'];
const PRIORITIES = ['Low', 'Medium', 'High', 'Urgent'];
const ROLE_LABEL = { admin: 'Administrator', staff: 'Barangay Staff / Official', resident: 'Resident' };
 
const TABS = {
  admin: [
    ['overview', 'Overview'], ['complaints', 'All complaints'], ['events', 'Events and announcements'],
    ['accounts', 'Accounts'], ['signins', 'Sign-ins'], ['categories', 'Categories'], ['reports', 'Reports'], ['settings', 'Settings']
  ],
  staff: [['complaints', 'Complaints'], ['reports', 'Reports']],
  resident: [
    ['submit', 'Submit complaint'], ['mine', 'My complaints'],
    ['events', 'Events and announcements'], ['alerts', 'Notifications']
  ]
};
 
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = d => d ? new Date(d).toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric' }) : '—';
const fmtTime = d => d ? new Date(d).toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short' }) : '—';
const slug = s => String(s).toLowerCase().replace(/\s+/g, '-');
 
let me = null;
let tab = null;
let cache = { users: [], categories: [], complaints: [], history: [], events: [], notifications: [], logins: [], settings: {} };
 
const errText = (e, fallback) => (e && e.message ? e.message : fallback || 'Something went wrong. Try again.');
 
async function rpc(fn, args) {
  const { data, error } = await supabase.rpc(fn, args || {});
  if (error) throw new Error(errText(error));
  return data;
}
 
async function loadAll() {
  const [users, cats, comps, hist, evs, notifs, logs, setRes] = await Promise.all([
    supabase.from('bc_users').select('*'),
    supabase.from('bc_categories').select('*').order('name'),
    supabase.from('bc_complaints').select('*').order('created_at', { ascending: false }),
    supabase.from('bc_complaint_history').select('*').order('created_at'),
    supabase.from('bc_events').select('*').order('created_at', { ascending: false }),
    supabase.from('bc_notifications').select('*').order('created_at', { ascending: false }),
    supabase.from('bc_logins').select('*').order('created_at', { ascending: false }).limit(500),
    supabase.from('bc_settings').select('*')
  ]);
  const first = [users, cats, comps, hist, evs, notifs, logs].find(r => r.error);
  if (first) throw new Error(errText(first.error, 'Could not load data from the server.'));
  if (setRes.error) throw new Error(errText(setRes.error, 'Could not load settings.'));
 
  cache = {
    users: users.data || [],
    categories: cats.data || [],
    complaints: comps.data || [],
    history: hist.data || [],
    events: evs.data || [],
    notifications: notifs.data || [],
    logins: logs.data || [],
    settings: Object.fromEntries((setRes.data || []).map(r => [r.setting_key, r.setting_value]))
  };
}
 
const userName = id => (cache.users.find(u => u.id === id) || {}).full_name || 'Unassigned';
const catName = id => (cache.categories.find(c => c.id === id) || {}).name || 'Uncategorized';
const activeStaff = () => cache.users.filter(u => u.role === 'staff' && u.is_active);
const nextCode = async () => rpc('bc_next_complaint_code');
 
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove('show'), 2800);
}
 
function onSubmit(sel, fn, root = document) {
  const f = $(sel, root);
  if (f) f.addEventListener('submit', async e => {
    e.preventDefault();
    f.querySelector('button[type="submit"]')?.setAttribute('disabled', '');
    try { await fn(new FormData(f), f); }
    catch (err) { toast(errText(err)); }
    finally { f.querySelector('button[type="submit"]')?.removeAttribute('disabled'); }
  });
}
 
function readImage(file, max = 900) {
  return new Promise((resolve, reject) => {
    if (!file || !file.size) return resolve('');
    const fr = new FileReader();
    fr.onerror = reject;
    fr.onload = () => {
      const img = new Image();
      img.onerror = reject;
      img.onload = () => {
        const s = Math.min(1, max / Math.max(img.width, img.height));
        const cv = document.createElement('canvas');
        cv.width = Math.round(img.width * s);
        cv.height = Math.round(img.height * s);
        cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
        resolve(cv.toDataURL('image/jpeg', 0.72));
      };
      img.src = fr.result;
    };
    fr.readAsDataURL(file);
  });
}
 
async function refresh(key) {
  if (key === 'complaints') {
    const [comps, hist] = await Promise.all([
      supabase.from('bc_complaints').select('*').order('created_at', { ascending: false }),
      supabase.from('bc_complaint_history').select('*').order('created_at')
    ]);
    if (comps.error || hist.error) throw new Error('Could not refresh complaints.');
    cache.complaints = comps.data;
    cache.history = hist.data;
  } else if (key === 'users') {
    const { data, error } = await supabase.from('bc_users').select('*');
    if (error) throw new Error('Could not refresh accounts.');
    cache.users = data;
  } else if (key === 'logins') {
    const { data, error } = await supabase.from('bc_logins').select('*').order('created_at', { ascending: false }).limit(500);
    if (error) throw new Error('Could not refresh sign-ins.');
    cache.logins = data;
  }
}
 
/* ============ AUTH ============ */
 
async function boot() {
  const { data: { session } } = await supabase.auth.getSession();
  if (session) {
    const { data: prof, error } = await supabase.from('bc_users').select('*').eq('auth_user_id', session.user.id).maybeSingle();
    if (!error && prof && prof.is_active) me = prof;
    else if (!error && prof && !prof.is_active) { await supabase.auth.signOut(); }
  }
  if (me) {
    try { await loadAll(); } catch (e) { toast(e.message); }
  }
  render();
}
 
async function signIn(username, password) {
  const uname = username.trim().toLowerCase();
  const { error, data } = await supabase.auth.signInWithPassword({
    email: uname + '@bc.local',
    password
  });
  if (error) {
    throw new Error('Wrong username or password.');
  }
 
  // Look up the profile AFTER signing in, so the request is authenticated and RLS allows it.
  const { data: prof, error: pErr } = await supabase
    .from('bc_users').select('*')
    .eq('auth_user_id', data.user.id)
    .maybeSingle();
 
  if (pErr || !prof) {
    await supabase.auth.signOut();
    throw new Error('Account profile not found. Contact the barangay hall.');
  }
  if (!prof.is_active) {
    await supabase.auth.signOut();
    throw new Error('This account is deactivated. Contact the barangay hall.');
  }
 
  me = prof;
  await rpc('bc_log_event', { p_event: 'Logged in' }).catch(() => {});
  await loadAll();
}
 
async function register(fd) {
  const username = fd.get('username').trim().toLowerCase();
  const password = fd.get('password');
  const full_name = fd.get('full_name').trim();
  const address = fd.get('address').trim();
  if (cache.users.some(u => u.username.toLowerCase() === username)) throw new Error('That username is taken.');
 
  const email = username + '@bc.local';
  const { error, data } = await supabase.auth.signUp({ email, password });
  if (error) throw new Error(errText(error, 'Could not create the account.'));
  const uid = data.user?.id;
  if (!uid) throw new Error('Could not create the account.');
 
  const { data: prof, error: pErr } = await supabase
    .from('bc_users')
    .insert({ auth_user_id: uid, full_name, username, role: 'resident', address })
    .select()
    .single();
  if (pErr) throw new Error(errText(pErr, 'Could not create the profile.'));
  me = prof;
  await rpc('bc_log_event', { p_event: 'Registered' }).catch(() => {});
  await loadAll();
}
 
async function logout() {
  await rpc('bc_log_event', { p_event: 'Logged out' }).catch(() => {});
  await supabase.auth.signOut();
  me = null;
  tab = null;
  render();
}
 
function render() {
  $('#brgy-name').textContent = cache.settings.barangay_name || '';
  const box = $('#userbox');
  if (me) {
    box.innerHTML = `<div>${esc(me.full_name)}<small>${ROLE_LABEL[me.role]}</small></div><button class="ghost small" id="logout">Log out</button>`;
    $('#logout').onclick = () => logout();
  } else {
    box.innerHTML = '';
  }
 
  if (!me) return renderAuth('login');
 
  if (!tab || !TABS[me.role].some(t => t[0] === tab)) tab = TABS[me.role][0][0];
  const unread = cache.notifications.filter(n => n.user_id === me.id && !n.is_read).length;
 
  $('#app').innerHTML = `
    <nav class="tabs" aria-label="Sections">
      ${TABS[me.role].map(([k, label]) =>
        `<button class="tab" data-tab="${k}" aria-current="${k === tab}">${label}${k === 'alerts' && unread ? `<span class="badge">${unread}</span>` : ''}</button>`).join('')}
    </nav>
    <section id="view" class="view"></section>`;
  $$('.tab').forEach(b => b.onclick = () => { tab = b.dataset.tab; render(); });
 
  const view = VIEWS[`${me.role}.${tab}`] || VIEWS[tab];
  view();
}
 
function renderAuth(mode) {
  const login = mode === 'login';
  $('#app').innerHTML = `
    <div class="auth">
      <div>
        <h1>Barangay Coms</h1>
        <p class="lead">Report a problem in your barangay and follow it until it is fixed.</p>
        <ul class="roles">
          <li><strong>Residents</strong>Submit complaints with photos, track progress, and read barangay events.</li>
          <li><strong>Barangay staff and officials</strong>Verify, assign, prioritize, and resolve complaints.</li>
          <li><strong>Administrators</strong>Manage accounts, categories, reports, and announcements.</li>
        </ul>
      </div>
      <div class="panel">
        <h2>${login ? 'Log in' : 'Create a resident account'}</h2>
        <form id="auth-form">
          ${login ? '' : `
            <div class="field"><label for="full_name">Full name</label><input id="full_name" name="full_name" required></div>
            <div class="field"><label for="address">Address (purok or street)</label><input id="address" name="address" required></div>`}
          <div class="field"><label for="username">Username</label><input id="username" name="username" required autocomplete="username"></div>
          <div class="field"><label for="password">Password</label><input id="password" name="password" type="password" required minlength="6" autocomplete="${login ? 'current-password' : 'new-password'}"></div>
          <button type="submit">${login ? 'Log in' : 'Register'}</button>
        </form>
        <p class="switch">${login
          ? `No account yet? <button id="swap">Register as a resident</button>`
          : `Already registered? <button id="swap">Log in</button>`}</p>
        ${login ? `
        <div class="demo">
          <strong>Demo accounts</strong> (click to fill in)
          <div class="actions-row">
            <button type="button" class="small ghost" data-demo="resident">Resident</button>
            <button type="button" class="small ghost" data-demo="staff">Staff</button>
            <button type="button" class="small ghost" data-demo="admin">Admin</button>
          </div>
          <p class="hint" style="margin-top:.5rem">Usernames: resident, staff, admin. Passwords: resident123, staff123, admin123.</p>
        </div>` : ''}
      </div>
    </div>`;
  $('#swap').onclick = () => renderAuth(login ? 'register' : 'login');
  $$('[data-demo]').forEach(b => b.onclick = () => {
    $('#username').value = b.dataset.demo;
    $('#password').value = b.dataset.demo + '123';
    $('#auth-form').requestSubmit();
  });
 
  onSubmit('#auth-form', async fd => {
    if (login) {
      await signIn(fd.get('username'), fd.get('password'));
      tab = null;
      render();
    } else {
      await register(fd);
      tab = null;
      toast('Account created. Welcome!');
      render();
    }
  });
}
 
/* ============ COMPLAINT SHARED ============ */
 
function historyFor(complaintId) {
  return cache.history.filter(h => h.complaint_id === complaintId)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}
 
function chip(status) { return `<span class="chip st-${slug(status)}">${esc(status)}</span>`; }
 
function complaintCard(c) {
  const pr = c.priority ? `<span>Priority: ${esc(c.priority)}</span>` : '';
  return `
    <article class="c-card ${c.priority ? 'p-' + slug(c.priority) : ''}">
      <div>
        <h3>${esc(c.title)}</h3>
        <p class="meta">
          <span>${esc(c.code)}</span><span>${esc(catName(c.category_id))}</span>
          <span>By ${esc(userName(c.resident_id))}</span><span>${fmt(c.created_at)}</span>${pr}
        </p>
      </div>
      <div>${chip(c.status)} <button class="small ghost" data-open="${c.id}">${me.role === 'staff' ? 'Manage' : 'View'}</button></div>
    </article>`;
}
 
function bindOpen(root = document) {
  $$('[data-open]', root).forEach(b => b.onclick = () => openComplaint(b.dataset.open));
}
 
function complaintsList(list, target) {
  target.innerHTML = list.length
    ? list.map(complaintCard).join('')
    : `<p class="empty">No complaints to show.</p>`;
  bindOpen(target);
}
 
function filterBar() {
  return `
    <div class="toolbar no-print">
      <div class="field"><label for="f-status">Status</label>
        <select id="f-status"><option value="">All</option>${STATUSES.map(s => `<option>${s}</option>`).join('')}</select></div>
      <div class="field"><label for="f-priority">Priority</label>
        <select id="f-priority"><option value="">All</option>${PRIORITIES.map(s => `<option>${s}</option>`).join('')}</select></div>
      <div class="field"><label for="f-search">Search</label>
        <input id="f-search" placeholder="Title, code, or resident"></div>
    </div>
    <div id="clist"></div>`;
}
 
function bindFilters(base) {
  const apply = () => {
    const s = $('#f-status').value, p = $('#f-priority').value, q = $('#f-search').value.trim().toLowerCase();
    complaintsList(base().filter(c =>
      (!s || c.status === s) && (!p || c.priority === p) &&
      (!q || (c.title + c.code + userName(c.resident_id)).toLowerCase().includes(q))), $('#clist'));
  };
  ['#f-status', '#f-priority'].forEach(s => $(s).onchange = apply);
  $('#f-search').oninput = apply;
  apply();
}
 
async function openComplaint(id) {
  const c = cache.complaints.find(x => x.id === id);
  if (!c) return;
  const dlg = $('#dlg');
  const canManage = me.role === 'staff' || me.role === 'admin';
  const isOwner = me.role === 'resident' && c.resident_id === me.id;
  const history = historyFor(c.id);
 
  const details = `
    <div class="dlg-head">
      <div><h2>${esc(c.title)}</h2>
        <p class="meta"><span>${esc(c.code)}</span><span>${esc(catName(c.category_id))}</span><span>${esc(c.location || 'No location given')}</span></p></div>
      ${chip(c.status)}
    </div>
    <p style="margin-top:1rem">${esc(c.description)}</p>
    <p class="meta" style="margin-bottom:1rem">
      <span>Filed by ${esc(userName(c.resident_id))}</span><span>${fmtTime(c.created_at)}</span>
      <span>Priority: ${esc(c.priority || 'Not set')}</span><span>Assigned to: ${esc(userName(c.assigned_to))}</span>
    </p>
    ${c.evidence_url ? `<h3>Evidence</h3><img class="photo" src="${c.evidence_url}" alt="Evidence photo for ${esc(c.title)}">` : ''}
    ${c.response ? `<h3>Official response</h3><p>${esc(c.response)}</p>` : ''}
    ${c.resolution ? `<h3>Resolution details</h3><p>${esc(c.resolution)}</p>` : ''}
    ${c.resolution_photo_url ? `<img class="photo" src="${c.resolution_photo_url}" alt="Resolution photo">` : ''}
    <h3>History</h3>
    <ul class="history">${history.map(h => `<li>${chip(h.status)} ${esc(h.note)}<small>${fmtTime(h.created_at)}</small></li>`).join('') || '<li class="hint">No history yet.</li>'}</ul>
    ${c.rating ? `<h3>Resident feedback</h3><p>${'★'.repeat(c.rating)}${'☆'.repeat(5 - c.rating)} ${esc(c.feedback)}</p>` : ''}`;
 
  const manage = !canManage ? '' : `
    <hr>
    <form id="manage-form">
      <div class="row">
        <div class="field"><label for="m-status">Status</label>
          <select id="m-status" name="status">${STATUSES.map(s => `<option ${s === c.status ? 'selected' : ''}>${s}</option>`).join('')}</select></div>
        <div class="field"><label for="m-priority">Priority level</label>
          <select id="m-priority" name="priority"><option value="">Not set</option>${PRIORITIES.map(s => `<option ${s === c.priority ? 'selected' : ''}>${s}</option>`).join('')}</select></div>
        <div class="field"><label for="m-assign">Assign to</label>
          <select id="m-assign" name="assigned_to"><option value="">Unassigned</option>${activeStaff().map(u => `<option value="${u.id}" ${u.id === c.assigned_to ? 'selected' : ''}>${esc(u.full_name)}</option>`).join('')}</select></div>
      </div>
      <div class="field"><label for="m-response">Response to resident</label>
        <textarea id="m-response" name="response">${esc(c.response)}</textarea></div>
      <div class="field"><label for="m-resolution">Resolution details (required when Resolved)</label>
        <textarea id="m-resolution" name="resolution">${esc(c.resolution)}</textarea></div>
      <div class="field"><label for="m-photo">Resolution photo (optional)</label>
        <input id="m-photo" name="resolution_photo" type="file" accept="image/*"></div>
      <div class="actions-row"><button type="submit">Save changes</button><button type="button" class="ghost" data-close>Close</button></div>
    </form>`;
 
  const feedback = (isOwner && c.status === 'Resolved' && !c.rating) ? `
    <hr>
    <form id="fb-form">
      <h3>How did we do?</h3>
      <div class="field"><label for="fb-rating">Rating</label>
        <select id="fb-rating" name="rating">${[5, 4, 3, 2, 1].map(n => `<option value="${n}">${n} out of 5</option>`).join('')}</select></div>
      <div class="field"><label for="fb-text">Comments</label><textarea id="fb-text" name="feedback"></textarea></div>
      <button type="submit">Send feedback</button>
    </form>` : '';
 
  dlg.innerHTML = `<div class="dlg-body">${details}${manage}${feedback}
    ${canManage ? '' : '<div class="actions-row"><button class="ghost" data-close>Close</button></div>'}</div>`;
  $$('[data-close]', dlg).forEach(b => b.onclick = () => dlg.close());
  dlg.showModal();
 
  onSubmit('#manage-form', async fd => {
    if (fd.get('status') === 'Resolved' && !fd.get('resolution').trim()) return toast('Add resolution details before marking as Resolved.');
    const photo = await readImage(fd.get('resolution_photo'));
    await rpc('bc_update_complaint', {
      p_complaint_id: c.id,
      p_status: fd.get('status'),
      p_priority: fd.get('priority') || null,
      p_assigned_to: fd.get('assigned_to') || null,
      p_response: fd.get('response').trim() || null,
      p_resolution: fd.get('resolution').trim() || null,
      p_resolution_photo: photo || null
    });
    await refresh('complaints');
    dlg.close(); toast('Changes saved.'); render();
  }, dlg);
 
  onSubmit('#fb-form', async fd => {
    const { error } = await supabase.from('bc_complaints').update({
      rating: +fd.get('rating'),
      feedback: fd.get('feedback').trim()
    }).eq('id', c.id);
    if (error) throw new Error('Could not save feedback.');
    await rpc('bc_notify_staff', { p_message: `Feedback received on ${c.code}.` });
    await refresh('complaints');
    dlg.close(); toast('Thank you for your feedback.'); render();
  }, dlg);
}
 
/* ============ REPORTS ============ */
 
function reportsView() {
  const cs = cache.complaints, total = cs.length;
  const resolved = cs.filter(c => c.status === 'Resolved').length;
  const rated = cs.filter(c => c.rating);
  const avg = rated.length ? (rated.reduce((a, c) => a + c.rating, 0) / rated.length).toFixed(1) : '—';
  const group = (labels, fn) => labels.map(l => [l, cs.filter(c => fn(c) === l).length]);
  const bars = rows => rows.map(([l, n]) =>
    `<div class="bar"><span>${esc(l)}</span><div class="track"><i style="width:${total ? Math.round(n / total * 100) : 0}%"></i></div><b>${n}</b></div>`).join('');
 
  $('#view').innerHTML = `
    <div class="toolbar"><h2 style="margin:0;flex:1">Reports</h2><button class="ghost no-print" id="print">Print report</button></div>
    <div class="stats">
      <div class="stat"><b>${total}</b><span>Total complaints</span></div>
      <div class="stat"><b>${total ? Math.round(resolved / total * 100) : 0}%</b><span>Resolved</span></div>
      <div class="stat"><b>${cs.filter(c => !['Resolved', 'Rejected'].includes(c.status)).length}</b><span>Still open</span></div>
      <div class="stat"><b>${avg}</b><span>Average rating (out of 5)</span></div>
    </div>
    <div class="panel"><h3>By status</h3>${bars(group(STATUSES, c => c.status))}</div>
    <div class="panel"><h3>By category</h3>${bars(group(cache.categories.map(c => c.name), c => catName(c.category_id)))}</div>
    <div class="panel"><h3>By priority</h3>${bars([...group(PRIORITIES, c => c.priority), ['Not set', cs.filter(c => !c.priority).length]])}</div>
    <div class="panel table-wrap"><h3>All complaints</h3>${total ? `<table>
      <thead><tr><th>Code</th><th>Title</th><th>Resident</th><th>Category</th><th>Status</th><th>Priority</th><th>Filed</th></tr></thead>
      <tbody>${cs.map(c => `
        <tr><td>${esc(c.code)}</td><td>${esc(c.title)}</td><td>${esc(userName(c.resident_id))}</td><td>${esc(catName(c.category_id))}</td>
          <td>${chip(c.status)}</td><td>${esc(c.priority || 'Not set')}</td><td>${fmt(c.created_at)}</td></tr>`).join('')}
      </tbody></table>` : '<p class="empty">No complaints yet.</p>'}</div>
    <p class="hint">Generated ${fmtTime(new Date().toISOString())}</p>`;
  $('#print').onclick = () => window.print();
}
 
/* ============ EVENTS ============ */
 
function eventsList(canEdit) {
  const list = cache.events;
  return list.length ? list.map(e => `
    <div class="post">
      <span class="chip">${e.type === 'event' ? 'Event' : 'Announcement'}</span>
      <h3>${esc(e.title)}</h3>
      ${e.event_date ? `<p class="when">${fmt(e.event_date)}${e.location ? ', ' + esc(e.location) : ''}</p>` : ''}
      <p>${esc(e.body)}</p>
      ${canEdit ? `<div class="actions">
        ${e.notified ? '<span class="hint">Residents notified</span>' : `<button class="small" data-notify="${e.id}">Notify residents</button>`}
        <button class="small danger" data-del="${e.id}">Delete</button></div>` : ''}
    </div>`).join('') : '<p class="empty">Nothing posted yet.</p>';
}
 
function eventsView() {
  const admin = me.role === 'admin';
  $('#view').innerHTML = `
    <h2>Events and announcements</h2>
    ${admin ? `
    <div class="panel">
      <h3>Post something new</h3>
      <form id="ev-form">
        <div class="row">
          <div class="field"><label for="ev-type">Type</label>
            <select id="ev-type" name="type"><option value="event">Upcoming event</option><option value="announcement">Announcement</option></select></div>
          <div class="field"><label for="ev-title">Title</label><input id="ev-title" name="title" required></div>
          <div class="field"><label for="ev-date">Date (events only)</label><input id="ev-date" name="event_date" type="date"></div>
          <div class="field"><label for="ev-loc">Location (events only)</label><input id="ev-loc" name="location"></div>
        </div>
        <div class="field"><label for="ev-body">Details</label><textarea id="ev-body" name="body" required></textarea></div>
        <div class="field"><label class="check"><input type="checkbox" name="notify" checked> Notify residents now</label></div>
        <button type="submit">Post</button>
      </form>
    </div>` : ''}
    <div class="panel" id="ev-list">${eventsList(admin)}</div>`;
 
  if (!admin) return;
  onSubmit('#ev-form', async fd => {
    await rpc('bc_create_event', {
      p_type: fd.get('type'),
      p_title: fd.get('title').trim(),
      p_body: fd.get('body').trim(),
      p_event_date: fd.get('event_date') || null,
      p_location: fd.get('location').trim() || null,
      p_notify: !!fd.get('notify')
    });
    await loadAll();
    toast('Posted.');
    eventsView();
  });
  $$('[data-notify]').forEach(b => b.onclick = async () => {
    try {
      await rpc('bc_notify_event', { p_event_id: b.dataset.notify });
      await loadAll();
      toast('Residents notified.');
      eventsView();
    } catch (e) { toast(e.message); }
  });
  $$('[data-del]').forEach(b => b.onclick = async () => {
    if (!confirm('Delete this post?')) return;
    try {
      await rpc('bc_delete_event', { p_event_id: b.dataset.del });
      await loadAll();
      eventsView();
    } catch (e) { toast(e.message); }
  });
}
 
/* ============ VIEWS ============ */
 
const VIEWS = {
  /* Resident */
  'resident.submit'() {
    $('#view').innerHTML = `
      <h2>Submit a complaint</h2>
      <div class="panel">
        <form id="c-form">
          <div class="row">
            <div class="field"><label for="c-cat">Category</label>
              <select id="c-cat" name="category_id" required>${cache.categories.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select></div>
            <div class="field"><label for="c-title">Short title</label><input id="c-title" name="title" required maxlength="120"></div>
            <div class="field"><label for="c-loc">Where did it happen?</label><input id="c-loc" name="location" placeholder="Street, purok, or landmark"></div>
          </div>
          <div class="field"><label for="c-desc">What happened?</label><textarea id="c-desc" name="description" required></textarea></div>
          <div class="field"><label for="c-photo">Photo evidence (optional)</label><input id="c-photo" name="evidence" type="file" accept="image/*"></div>
          <button type="submit">Submit complaint</button>
        </form>
      </div>`;
    onSubmit('#c-form', async fd => {
      const evidence = await readImage(fd.get('evidence'));
      const code = await nextCode();
      const { data: inserted, error } = await supabase.from('bc_complaints')
        .insert({
          code, resident_id: me.id, category_id: fd.get('category_id'),
          title: fd.get('title').trim(), description: fd.get('description').trim(),
          location: fd.get('location').trim() || null, evidence_url: evidence || null
        })
        .select()
        .single();
      if (error) throw new Error('Could not submit the complaint.');
      await rpc('bc_notify_staff', { p_message: `New complaint ${inserted.code}: ${inserted.title}` });
      await refresh('complaints');
      toast(`Submitted as ${inserted.code}.`);
      tab = 'mine'; render();
    });
  },
 
  'resident.mine'() {
    $('#view').innerHTML = `<h2>My complaints</h2><div id="clist"></div>`;
    complaintsList(cache.complaints.filter(c => c.resident_id === me.id), $('#clist'));
  },
 
  'resident.events': eventsView,
 
  'resident.alerts'() {
    const mine = cache.notifications.filter(n => n.user_id === me.id);
    $('#view').innerHTML = `<h2>Notifications</h2><div class="panel">${mine.length
      ? mine.map(n => `<div class="note ${n.is_read ? '' : 'unread'}"><span>${esc(n.message)}</span><span class="hint">${fmtTime(n.created_at)}</span></div>`).join('')
      : '<p class="empty">No notifications yet.</p>'}</div>`;
    if (mine.some(n => !n.is_read)) {
      supabase.from('bc_notifications').update({ is_read: true }).eq('user_id', me.id).eq('is_read', false)
        .then(() => { cache.notifications.forEach(n => { if (n.user_id === me.id) n.is_read = true; }); $$('.tab .badge').forEach(b => b.remove()); });
    }
  },
 
  /* Staff */
  'staff.complaints'() {
    $('#view').innerHTML = `<h2>Complaints</h2>${filterBar()}`;
    bindFilters(() => cache.complaints);
  },
  'staff.reports': reportsView,
 
  /* Admin */
  'admin.overview'() {
    const cs = cache.complaints;
    $('#view').innerHTML = `
      <h2>Overview</h2>
      <div class="stats">
        <div class="stat"><b>${cs.length}</b><span>Total complaints</span></div>
        <div class="stat"><b>${cs.filter(c => c.status === 'Pending').length}</b><span>Waiting for review</span></div>
        <div class="stat"><b>${cs.filter(c => c.status === 'Resolved').length}</b><span>Resolved</span></div>
        <div class="stat"><b>${cache.users.filter(u => u.role === 'resident').length}</b><span>Registered residents</span></div>
      </div>
      <h3>Latest complaints</h3><div id="clist"></div>`;
    complaintsList(cs.slice(0, 5), $('#clist'));
  },
 
  'admin.complaints'() {
    $('#view').innerHTML = `<h2>All complaints</h2>${filterBar()}`;
    bindFilters(() => cache.complaints);
  },
 
  'admin.events': eventsView,
 
  'admin.accounts'() {
    $('#view').innerHTML = `
      <h2>Accounts</h2>
      <div class="panel">
        <h3>Add an account</h3>
        <form id="u-form">
          <div class="row">
            <div class="field"><label for="u-name">Full name</label><input id="u-name" name="full_name" required></div>
            <div class="field"><label for="u-user">Username</label><input id="u-user" name="username" required></div>
            <div class="field"><label for="u-pass">Password</label><input id="u-pass" name="password" type="password" minlength="6" required></div>
            <div class="field"><label for="u-role">Role</label>
              <select id="u-role" name="role"><option value="staff">Barangay Staff / Official</option><option value="resident">Resident</option></select></div>
          </div>
          <div class="field"><label for="u-addr">Address</label><input id="u-addr" name="address"></div>
          <button type="submit">Add account</button>
        </form>
      </div>
      <div class="panel table-wrap">
        <table>
          <thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Status</th><th></th></tr></thead>
          <tbody>${cache.users.map(u => `
            <tr><td>${esc(u.full_name)}</td><td>${esc(u.username)}</td><td>${ROLE_LABEL[u.role]}</td>
              <td>${u.is_active ? '<span class="chip st-resolved">Active</span>' : '<span class="chip st-rejected">Deactivated</span>'}</td>
              <td>${u.role === 'admin' ? '' : `<button class="small ghost" data-toggle="${u.id}">${u.is_active ? 'Deactivate' : 'Activate'}</button>`}</td></tr>`).join('')}
          </tbody>
        </table>
      </div>`;
    onSubmit('#u-form', async fd => {
      await rpc('bc_create_user', {
        p_full_name: fd.get('full_name').trim(),
        p_username: fd.get('username').trim(),
        p_password: fd.get('password'),
        p_role: fd.get('role'),
        p_address: fd.get('address').trim() || null
      });
      await refresh('users');
      toast('Account added.');
      VIEWS['admin.accounts']();
    });
    $$('[data-toggle]').forEach(b => b.onclick = async () => {
      const u = cache.users.find(x => x.id === b.dataset.toggle);
      try {
        await rpc('bc_set_user_active', { p_user_id: u.id, p_active: !u.is_active });
        await refresh('users');
        VIEWS['admin.accounts']();
      } catch (e) { toast(e.message); }
    });
  },
 
  'admin.signins'() {
    const list = cache.logins;
    const today = new Date().toDateString();
    const todays = list.filter(l => new Date(l.created_at).toDateString() === today);
    const cls = ev => ev === 'Logged in' || ev === 'Registered' ? 'st-resolved' : ev === 'Logged out' ? '' : 'st-rejected';
    $('#view').innerHTML = `
      <div class="toolbar"><h2 style="margin:0;flex:1">Sign-ins</h2>
        <button class="ghost no-print" id="print">Print</button>
        <button class="danger no-print" id="clear-log">Clear log</button></div>
      <div class="stats">
        <div class="stat"><b>${todays.filter(l => l.event === 'Logged in').length}</b><span>Sign-ins today</span></div>
        <div class="stat"><b>${new Set(todays.filter(l => l.event === 'Logged in').map(l => l.user_id)).size}</b><span>Different people today</span></div>
        <div class="stat"><b>${list.filter(l => l.event === 'Registered').length}</b><span>New registrations</span></div>
        <div class="stat"><b>${list.filter(l => l.event === 'Failed attempt').length}</b><span>Failed or blocked</span></div>
      </div>
      <div class="panel table-wrap">${list.length ? `<table>
        <thead><tr><th>When</th><th>Name</th><th>Username</th><th>Role</th><th>Activity</th></tr></thead>
        <tbody>${list.slice(0, 200).map(l => `
          <tr><td>${fmtTime(l.created_at)}</td><td>${esc(l.full_name)}</td><td>${esc(l.username)}</td>
            <td>${l.role ? ROLE_LABEL[l.role] : '—'}</td><td><span class="chip ${cls(l.event)}">${esc(l.event)}</span></td></tr>`).join('')}
        </tbody></table>` : '<p class="empty">No sign-ins recorded yet.</p>'}</div>
      <p class="hint">Shows the latest 200 activities recorded on the server.</p>`;
    $('#print').onclick = () => window.print();
    $('#clear-log').onclick = async () => {
      if (!confirm('Clear the whole sign-in log?')) return;
      try {
        await rpc('bc_clear_logins');
        cache.logins = [];
        VIEWS['admin.signins']();
      } catch (e) { toast(e.message); }
    };
  },
 
  'admin.categories'() {
    $('#view').innerHTML = `
      <h2>Complaint categories</h2>
      <div class="panel">
        <form id="cat-form" class="toolbar">
          <div class="field" style="flex:1"><label for="cat-name">New category</label><input id="cat-name" name="name" required></div>
          <button type="submit">Add category</button>
        </form>
      </div>
      <div class="panel table-wrap"><table>
        <thead><tr><th>Name</th><th>Complaints</th><th></th></tr></thead>
        <tbody>${cache.categories.map(c => `
          <tr><td>${esc(c.name)}</td><td>${cache.complaints.filter(x => x.category_id === c.id).length}</td>
            <td><button class="small ghost" data-rename="${c.id}">Rename</button> <button class="small danger" data-remove="${c.id}">Delete</button></td></tr>`).join('')}
        </tbody></table></div>`;
    onSubmit('#cat-form', async fd => {
      await rpc('bc_add_category', { p_name: fd.get('name').trim() });
      await loadAll();
      VIEWS['admin.categories']();
    });
    $$('[data-rename]').forEach(b => b.onclick = async () => {
      const c = cache.categories.find(x => x.id === b.dataset.rename);
      const n = prompt('New name for this category:', c.name);
      if (n && n.trim()) {
        try {
          await rpc('bc_rename_category', { p_id: c.id, p_name: n.trim() });
          await loadAll();
          VIEWS['admin.categories']();
        } catch (e) { toast(e.message); }
      }
    });
    $$('[data-remove]').forEach(b => b.onclick = async () => {
      const id = b.dataset.remove;
      if (!confirm('Delete this category?')) return;
      try {
        await rpc('bc_delete_category', { p_id: id });
        await loadAll();
        VIEWS['admin.categories']();
      } catch (e) { toast(e.message); }
    });
  },
 
  'admin.reports': reportsView,
 
  'admin.settings'() {
    const s = cache.settings;
    $('#view').innerHTML = `
      <h2>System settings</h2>
      <div class="panel">
        <form id="s-form">
          <div class="field"><label for="s-name">Barangay name</label><input id="s-name" name="barangay_name" value="${esc(s.barangay_name || '')}" required></div>
          <div class="field"><label for="s-contact">Contact number</label><input id="s-contact" name="contact" value="${esc(s.contact || '')}"></div>
          <div class="field"><label for="s-hours">Office hours</label><input id="s-hours" name="office_hours" value="${esc(s.office_hours || '')}"></div>
          <button type="submit">Save settings</button>
        </form>
      </div>`;
    onSubmit('#s-form', async fd => {
      await rpc('bc_update_settings', {
        p_settings: {
          barangay_name: fd.get('barangay_name').trim(),
          contact: fd.get('contact').trim(),
          office_hours: fd.get('office_hours').trim()
        }
      });
      cache.settings.barangay_name = fd.get('barangay_name').trim();
      toast('Settings saved.');
      render();
    });
  }
};
 
boot();
 
