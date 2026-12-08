'use strict';

const $ = id => document.getElementById(id);
const categories = ['All', 'Academic', 'Events', 'Emergency', 'General'];
const postFields = ['title', 'category', 'status', 'content'];
const roleLabels = { student: 'Student', teacher: 'Teacher', administrator: 'Administrator' };
const workspacePanels = ['feedView', 'manageView', 'editorView', 'accountsView', 'logsView', 'profileView', 'passwordView'];
const passwordToggles = new Map();
let user;
let posts = [];
let announcements = [];
let accounts = [];
let activeCategory = 'All';
let panelVersion = 0;
let accountRole;
let editId;
let noticeTimer;
let announcementTrigger;
let credentialsTrigger;
let teacherResetAccount;

function element(tag, text, className) {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  if (className) item.className = className;
  return item;
}
function button(text, handler, style = 'outline') {
  const action = element('button', text, 'button ' + style);
  action.type = 'button';
  action.onclick = handler;
  return action;
}
function link(text, url, style) {
  const anchor = element('a', text, style);
  anchor.href = url;
  return anchor;
}
function notify(message, error = false) {
  const notice = $('notice');
  notice.textContent = message;
  notice.className = error ? 'error' : '';
  notice.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice.hidden = true; }, 6000);
}
function panelStatus(message) {
  $('statusMessage').textContent = message;
  $('statusMessage').hidden = !message;
}
async function api(path, method = 'GET', input) {
  const options = { method, credentials: 'same-origin' };
  if (input !== undefined) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(input);
  }
  const response = await fetch(path, options);
  if (response.status === 401 && user && path !== '/api/login') location.replace('/login');
  if (response.status === 428) location.replace('/change-password');
  const result = await response.json().catch(() => null);
  if (!response.ok || result === null) {
    throw Error(result?.error || (response.status === 413 ? 'Request body is too large.' : 'Request failed. Please try again.'));
  }
  return result;
}
function onSubmit(form, submit) {
  const control = form.querySelector('button[type=submit]');
  form.onsubmit = async event => {
    event.preventDefault();
    if (control.disabled) return;
    control.disabled = true;
    try { await submit(Object.fromEntries(new FormData(form))); }
    catch (error) { notify(error.message, true); }
    finally { control.disabled = false; }
  };
}
function date(value, withTime = false) {
  return new Intl.DateTimeFormat('en-PH', {
    dateStyle: 'medium',
    ...(withTime ? { timeStyle: 'short' } : {})
  }).format(new Date(value));
}
function author(post) {
  return post.author_role === 'administrator' ? 'UAnnounce · Official university announcement' : post.author_name;
}
function metadata(post) {
  return author(post) + (post.published_at ? ' · Published ' + date(post.published_at) : ' · ' + date(post.created_at));
}
function fillYears(select) {
  ['1st year', '2nd year', '3rd year', '4th year'].forEach((label, index) => select.append(new Option(label, index + 1)));
}
function rememberNotice(message) {
  sessionStorage.setItem('uannounceNotice', message);
}

function addPasswordToggle(field) {
  const label = field.labels[0];
  const name = field.name === 'confirmation' ? 'password confirmation' : label.textContent.trim().toLowerCase();
  field.id ||= field.form.id + '-' + field.name;
  const wrapper = element('div', undefined, 'password-field');
  label.before(wrapper);
  wrapper.append(label);

  const toggle = element('button', undefined, 'password-toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-controls', field.id);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const eye = document.createElementNS(svg.namespaceURI, 'path');
  eye.setAttribute('d', 'M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6-10-6-10-6Z');
  const pupil = document.createElementNS(svg.namespaceURI, 'circle');
  pupil.setAttribute('cx', '12');
  pupil.setAttribute('cy', '12');
  pupil.setAttribute('r', '2.5');
  const slash = document.createElementNS(svg.namespaceURI, 'path');
  slash.setAttribute('d', 'm4 4 16 16');
  svg.append(eye, pupil, slash);
  toggle.append(svg);
  wrapper.append(toggle);

  const update = visible => {
    field.type = visible ? 'text' : 'password';
    toggle.setAttribute('aria-label', (visible ? 'Hide ' : 'Show ') + name);
    slash.setAttribute('visibility', visible ? 'visible' : 'hidden');
  };
  passwordToggles.set(field, update);
  toggle.onclick = () => update(field.type === 'password');
  update(false);
}

