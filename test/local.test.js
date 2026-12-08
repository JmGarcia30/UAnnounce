const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, client, adminPassword, studentPassword, teacherPassword, legacyPostId, legacyAttachment, image } = require('./helpers');

async function response(request, status) {
  const result = await request;
  assert.equal(result.status, status);
  return result.json();
}
async function allLogs(admin) {
  const first = await response(admin.request('/api/admin/logs'), 200);
  const items = [...first.items];
  for (let page = 2; page <= first.totalPages; page++) {
    const next = await response(admin.request('/api/admin/logs?page=' + page), 200);
    assert.equal(next.page, page);
    items.push(...next.items);
  }
  assert.equal(new Set(items.map(item => item.id)).size, first.total);
  return items;
}
const registration = {
  full_name: 'Student One', student_id: 'IT-100', email: 'student@school.test',
  course: 'IT', year_level: 2, password: studentPassword
};
const draft = { title: 'Lab <b>notice</b>', content: 'Check the instructions.', category: 'Academic', status: 'draft' };

test('UAnnounce authorization, announcement lifecycle, migration and persistence', async t => {
  const app = await fixture();
  t.after(() => app.close());
  const guest = client(app);
  const admin = client(app);
  const student = client(app);
  const teacher = client(app);
  const outsider = client(app);
  let studentId;
  let teacherId;
  let publication;
  let temporaryPassword;

  await t.test('public landing and protected dashboard redirects', async () => {
    assert.equal((await guest.request('/')).status, 200);
    assert.equal((await guest.request('/admin/')).headers.get('location'), '/login');
    for (const route of ['/student', '/teacher', '/change-password']) {
      assert.equal((await guest.request(route)).headers.get('location'), '/login');
    }
    for (const route of ['/api/announcements', '/api/admin/announcements', '/api/admin/users',
      '/api/admin/logs', '/api/teacher/announcements', '/api/announcements/' + legacyPostId + '/attachment']) {
      assert.equal((await guest.request(route)).status, 401);
    }
    assert.equal((await guest.request('/api/admin/announcements', 'POST', draft)).status, 401);
    assert.equal((await guest.request('/api/login', 'POST', { username: 'admin', password: adminPassword }, { headers: { Origin: 'https://wrong.test' } })).status, 403);
  });

  await t.test('legacy migration is safe and the original admin and attachment still work', async () => {
    const original = JSON.parse(fs.readFileSync(path.join(app.dir, 'db.v1.backup.json'), 'utf8'));
    assert.deepEqual(original, app.legacy);
    assert.equal(JSON.parse(fs.readFileSync(app.dbFile)).version, 2);
    assert.equal((await admin.request('/api/login', 'POST', { username: 'admin', password: 'wrong' })).status, 401);
    const login = await admin.request('/api/login', 'POST', { username: 'admin', password: adminPassword });
    assert.equal(login.status, 200);
    assert.match(login.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
    const account = await login.json();
    assert.equal(account.role, 'administrator');
    assert.equal(account.redirect, '/admin');
    assert.equal(account.password_hash, undefined);
    assert.equal((await admin.request('/teacher')).headers.get('location'), '/admin');
    const [legacy] = await response(admin.request('/api/admin/announcements'), 200);
    assert.equal(legacy.id, legacyPostId);
    assert.equal(legacy.author_name, 'UAnnounce');
    assert.equal(legacy.published_at, app.legacy.posts[0].created_at);
    assert.equal(legacy.attachment_key, undefined);
    const download = await admin.request(legacy.attachment_url);
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), legacyAttachment);
  });

  await t.test('registration validates profiles and prevents duplicate normalized IDs and emails', async () => {
    assert.equal((await guest.request('/api/register', 'POST', { ...registration, email: 'outside@example.test' })).status, 400);
    assert.equal((await guest.request('/api/register', 'POST', { ...registration, password: 'short' })).status, 400);
    assert.equal((await guest.request('/api/register', 'POST', { ...registration, password: 'seven77' })).status, 400);
    for (const weak of ['aaaaaaaa', 'abcdefgh', '12345678', 'Password', 'aaa11111']) {
      assert.equal((await guest.request('/api/register', 'POST', { ...registration, password: weak })).status, 400);
    }
    const eightCharReg = await client(app).request('/api/register', 'POST', {
      ...registration, student_id: 'IT-808', email: 'eight@school.test', password: 'eight888'
    });
    assert.equal(eightCharReg.status, 201);
    for (const year_level of [0, 5, 6]) {
      assert.equal((await guest.request('/api/register', 'POST', { ...registration, year_level })).status, 400);
    }
    const created = await response(student.request('/api/register', 'POST', { ...registration, role: 'administrator' }), 201);
    studentId = created.id;
    assert.equal(created.role, 'student');
    assert.equal(created.redirect, '/student');
    assert.equal((await guest.request('/api/register', 'POST', { ...registration, student_id: 'it-100', email: 'other@school.test' })).status, 409);
    assert.equal((await guest.request('/api/register', 'POST', { ...registration, student_id: 'IT-101', email: 'STUDENT@SCHOOL.TEST' })).status, 409);
    assert.equal((await student.request('/admin')).headers.get('location'), '/student');
    assert.equal((await student.request('/api/admin/users', 'POST', {})).status, 403);
    assert.equal((await student.request('/api/teacher/announcements', 'POST', draft)).status, 403);
    const edited = await response(student.request('/api/profile', 'PUT', { ...registration, full_name: 'Renamed Student', student_id: 'unauthorized', active: false }), 200);
    assert.equal(edited.student_id, registration.student_id);
    assert.equal(edited.active, true);
    assert.equal(edited.full_name, 'Renamed Student');
    await response(student.request('/api/logout', 'POST', {}), 200);
    assert.equal((await student.request('/api/announcements')).status, 401);
    await response(student.request('/api/login', 'POST', { login: 'STUDENT@school.test', password: studentPassword }), 200);
  });

  await t.test('admin creates teachers and temporary passwords restrict first sessions', async () => {
    const credentials = await response(admin.request('/api/admin/users', 'POST', { full_name: 'Teacher One', email: 'teacher@school.test', department: 'IT' }), 201);
    teacherId = credentials.user.id;
    temporaryPassword = credentials.temporary_password;
    assert.equal(credentials.user.must_change_password, true);
    assert.equal((await admin.request('/api/admin/users', 'POST', { full_name: 'Conflict', email: registration.email })).status, 409);
    const login = await response(teacher.request('/api/login', 'POST', { login: 'teacher@school.test', password: temporaryPassword }), 200);
    assert.equal(login.redirect, '/change-password');
    assert.equal((await teacher.request('/teacher')).headers.get('location'), '/change-password');
    assert.equal((await teacher.request('/api/teacher/announcements')).status, 428);
    assert.equal((await teacher.request('/api/announcements/' + legacyPostId + '/attachment')).status, 428);
    const oldCookie = teacher.cookie;
    const changed = await response(teacher.request('/api/password', 'POST', { current_password: temporaryPassword, new_password: teacherPassword }), 200);
    assert.equal(changed.redirect, '/teacher');
    assert.equal((await guest.request('/api/teacher/announcements', 'GET', undefined, { headers: { Cookie: oldCookie } })).status, 401);
    assert.equal((await guest.request('/api/login', 'POST', { login: 'teacher@school.test', password: temporaryPassword })).status, 401);
    const second = await response(admin.request('/api/admin/users', 'POST', { full_name: 'Teacher Two', email: 'second@school.test' }), 201);
    await response(outsider.request('/api/login', 'POST', { login: second.user.email, password: second.temporary_password }), 200);
    await response(outsider.request('/api/password', 'POST', { current_password: second.temporary_password, new_password: teacherPassword }), 200);
  });

  await t.test('teacher ownership, draft isolation, editing, publish order and secure attachment viewing', async () => {
    const endpoint = '/api/teacher/announcements';
    assert.equal((await teacher.request('/api/admin/announcements')).status, 403);
    assert.equal((await teacher.request('/api/admin/users')).status, 403);
    assert.equal((await teacher.request(endpoint, 'POST', { ...draft, category: 'Invalid' })).status, 400);
    assert.equal((await teacher.request(endpoint, 'POST', { ...draft, attachment: false })).status, 400);
    assert.equal((await teacher.request(endpoint, 'POST', { ...draft, attachment: { name: 'bad.png', base64: legacyAttachment.toString('base64') } })).status, 400);
    publication = await response(teacher.request(endpoint, 'POST', {
      ...draft, author_id: 'forged', attachment: { name: 'notice' + String.fromCharCode(0xd800) + '.pdf', base64: legacyAttachment.toString('base64') }
    }), 201);
    assert.equal(publication.author_name, 'Teacher One');
    assert.equal(publication.author_id, undefined);
    assert.equal(publication.attachment_key, undefined);
    assert.equal(publication.published_at, null);
    assert.equal((await student.request(publication.attachment_url)).status, 404);
    assert.equal((await outsider.request(publication.attachment_url)).status, 404);
    assert.equal((await outsider.request(endpoint + '/' + publication.id, 'PUT', draft)).status, 404);
    assert.equal((await outsider.request(endpoint + '/' + publication.id, 'DELETE')).status, 404);
    assert.equal((await response(outsider.request(endpoint), 200)).length, 0);
    assert.equal((await teacher.request(endpoint + '/' + legacyPostId, 'DELETE')).status, 404);
    const draftFile = await teacher.request(endpoint + '/' + publication.id.toUpperCase() + '/attachment');
    assert.equal(draftFile.status, 200);
    assert.match(draftFile.headers.get('content-disposition'), /notice%EF%BF%BD.pdf/);
    publication = await response(teacher.request(endpoint + '/' + publication.id, 'PUT', { ...draft, status: 'published', category: 'Emergency' }), 200);
    const feed = await response(student.request('/api/announcements'), 200);
    assert.equal(feed[0].id, publication.id);
    assert.ok(publication.published_at);
    assert.equal((await guest.request(publication.attachment_url + '?view=1')).status, 401);
    const inline = await student.request(publication.attachment_url + '?view=1');
    assert.equal(inline.status, 200);
    assert.equal(inline.headers.get('content-type'), 'application/pdf');
    assert.match(inline.headers.get('content-disposition'), /^inline/);
    assert.deepEqual(Buffer.from(await inline.arrayBuffer()), legacyAttachment);
    const downloaded = await student.request(publication.attachment_url);
    assert.match(downloaded.headers.get('content-disposition'), /^attachment/);
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), legacyAttachment);
  });

  await t.test('administrator edits any post, archiving removes access and attachments clean up', async () => {
    const official = await response(admin.request('/api/admin/announcements', 'POST', draft), 201);
    assert.equal(official.author_name, 'UAnnounce');
    assert.equal(official.author_role, 'administrator');
    await response(admin.request('/api/admin/announcements/' + official.id, 'DELETE'), 200);
    const endpoint = '/api/admin/announcements/' + publication.id;
    const edit = await response(admin.request(endpoint, 'PUT', { ...draft, title: 'Edited by Admin', status: 'archived',
      attachment: { name: 'replacement.png', base64: image.toString('base64') } }), 200);
    assert.equal(edit.author_name, 'Teacher One');
    assert.equal((await student.request(edit.attachment_url)).status, 404);
    const replacement = await teacher.request(edit.attachment_url + '?view=1');
    assert.equal(replacement.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await replacement.arrayBuffer()), image);
    assert.equal(fs.readdirSync(app.attachmentDir).length, 2);
    await response(admin.request(endpoint, 'PUT', { ...draft, status: 'archived', removeAttachment: true }), 200);
    assert.equal((await admin.request(edit.attachment_url)).status, 404);
    assert.equal(fs.readdirSync(app.attachmentDir).length, 1);
    await response(admin.request(endpoint, 'PUT', { ...draft, status: 'archived',
      attachment: { name: 'replacement.png', base64: image.toString('base64') } }), 200);
    const db = JSON.parse(fs.readFileSync(app.dbFile, 'utf8'));
    const activeFile = db.posts.find(post => post.id === publication.id).attachment_key;
    fs.rmSync(path.join(app.attachmentDir, activeFile));
    assert.equal((await admin.request(edit.attachment_url)).status, 404);
    await response(admin.request(endpoint, 'PUT', { ...draft, status: 'archived',
      attachment: { name: 'replacement.png', base64: image.toString('base64') } }), 200);
    await response(admin.request(endpoint, 'DELETE'), 200);
    assert.deepEqual(fs.readdirSync(app.attachmentDir), ['legacy-file']);
  });

  await t.test('only administrators can reissue a teacher password and it revokes the old credentials', async () => {
    const route = '/api/admin/users/' + teacherId + '/temporary-password';
    assert.equal((await guest.request(route, 'POST')).status, 401);
    assert.equal((await teacher.request(route, 'POST')).status, 403);
    assert.equal((await admin.request('/api/admin/users/' + studentId + '/temporary-password', 'POST')).status, 404);
    assert.equal((await admin.request(route, 'POST', { temporary_password: 'short' })).status, 400);
    const reset = await response(admin.request(route, 'POST'), 200);
    assert.equal(reset.user.must_change_password, true);
    assert.equal((await teacher.request('/api/teacher/announcements')).status, 401);
    assert.equal((await teacher.request('/api/login', 'POST', { login: 'teacher@school.test', password: teacherPassword })).status, 401);
    const login = await response(teacher.request('/api/login', 'POST', { login: 'teacher@school.test', password: reset.temporary_password }), 200);
    assert.equal(login.redirect, '/change-password');
    assert.equal((await teacher.request('/api/teacher/announcements')).status, 428);
    const updated = await response(teacher.request('/api/password', 'POST', {
      current_password: reset.temporary_password, new_password: teacherPassword
    }), 200);
    assert.equal(updated.redirect, '/teacher');
    const logs = await allLogs(admin);
    assert.ok(logs.some(log => log.action === 'account.password_reset' && log.target_id === teacherId));
    assert.ok(!JSON.stringify(logs).includes(reset.temporary_password));
  });

  await t.test('deactivation revokes all sessions, reactivation does not restore them, and changes are audited', async () => {
    const old = teacher.cookie;
    await response(admin.request('/api/admin/users/' + teacherId + '/status', 'PUT', { active: false }), 200);
    assert.equal((await teacher.request('/api/teacher/announcements')).status, 401);
    assert.equal((await teacher.request('/api/login', 'POST', { login: 'teacher@school.test', password: teacherPassword })).status, 401);
    await response(admin.request('/api/admin/users/' + teacherId + '/status', 'PUT', { active: true }), 200);
    assert.equal((await guest.request('/api/session', 'GET', undefined, { headers: { Cookie: old } }).then(result => result.json())).role, null);
    await response(teacher.request('/api/login', 'POST', { login: 'teacher@school.test', password: teacherPassword }), 200);
    await response(admin.request('/api/admin/users/' + studentId + '/status', 'PUT', { active: false }), 200);
    assert.equal((await student.request('/api/announcements')).status, 401);
    await response(admin.request('/api/admin/users/' + studentId + '/status', 'PUT', { active: true }), 200);
    const logs = await allLogs(admin);
    for (const action of ['account.created', 'account.deactivated', 'account.activated', 'account.password_changed',
      'account.profile_updated', 'announcement.published', 'announcement.archived', 'announcement.deleted']) {
      assert.ok(logs.some(log => log.action === action), action);
    }
    assert.ok(!JSON.stringify(logs).includes(temporaryPassword));
  });

  await t.test('activity logs are paginated without skipping or repeating older entries', async () => {
    assert.equal((await teacher.request('/api/admin/logs?page=2')).status, 403);
    assert.equal((await admin.request('/api/admin/logs?page=0')).status, 400);
    assert.equal((await admin.request('/api/admin/logs?page=1.5')).status, 400);
    const first = await response(admin.request('/api/admin/logs?page=1'), 200);
    const second = await response(admin.request('/api/admin/logs?page=2'), 200);
    assert.equal(first.pageSize, 10);
    assert.equal(first.items.length, first.pageSize);
    assert.ok(first.totalPages >= 2);
    assert.ok(second.items.length > 0);
    assert.ok(first.items.at(-1).created_at >= second.items[0].created_at);
    const logs = await allLogs(admin);
    assert.equal(logs.length, first.total);
    assert.ok(logs.some(log => log.target_label === 'Teacher One' && log.action === 'account.created'));
  });

  await t.test('sessions expire on restart while posts, blobs, accounts and audit records persist', async () => {
    await app.stop();
    await app.start();
    assert.equal((await admin.request('/api/admin/announcements')).status, 401);
    assert.equal((await teacher.request('/api/teacher/announcements')).status, 401);
    const account = await response(student.request('/api/login', 'POST', { login: registration.email, password: studentPassword }), 200);
    assert.equal(account.full_name, 'Renamed Student');
    const feed = await response(student.request('/api/announcements'), 200);
    assert.deepEqual(feed.map(post => post.id), [legacyPostId]);
    assert.deepEqual(Buffer.from(await (await student.request(feed[0].attachment_url)).arrayBuffer()), legacyAttachment);
    await response(admin.request('/api/login', 'POST', { login: 'admin', password: adminPassword }), 200);
    assert.ok((await response(admin.request('/api/admin/logs'), 200)).items.length > 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(app.dir, 'db.v1.backup.json'))), app.legacy);
  });

  await t.test('bounded fixed and streaming login bodies and repeated login throttling', async () => {
    const endpoint = app.origin + '/api/login';
    const payload = JSON.stringify({ login: 'admin', password: 'k'.repeat(5000) });
    const options = { method: 'POST', headers: { Origin: app.origin, 'Content-Type': 'application/json' } };
    const fixed = await fetch(endpoint, { ...options, body: payload });
    assert.equal(fixed.status, 413);
    assert.match((await fixed.json()).error, /too large/);
    const chunks = async function* () { yield payload.slice(0, 3500); yield payload.slice(3500); };
    const streamed = await fetch(endpoint, { ...options, body: chunks(), duplex: 'half' });
    assert.equal(streamed.status, 413);
    assert.match((await streamed.json()).error, /too large/);
    await response(admin.request('/api/login', 'POST', { login: 'admin', password: adminPassword }), 200);
    for (let i = 0; i < 8; i++) assert.equal((await guest.request('/api/login', 'POST', { login: 'admin', password: 'bad' })).status, 401);
    assert.equal((await guest.request('/api/login', 'POST', { login: 'admin', password: adminPassword })).status, 429);
    assert.equal((await guest.request('/health')).status, 200);
  });
});