function hidePasswords(container) {
  for (const [field, update] of passwordToggles) {
    if (container.contains(field)) update(false);
  }
}

function switchPanel(panel, selected = panel) {
  panelVersion++;
  panelStatus('');
  for (const id of workspacePanels) $(id).hidden = id !== panel;
  for (const control of $('workspaceNav').children) {
    if (control.dataset.panel === selected) control.setAttribute('aria-current', 'page');
    else control.removeAttribute('aria-current');
  }
}
function menuItem(label, panel, action) {
  const control = button(label, action, 'nav-tab');
  control.dataset.panel = panel;
  $('workspaceNav').append(control);
}
function load(label, task, render) {
  panelStatus(label);
  const version = panelVersion;
  return task().then(value => {
    if (panelVersion !== version) return;
    render(value);
    panelStatus('');
  }).catch(error => {
    if (panelVersion !== version) return;
    panelStatus(error.message);
  });
}

function renderFilters() {
  for (const name of categories) {
    const filter = element('button', name, 'filter');
    filter.type = 'button';
    filter.setAttribute('aria-pressed', String(name === activeCategory));
    filter.onclick = () => {
      activeCategory = name;
      for (const control of $('filters').children) control.setAttribute('aria-pressed', String(control === filter));
      renderFeed();
    };
    $('filters').append(filter);
  }
}
function renderFeed() {
  const query = $('search').value.trim().toLowerCase();
  const matches = announcements.filter(post => (activeCategory === 'All' || activeCategory === post.category)
    && [post.title, post.content, post.author_name].some(value => value.toLowerCase().includes(query)));
  const feed = $('feed');
  feed.replaceChildren();
  if (!matches.length) feed.append(element('p', announcements.length ? 'No announcements match your search.' : 'No announcements have been published yet.', 'empty'));
  for (const post of matches) {
    const card = element('article', undefined, 'card post' + (post.category === 'Emergency' ? ' urgent' : ''));
    const read = button('Read More', () => openAnnouncement(post, read), 'read-more');
    read.setAttribute('aria-label', 'Read More: ' + post.title);
    const preview = post.content.replace(/\s+/g, ' ');
    card.append(element('span', post.category, 'tag ' + post.category), element('h3', post.title),
      element('p', metadata(post), 'post-meta'), element('p', preview.length > 170 ? preview.slice(0, 167) + '…' : preview, 'preview'), read);
    feed.append(card);
  }
}
function showFeed() {
  switchPanel('feedView');
  $('feed').replaceChildren();
  return load('Loading announcements…', () => api('/api/announcements'), value => {
    announcements = value;
    renderFeed();
  });
}
function openAnnouncement(post, trigger) {
  const dialog = $('announcementDialog');
  const tag = $('announcementCategory');
  tag.className = 'tag ' + post.category;
  tag.textContent = post.category;
  $('announcementTitle').textContent = post.title;
  $('announcementMeta').textContent = metadata(post);
  $('announcementBody').textContent = post.content;
  const files = $('announcementFiles');
  files.replaceChildren();
  if (post.attachment_url) {
    const view = link('View ' + post.attachment_name, post.attachment_url + '?view=1', 'button outline');
    view.target = '_blank';
    view.rel = 'noopener';
    const download = link('Download ' + post.attachment_name, post.attachment_url, 'button outline');
    if (post.attachment_type?.startsWith('image/')) {
      const image = element('img');
      image.src = view.href;
      image.alt = 'Attachment preview for ' + post.attachment_name;
      files.append(image);
    }
    const actions = element('div', undefined, 'actions');
    actions.append(view, download);
    files.append(actions);
  }
  announcementTrigger = trigger;
  dialog.showModal();
  dialog.querySelector('.dialog-content').scrollTop = 0;
  $('announcementTitle').focus({ preventScroll: true });
}
function closeOutside(dialog) {
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close();
  });
}
$('closeAnnouncement').onclick = () => $('announcementDialog').close();
$('announcementDialog').addEventListener('close', () => {
  if ($('announcementDialog').open) return;
  $('announcementFiles').replaceChildren();
  announcementTrigger?.focus({ preventScroll: true });
  announcementTrigger = null;
});
for (const id of ['announcementDialog', 'confirmDialog']) closeOutside($(id));

function confirmAction(title, message, label) {
  const dialog = $('confirmDialog');
  $('confirmTitle').textContent = title;
  $('confirmMessage').textContent = message;
  $('confirmAction').textContent = label;
  dialog.returnValue = 'cancel';
  dialog.showModal();
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
  });
}

function announcementPath() {
  return user.role === 'administrator' ? '/api/admin/announcements' : '/api/teacher/announcements';
}
function renderStats() {
  const totals = [
    ['Announcements', posts.length],
    ['Published', posts.filter(post => post.status === 'published').length],
    ['Drafts', posts.filter(post => post.status === 'draft').length]
  ];
  if (user.role === 'administrator') {
    totals.unshift(['Students', accounts.filter(account => account.role === 'student').length],
      ['Teachers', accounts.filter(account => account.role === 'teacher').length]);
  } else {
    totals.push(['Archived', posts.filter(post => post.status === 'archived').length]);
  }
  const stats = $('stats');
  stats.replaceChildren();
  for (const [label, count] of totals) {
    const stat = element('div', undefined, 'stat card');
    stat.append(element('span', label), element('strong', count));
    stats.append(stat);
  }
}
function renderManagement() {
  renderStats();
  const list = $('manageList');
  list.replaceChildren();
  if (!posts.length) list.append(element('p', 'No announcements yet. Create your first announcement.', 'empty'));
  for (const post of posts) {
    const row = element('div', undefined, 'admin-row');
    const info = element('div');
    const buttons = element('div', undefined, 'actions');
    info.append(element('strong', post.title), element('span', [post.category, post.status, metadata(post)].join(' · '), 'meta'));
    const view = button('View', () => openAnnouncement(post, view));
    const edit = button('Edit', () => showEditor(post));
    const remove = button('Delete', () => deletePost(post), 'outline danger');
    for (const [action, label] of [[view, 'View'], [edit, 'Edit'], [remove, 'Delete']]) {
      action.setAttribute('aria-label', label + ' ' + post.title);
    }
    buttons.append(view, edit, remove);
    row.append(info, buttons);
    list.append(row);
  }
}
function showManagement() {
  switchPanel('manageView');
  $('manageList').replaceChildren();
  $('stats').replaceChildren();
  return load('Loading dashboard…', async () => {
    const [own, users] = await Promise.all([api(announcementPath()),
      user.role === 'administrator' ? api('/api/admin/users') : []]);
    return { own, users };
  }, result => {
    posts = result.own;
    accounts = result.users;
    renderManagement();
  });
}
async function deletePost(post) {
  if (!await confirmAction('Delete announcement?', '“' + post.title + '” and its attachment will be removed.', 'Delete announcement')) return;
  try {
    await api(announcementPath() + '/' + post.id, 'DELETE');
    posts = posts.filter(row => row.id !== post.id);
    renderManagement();
    $('newPost').focus();
    notify('Announcement deleted.');
  } catch (error) { notify(error.message, true); }
}
function showEditor(post) {
  editId = post?.id;
  const form = $('postForm');
  form.reset();
  if (post) for (const key of postFields) form.elements[key].value = post[key];
  $('editorTitle').textContent = post ? 'Edit announcement' : 'Create announcement';
  $('existingFile').hidden = !post?.attachment_url;
  const existing = $('existingDownload');
  existing.hidden = !post?.attachment_url;
  existing.textContent = post?.attachment_url ? 'Download current attachment · ' + post.attachment_name : '';
  if (post?.attachment_url) existing.href = post.attachment_url;
  else existing.removeAttribute('href');
  switchPanel('editorView', 'manageView');
  form.elements.title.focus();
}
function readFile(file) {
  if (file.size > 10 * 1024 * 1024) throw Error('Maximum attachment size is 10 MB.');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, base64: reader.result.split(',')[1] });
    reader.onerror = () => reject(Error('The attachment could not be read.'));
    reader.readAsDataURL(file);
  });
}
onSubmit($('postForm'), async input => {
  const id = editId;
  const data = Object.fromEntries(postFields.map(key => [key, input[key]]));
  data.removeAttachment = input.removeAttachment === 'on';
  if (input.attachment.name) data.attachment = await readFile(input.attachment);
  await api(announcementPath() + (id ? '/' + id : ''), id ? 'PUT' : 'POST', data);
  $('postForm').reset();
  await showManagement();
  $('newPost').focus();
  notify('Announcement saved.');
});
$('newPost').onclick = () => showEditor();
$('cancelPost').onclick = async () => { await showManagement(); $('newPost').focus(); };

function renderAccounts() {
  const list = $('accountList');
  list.replaceChildren();
  const filtered = accounts.filter(account => account.role === accountRole);
  if (!filtered.length) list.append(element('p', 'There are no ' + accountRole + ' accounts yet.', 'empty'));
  for (const account of filtered) {
    const row = element('div', undefined, 'admin-row');
    const info = element('div', undefined, 'account-info');
    const values = account.role === 'teacher' ? [account.email, account.department, account.must_change_password ? 'Password change pending' : null]
      : [account.email, account.student_id, account.course, 'Year ' + account.year_level];
    info.append(element('strong', account.full_name), element('span', values.filter(Boolean).join(' · '), 'meta'),
      element('span', account.active ? 'Active' : 'Inactive', 'account-state' + (account.active ? ' active' : '')));
    const buttons = element('div', undefined, 'actions');
    if (account.role === 'teacher') {
      const reset = button('Reset password', () => openTeacherReset(account));
      reset.setAttribute('aria-label', 'Reset password for ' + account.full_name);
      buttons.append(reset);
    }
    const label = account.active ? 'Deactivate' : 'Activate';
    const action = button(label, () => changeStatus(account, label), account.active ? 'outline danger' : 'outline');
    action.setAttribute('aria-label', label + ' ' + account.full_name);
    buttons.append(action);
    row.append(info, buttons);
    list.append(row);
  }
}
function showAccounts(role) {
  accountRole = role;
  switchPanel('accountsView', role);
  $('accountsTitle').textContent = roleLabels[role] + ' management';
  $('newTeacher').hidden = role !== 'teacher';
  $('teacherForm').hidden = true;
  $('teacherForm').reset();
  $('accountList').replaceChildren();
  return load('Loading accounts…', () => api('/api/admin/users'), result => {
    accounts = result;
    renderAccounts();
  });
}
async function changeStatus(account, label) {
  const active = !account.active;
  const message = active ? 'The account can sign in again.' : 'The account will be signed out and blocked from signing in.';
  if (!await confirmAction(label + ' ' + account.full_name + '?', message, label + ' account')) return;
  try {
    const updated = await api('/api/admin/users/' + account.id + '/status', 'PUT', { active });
    accounts = accounts.map(item => item.id === updated.id ? updated : item);
    renderAccounts();
    $('accountList').querySelector('button[aria-label="' + CSS.escape((active ? 'Deactivate' : 'Activate') + ' ' + account.full_name) + '"]')?.focus();
    notify(active ? 'Account activated.' : 'Account deactivated.');
  } catch (error) { notify(error.message, true); }
}
$('newTeacher').onclick = () => {
  $('teacherForm').hidden = false;
  $('teacherForm').elements.full_name.focus();
};
$('cancelTeacher').onclick = () => {
  $('teacherForm').reset();
  $('teacherForm').hidden = true;
  $('newTeacher').focus();
};
onSubmit($('teacherForm'), async data => {
  const result = await api('/api/admin/users', 'POST', data);
  accounts.push(result.user);
  $('teacherForm').reset();
  $('teacherForm').hidden = true;
  renderAccounts();
  showTeacherPassword(result, 'Teacher account created', $('newTeacher'));
});
function showTeacherPassword(result, title, trigger) {
  credentialsTrigger = trigger;
  $('credentialsTitle').textContent = title;
  $('credentialEmail').value = result.user.email;
  $('credentialPassword').value = result.temporary_password;
  hidePasswords($('teacherCredentials'));
  $('credentialMessage').textContent = '';
  $('teacherCredentials').showModal();
}

function openTeacherReset(account) {
  teacherResetAccount = account;
  $('teacherResetTitle').textContent = 'Reset password for ' + account.full_name;
  $('teacherResetForm').reset();
  hidePasswords($('teacherResetForm'));
  $('teacherResetError').hidden = true;
  $('teacherReset').showModal();
  $('teacherResetForm').elements.temporary_password.focus();
}

$('cancelTeacherReset').onclick = () => $('teacherReset').close();
$('teacherReset').addEventListener('cancel', event => {
  if ($('cancelTeacherReset').disabled) event.preventDefault();
});
$('teacherReset').addEventListener('close', () => {
  if (!$('teacherReset').open) $('teacherResetForm').reset();
});
onSubmit($('teacherResetForm'), async data => {
  const account = teacherResetAccount;
  const errorMessage = $('teacherResetError');
  const cancel = $('cancelTeacherReset');
  errorMessage.hidden = true;
  cancel.disabled = true;
  try {
    const result = await api('/api/admin/users/' + account.id + '/temporary-password', 'POST', data);
    $('teacherReset').close();
    accounts = accounts.map(item => item.id === result.user.id ? result.user : item);
    renderAccounts();
    const trigger = [...$('accountList').querySelectorAll('button')]
      .find(control => control.getAttribute('aria-label') === 'Reset password for ' + account.full_name);
    showTeacherPassword(result, 'Temporary password reset', trigger);
  } catch (error) {
    errorMessage.textContent = error.message;
    errorMessage.hidden = false;
  } finally { cancel.disabled = false; }
});

$('copyTeacherPassword').onclick = async () => {
  const field = $('credentialPassword');
  try {
    await navigator.clipboard.writeText(field.value);
    $('credentialMessage').textContent = 'Password copied.';
  } catch {
    passwordToggles.get(field)(true);
    field.focus();
    field.select();
    $('credentialMessage').textContent = 'Password selected. Use your device’s copy command.';
  }
};
$('teacherCredentials').addEventListener('close', () => {
  if ($('teacherCredentials').open) return;
  $('credentialEmail').value = '';
  $('credentialPassword').value = '';
  credentialsTrigger?.focus();
  credentialsTrigger = null;
});

function humanAction(action) {
  const [subject, verb] = action.split('.');
  return roleSentence(subject) + ' ' + verb.replaceAll('_', ' ');
}
function roleSentence(value) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
function showLogs(page = 1, focus = false) {
  switchPanel('logsView');
  const list = $('logsList');
  const pagination = $('logsPagination');
  list.replaceChildren();
  pagination.hidden = true;
  return load('Loading activity logs…', () => api('/api/admin/logs?page=' + page), result => {
    const logs = result.items;
    if (!logs.length) list.append(element('p', 'There is no recorded activity yet.', 'empty'));
    for (const log of logs) {
      const row = element('div', undefined, 'admin-row');
      const info = element('div');
      info.append(element('strong', humanAction(log.action)), element('span', log.target_label + ' · ' + log.actor_name, 'meta'));
      row.append(info, element('time', date(log.created_at, true), 'meta log-time'));
      list.append(row);
    }
    if (result.totalPages) {
      const first = (result.page - 1) * result.pageSize + 1;
      const last = first + logs.length - 1;
      $('logsPage').textContent = 'Page ' + result.page + ' of ' + result.totalPages + ' · ' + first + '–' + last + ' of ' + result.total + ' entries';
      $('logsPrevious').disabled = result.page <= 1;
      $('logsNext').disabled = result.page >= result.totalPages;
      $('logsPrevious').onclick = () => showLogs(result.page - 1, true);
      $('logsNext').onclick = () => showLogs(result.page + 1, true);
      pagination.hidden = false;
    }
    if (focus) {
      $('logsHeading').scrollIntoView({ block: 'start' });
      $('logsHeading').focus({ preventScroll: true });
    }
  });
}
function showProfile() {
  const form = $('profileForm');
  for (const key of ['full_name', 'email', 'student_id', 'course', 'year_level', 'department']) {
    if (form.elements[key]) form.elements[key].value = user[key] ?? '';
  }
  $('profileEmail').hidden = user.role === 'administrator';
  $('profileStudent').hidden = user.role !== 'student';
  $('profileDepartment').hidden = user.role !== 'teacher';
  switchPanel('profileView');
}
function showPassword() {
  if ($('passwordView').hidden) {
    $('passwordForm').reset();
    hidePasswords($('passwordForm'));
  }
  $('temporaryMessage').hidden = !user.must_change_password;
  switchPanel('passwordView');
  $('passwordForm').elements.current_password.focus();
}
function updateWelcome() {
  $('welcome').textContent = 'Welcome, ' + user.full_name + '.';
}
onSubmit($('profileForm'), async data => {
  user = await api('/api/profile', 'PUT', data);
  updateWelcome();
  showProfile();
  notify('Profile updated.');
});
function validatePassword(value) {
  if (typeof value !== 'string' || value.length < 8 || value.length > 256 || !value.trim()
    || !/[a-zA-Z]/.test(value) || !/[^a-zA-Z\s]/.test(value) || new Set(value).size < 4) {
    throw Error('Use at least 8 characters with letters, a number or symbol, and no single-character repeats.');
  }
}
onSubmit($('passwordForm'), async data => {
  validatePassword(data.new_password);
  if (data.new_password !== data.confirmation) throw Error('The new passwords do not match.');
  const temporary = user.must_change_password;
  user = await api('/api/password', 'POST', { current_password: data.current_password, new_password: data.new_password });
  $('passwordForm').reset();
  hidePasswords($('passwordForm'));
  if (temporary) {
    rememberNotice('Password updated.');
    location.replace(user.redirect);
  } else notify('Password updated.');
});
onSubmit($('loginForm'), async data => {
  const session = await api('/api/login', 'POST', data);
  location.assign(session.redirect);
});
onSubmit($('registerForm'), async data => {
  validatePassword(data.password);
  if (data.password !== data.confirm_password) throw Error('Passwords do not match.');
  const { confirm_password, ...payload } = data;
  const session = await api('/api/register', 'POST', payload);
  location.assign(session.redirect);
});

async function logout() {
  try {
    await api('/api/logout', 'POST', {});
    location.assign('/');
  } catch (error) { notify(error.message, true); }
}
function publicMenu() {
  $('mainNav').hidden = false;
  $('mainNav').append(link('Sign in', '/login', 'button outline'));
}
function renderWorkspace() {
  $('topNav').hidden = false;
  $('workspaceFooter').hidden = false;
  $('workspace').hidden = false;
  $('mainNav').hidden = false;
  $('mainNav').append(button('Sign out', logout));
  $('roleLabel').textContent = roleLabels[user.role] + ' portal';
  $('workspaceTitle').textContent = roleLabels[user.role] + ' dashboard';
  document.title = 'UAnnounce | ' + roleLabels[user.role] + ' Dashboard';
  updateWelcome();
  if (user.must_change_password) return showPassword();

  if (user.role === 'student') {
    renderFilters();
    $('search').addEventListener('input', renderFeed);
    menuItem('Announcements', 'feedView', showFeed);
  } else {
    const isAdmin = user.role === 'administrator';
    $('manageTitle').textContent = isAdmin ? 'Manage announcements' : 'My announcements';
    menuItem(isAdmin ? 'Overview' : 'My announcements', 'manageView', showManagement);
    if (isAdmin) {
      menuItem('Students', 'student', () => showAccounts('student'));
      menuItem('Teachers', 'teacher', () => showAccounts('teacher'));
      menuItem('Activity logs', 'logsView', () => showLogs());
    }
  }
  menuItem('My profile', 'profileView', showProfile);
  menuItem('Change password', 'passwordView', showPassword);
  if (user.role === 'student') return showFeed();
  return showManagement();
}

async function markHostedPreview() {
  if (!location.hostname.endsWith('.vercel.app')) return;
  const status = await fetch('/health').then(r => r.json()).catch(() => null);
  if (status?.mode === 'neon-demo') {
    for (const id of ['loginForm', 'registerForm']) {
      const message = element('p', 'Temporary testing site. Use sample accounts and fictional student information only.', 'meta');
      $(id).before(message);
    }
    return;
  }
  for (const id of ['loginForm', 'registerForm']) {
    const form = $(id);
    const message = element('p', 'Design preview only. Sign-in and registration are unavailable until cloud services are connected. Do not enter real credentials.', 'meta');
    message.setAttribute('role', 'status');
    form.before(message);
    for (const control of form.querySelectorAll('input, select, button')) control.disabled = true;
    form.onsubmit = event => event.preventDefault();
  }
}

function isAuthRoute(route) {
  return ['/', '/login', '/register'].includes(route.replace(/\/$/, '') || '/');
}
function showAuthRoute(route) {
  const registering = route.replace(/\/$/, '') === '/register';
  const wasRegistering = !$('registration').hidden;
  if (registering !== wasRegistering) {
    const previousForm = $(registering ? 'loginForm' : 'registerForm');
    for (const field of previousForm.querySelectorAll('input[autocomplete="current-password"], input[autocomplete="new-password"]')) field.value = '';
    hidePasswords(previousForm);
    $('notice').hidden = true;
  }
  document.title = registering ? 'UAnnounce | Register' : 'UAnnounce | Log in';
  $('authShell').hidden = false;
  $('landing').hidden = registering;
  $('registration').hidden = !registering;
  const active = $(registering ? 'tabRegister' : 'tabLogin');
  const inactive = $(registering ? 'tabLogin' : 'tabRegister');
  active.setAttribute('aria-current', 'page');
  inactive.removeAttribute('aria-current');
}

async function start() {
  for (const field of document.querySelectorAll('input[type=password]')) addPasswordToggle(field);
  fillYears($('registerForm').elements.year_level);
  fillYears($('profileForm').elements.year_level);
  const route = location.pathname.replace(/\/$/, '') || '/';
  if (isAuthRoute(route)) {
    showAuthRoute(route);
    void markHostedPreview();
    $('authShell').addEventListener('click', event => {
      const link = event.target.closest('a[href]');
      if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = new URL(link.href, location.href);
      if (target.origin !== location.origin || !isAuthRoute(target.pathname)) return;
      event.preventDefault();
      if (target.pathname !== location.pathname) history.pushState(null, '', target.pathname);
      showAuthRoute(target.pathname);
    });
    window.addEventListener('popstate', () => {
      if (isAuthRoute(location.pathname)) showAuthRoute(location.pathname);
      else location.reload();
    });
    return;
  }
  $('topNav').hidden = false;
  $('workspaceFooter').hidden = false;
  $('workspace').hidden = false;
  panelStatus('Loading your dashboard…');
  try {
    user = await api('/api/session');
    if (!user.role) return location.replace('/login');
    const previousNotice = sessionStorage.getItem('uannounceNotice');
    if (previousNotice) {
      sessionStorage.removeItem('uannounceNotice');
      notify(previousNotice);
    }
    await renderWorkspace();
  } catch (error) {
    panelStatus(error.message);
  }
}
start();
