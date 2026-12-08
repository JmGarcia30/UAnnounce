const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { makeStore, checkPassword, hashPassword, categories } = require('./store');

const hosted = process.env.VERCEL === '1';
const neon = hosted && Boolean(process.env.DATABASE_URL);
const preview = (hosted && !neon) || (!hosted && process.env.APP_MODE === 'preview');
const azure = !hosted && !preview && process.env.APP_MODE === 'azure';
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
const origin = new URL(hosted ? 'https://' + (process.env.VERCEL_PROJECT_PRODUCTION_URL || 'u-announce.vercel.app') : (process.env.PUBLIC_ORIGIN || 'http://localhost:' + port)).origin;
if (azure && !origin.startsWith('https://')) throw Error('Azure mode requires HTTPS PUBLIC_ORIGIN');
const allowedOrigins = new Set([origin]);
if (!azure && !hosted) {
  allowedOrigins.add('http://localhost:' + port);
  allowedOrigins.add('http://127.0.0.1:' + port);
}
for (const extra of (process.env.ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean)) {
  allowedOrigins.add(new URL(extra).origin);
}
const schoolDomain = process.env.SCHOOL_EMAIL_DOMAIN?.trim().toLowerCase();
const store = preview ? null : makeStore(neon ? 'neon' : undefined);
const sessions = new Map();
const attempts = new Map();
const mutationLocks = new Set();
const sessionSeconds = 8 * 60 * 60;
const maxFile = 10 * 1024 * 1024;
const staff = ['teacher', 'administrator'];
const dashboards = { student: '/student', teacher: '/teacher', administrator: '/admin' };
const statuses = ['draft', 'published', 'archived'];
const attachmentTypes = ['application/pdf', 'image/png', 'image/jpeg'];
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const emptyAttachment = { attachment_key: null, attachment_name: null, attachment_type: null };
const fileTypes = {
  '/app.js': 'text/javascript; charset=utf-8',
  '/style.css': 'text/css; charset=utf-8',
  '/favicon.svg': 'image/svg+xml; charset=utf-8',
  '/favicon.png': 'image/png',
  '/uannounce-logo.png': 'image/png',
  '/campus.jpg': 'image/jpeg',
  '/fonts/poppins-400.woff2': 'font/woff2',
  '/fonts/poppins-500.woff2': 'font/woff2',
  '/fonts/poppins-600.woff2': 'font/woff2',
  '/fonts/poppins-700.woff2': 'font/woff2'
};
let fakeHash;

function fail(code, message) {
  throw Object.assign(Error(message), { code });
}
function json(res, code, value) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
function redirect(res, target) {
  res.writeHead(302, { Location: target, 'Cache-Control': 'no-store' });
  res.end();
}
function cookie(token, age) {
  return 'cb_session=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + age + ((azure || hosted) ? '; Secure' : '');
}
function tokenOf(req) {
  return (req.headers.cookie || '').match(/(?:^|;\s*)cb_session=([a-f0-9]{64})(?:;|$)/)?.[1];
}
async function invalidateUser(id) {
  if (neon) return store.sessionInvalidate(id);
  for (const [token, session] of sessions) {
    if (session.id === id) sessions.delete(token);
  }
}
async function issueSession(req, res, user) {
  if (neon) {
    await store.sessionDelete(tokenOf(req));
    const token = crypto.randomBytes(32).toString('hex');
    await store.sessionSet(token, { id: user.id, version: user.auth_version, expires: Date.now() + sessionSeconds * 1000 });
    res.setHeader('Set-Cookie', cookie(token, sessionSeconds));
    return;
  }
  sessions.delete(tokenOf(req));
  const now = Date.now();
  for (const [key, session] of sessions) {
    if (session.expires <= now) sessions.delete(key);
  }
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { id: user.id, version: user.auth_version, expires: now + sessionSeconds * 1000 });
  res.setHeader('Set-Cookie', cookie(token, sessionSeconds));
}
async function sessionUser(req) {
  const token = tokenOf(req);
  const entry = neon ? await store.sessionGet(token) : sessions.get(token);
  if (entry?.expires > Date.now()) {
    const user = await store.findUser(entry.id);
    if ((neon || sessions.get(token) === entry) && user?.active && user.auth_version === entry.version) return user;
  }
  if (token) { if (neon) await store.sessionDelete(token); else sessions.delete(token); }
  return null;
}
async function authenticated(req, roles, allowTemporary = false) {
  const user = await sessionUser(req);
  if (!user) fail(401, 'Please sign in.');
  if (user.must_change_password && !allowTemporary) fail(428, 'Change your temporary password to continue.');
  if (roles && !roles.includes(user.role)) fail(403, 'You do not have permission to do that.');
  return user;
}
function destination(user) {
  return user.must_change_password ? '/change-password' : dashboards[user.role];
}

function userResponse(user) {
  const { id, username, email, full_name, role, student_id, course, year_level, department, active, must_change_password } = user;
  return { id, username, email, full_name, role, student_id, course, year_level, department, active, must_change_password, redirect: destination(user) };
}

async function rateLimit(req, action, limit) {
  const remote = req.socket.remoteAddress;
  const ip = azure && remote === '127.0.0.1' ? (req.headers['x-real-ip'] || remote) : remote;
  const key = action + ':' + (hosted ? String(req.headers['x-vercel-forwarded-for'] || ip).split(',')[0].trim() : ip);
  if (neon) { await store.throttle(key, limit); return key; }
  const now = Date.now();
  for (const [id, attempt] of attempts) if (attempt.until <= now) attempts.delete(id);
  const attempt = attempts.get(key) || { count: 0, until: now + 15 * 60 * 1000 };
  if (attempt.count >= limit) fail(429, 'Too many attempts. Try again in 15 minutes.');
  attempt.count++;
  attempts.set(key, attempt);
  return key;
}

async function body(req, limit = 4096) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) fail(415, 'Expected JSON.');
  if (Number(req.headers['content-length']) > limit) fail(413, 'Request body is too large.');
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) fail(413, 'Request body is too large.');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks));
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'Invalid JSON.');
    return value;
  } catch {
    fail(400, 'Invalid JSON.');
  }
}
const trim = value => typeof value === 'string' ? value.trim().toWellFormed() : '';
function field(value, label, max) {
  const text = trim(value);
  if (!text || text.length > max || /[\x00-\x1f\x7f]/.test(text)) fail(400, 'Enter a valid ' + label + '.');
  return text;
}
function email(value) {
  const address = trim(value).toLowerCase();
  if (address.length > 254 || !/^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(address)
    || address.split('@')[0].length > 64) fail(400, 'Enter a valid school email address.');
  if (schoolDomain && address.split('@')[1] !== schoolDomain) fail(400, 'Use your ' + schoolDomain + ' email address.');
  return address;
}
function newPassword(value) {
  if (typeof value !== 'string' || value.length < 8 || value.length > 256 || !value.trim()
    || !/[a-zA-Z]/.test(value) || !/[^a-zA-Z\s]/.test(value) || new Set(value).size < 4) {
    fail(400, 'Use at least 8 characters with letters, a number or symbol, and no single-character repeats.');
  }
  return value;
}
function profile(role, input) {
  const fields = { full_name: field(input.full_name, 'full name', 120) };
  if (role === 'administrator') return fields;
  fields.email = email(input.email);
  if (role === 'teacher') {
    fields.department = trim(input.department) ? field(input.department, 'department', 100) : null;
    return fields;
  }
  fields.course = field(input.course, 'course', 100);
  if (!/^[1-4]$/.test(String(input.year_level))) fail(400, 'Select a year level from 1st to 4th year.');
  fields.year_level = Number(input.year_level);
  return fields;
}
function postFields(input) {
  const title = field(input.title, 'title', 200);
  const content = trim(input.content);
  if (!content || content.length > 12000 || !categories.includes(input.category) || !statuses.includes(input.status)) {
    fail(400, 'Enter a valid category, status, and announcement.');
  }
  return { title, content, category: input.category, status: input.status };
}
function attachment(input) {
  if (input.attachment == null) return null;
  if (typeof input.attachment !== 'object' || Array.isArray(input.attachment)) fail(400, 'Invalid attachment.');
  const { name, base64 } = input.attachment;
  if (typeof name !== 'string' || !name.trim() || name.length > 255 || typeof base64 !== 'string'
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 !== 0) fail(400, 'Invalid attachment.');
  const buffer = Buffer.from(base64, 'base64');
  if (!buffer.length || buffer.length > maxFile) fail(400, 'File must be 1 byte–10 MB.');
  const ext = path.extname(name).toLowerCase();
  let type;
  if (ext === '.pdf' && buffer.subarray(0, 5).toString() === '%PDF-') type = 'application/pdf';
  if (ext === '.png' && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) type = 'image/png';
  if (['.jpg', '.jpeg'].includes(ext) && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) type = 'image/jpeg';
  if (!type) fail(400, 'Only PDF, PNG and JPEG files with valid headers are accepted.');
  return { buffer, key: crypto.randomUUID(), name: name.toWellFormed().replace(/[\x00-\x1f\x7f]/g, '_'), type };
}
function postResponse(post) {
  const { attachment_key, author_id, ...data } = post;
  return {
    ...data,
    author_name: data.author_role === 'administrator' ? 'UAnnounce' : data.author_name,
    attachment_url: attachment_key ? '/api/announcements/' + post.id + '/attachment' : null
  };
}
function canManage(user, row) {
  return row && (user.role === 'administrator' || (user.role === 'teacher' && row.author_id === user.id));
}
async function clean(key) {
  if (!key) return;
  try { await store.removeBlob(key); }
  catch { console.error('Attachment cleanup failed; inspect orphaned blob:', key); }
}
async function locked(id, action) {
  if (!id) return action();
  if (mutationLocks.has(id)) fail(409, 'Another update is in progress.');
  mutationLocks.add(id);
  try { return await action(); } finally { mutationLocks.delete(id); }
}
async function save(req, res, id) {
  await authenticated(req, staff);
  const input = await body(req, 14 * 1024 * 1024);
  const fields = postFields(input);
  const file = attachment(input);
  return locked(id, async () => {
    const actor = await authenticated(req, staff);
    const old = id ? await store.get(id) : null;
    if (id && !canManage(actor, old)) fail(404, 'Announcement not found.');
    let meta = old && input.removeAttachment !== true
      ? { attachment_key: old.attachment_key, attachment_name: old.attachment_name, attachment_type: old.attachment_type }
      : emptyAttachment;
    if (file) {
      try {
        await store.upload(file.key, file.buffer, file.type);
        await authenticated(req, staff);
      } catch (error) {
        await clean(file.key);
        throw error;
      }
      meta = { attachment_key: file.key, attachment_name: file.name, attachment_type: file.type };
    }
    let row;
    try {
      row = id ? await store.update(id, { ...fields, ...meta }, actor) : await store.create({ ...fields, ...meta }, actor);
    } catch (error) {
      if (file) {
        if (azure) console.error('Announcement save could not be confirmed; verify the attachment reference before removing blob:', file.key);
        else await clean(file.key);
      }
      throw error;
    }
    if (!row) {
      if (file) await clean(file.key);
      fail(404, 'Announcement not found.');
    }
    if (old?.attachment_key && old.attachment_key !== meta.attachment_key) await clean(old.attachment_key);
    return json(res, id ? 200 : 201, postResponse(row));
  });
}

async function sendAttachment(res, url, row) {
  if (!row?.attachment_key) fail(404, 'Attachment not found.');
  let stream;
  try { stream = await store.download(row.attachment_key); }
  catch (error) {
    if (error.code === 'ENOENT' || error.statusCode === 404) fail(404, 'Attachment not found.');
    throw error;
  }
  const view = url.searchParams.get('view') === '1' && attachmentTypes.includes(row.attachment_type);
  const name = encodeURIComponent(row.attachment_name.toWellFormed())
    .replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
  res.writeHead(200, {
    'Content-Type': view ? row.attachment_type : 'application/octet-stream',
    'Content-Disposition': (view ? 'inline' : 'attachment') + '; filename="attachment"; filename*=UTF-8\'\'' + name,
    'Cache-Control': 'no-store',
    'Cross-Origin-Resource-Policy': 'same-origin'
  });
  return pipeline(stream, res);
}
function sendStatic(res, file, type) {
  const cache = file === 'index.html' ? 'no-store' : /\.(woff2|png|jpg|svg)$/.test(file) ? 'public, max-age=86400' : 'no-cache';
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache });
  res.end(fs.readFileSync(path.join(__dirname, 'public', file)));
}

async function page(req, res, route) {
  if (preview) return ['/', '/login', '/register'].includes(route) ? sendStatic(res, 'index.html', 'text/html; charset=utf-8') : redirect(res, '/login');
  if (route !== '/') {
    const user = await sessionUser(req);
    if (!user && !['/login', '/register'].includes(route)) return redirect(res, '/login');
    if (user && route !== destination(user)) return redirect(res, destination(user));
  }
  return sendStatic(res, 'index.html', 'text/html; charset=utf-8');
}

async function routeRequest(req, res) {
  const url = new URL(req.url, origin);
  const route = url.pathname.replace(/\/$/, '') || '/';
  const method = req.method;
  if (!['GET', 'HEAD'].includes(method) && !allowedOrigins.has(req.headers.origin)) fail(403, 'Invalid request origin.');
  if (method === 'GET' && Object.hasOwn(fileTypes, route)) return sendStatic(res, route.slice(1), fileTypes[route]);
  if (method === 'GET' && ['/', '/login', '/register', '/student', '/teacher', '/admin', '/change-password'].includes(route)) {
    return page(req, res, route);
  }
  if (method === 'GET' && route === '/health') return json(res, 200, { status: 'ok', mode: neon ? 'neon-demo' : preview ? 'preview' : azure ? 'azure' : 'local' });
  if (preview) {
    if (method === 'GET' && route === '/api/session') return json(res, 200, { username: null, role: null, preview: true });
    return json(res, 503, { error: 'Design preview only. Cloud services are not connected.' });
  }
  if (method === 'GET' && route === '/api/session') {
    const user = await sessionUser(req);
    return json(res, 200, user ? userResponse(user) : { username: null, role: null });
  }

  if (method === 'POST' && route === '/api/login') {
    const key = await rateLimit(req, 'login', 8);
    const input = await body(req);
    const login = trim(input.login ?? input.username).toLowerCase();
    const { password } = input;
    if (!login || login.length > 254 || typeof password !== 'string' || !password || password.length > 256) {
      fail(401, 'Invalid email, username, or password.');
    }
    const user = await store.findLogin(login);
    fakeHash ||= hashPassword(crypto.randomUUID());
    const valid = await checkPassword(password, user?.password_hash || await fakeHash);
    if (!user?.active || !valid) fail(401, 'Invalid email, username, or password.');
    if (neon) await store.resetThrottle(key); else attempts.delete(key);
    await issueSession(req, res, user);
    return json(res, 200, userResponse(user));
  }
  if (method === 'POST' && route === '/api/register') {
    await rateLimit(req, 'registration', 20);
    const input = await body(req);
    const student_id = trim(input.student_id).toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9-]{1,39}$/.test(student_id)) fail(400, 'Use 2 to 40 letters, numbers, or hyphens for the student ID.');
    const student = await store.createUser({
      ...profile('student', input), student_id, role: 'student', password_hash: await hashPassword(newPassword(input.password))
    });
    await issueSession(req, res, student);
    return json(res, 201, userResponse(student));
  }
  if (method === 'POST' && route === '/api/logout') {
    if (neon) await store.sessionDelete(tokenOf(req)); else sessions.delete(tokenOf(req));
    res.setHeader('Set-Cookie', cookie('', 0));
    return json(res, 200, { ok: true });
  }
  if (method === 'PUT' && route === '/api/profile') {
    const actor = await authenticated(req);
    const updated = await store.updateProfile(actor, profile(actor.role, await body(req)));
    if (!updated) fail(401, 'Please sign in again.');
    return json(res, 200, userResponse(updated));
  }
  if (method === 'POST' && route === '/api/password') {
    const actor = await authenticated(req, undefined, true);
    await rateLimit(req, 'password:' + actor.id, 8);
    const input = await body(req);
    const next = newPassword(input.new_password);
    if (typeof input.current_password !== 'string' || input.current_password.length > 256
      || !await checkPassword(input.current_password, actor.password_hash)) fail(400, 'The current password is incorrect.');
    if (next === input.current_password) fail(400, 'Choose a different password.');
    const updated = await store.setPassword(actor, await hashPassword(next));
    if (!updated) fail(401, 'Please sign in again.');
    await invalidateUser(actor.id);
    await issueSession(req, res, updated);
    return json(res, 200, userResponse(updated));
  }
  if (route === '/api/admin/users') {
    const actor = await authenticated(req, ['administrator']);
    if (method === 'GET') return json(res, 200, (await store.listUsers()).map(userResponse));
    if (method === 'POST') {
      const fields = profile('teacher', await body(req));
      const temporary_password = crypto.randomBytes(18).toString('base64url');
      const teacher = await store.createUser({
        ...fields, role: 'teacher', must_change_password: true, password_hash: await hashPassword(temporary_password)
      }, actor);
      return json(res, 201, { user: userResponse(teacher), temporary_password });
    }
  }
  const statusMatch = route.match(/^\/api\/admin\/users\/([^/]+)\/status$/);
  if (method === 'PUT' && statusMatch && uuid.test(statusMatch[1])) {
    const actor = await authenticated(req, ['administrator']);
    const input = await body(req);
    if (typeof input.active !== 'boolean') fail(400, 'Choose an account status.');
    const user = await store.setActive(statusMatch[1], input.active, actor);
    if (!user) fail(404, 'Account not found.');
    if (!user.active) await invalidateUser(user.id);
    return json(res, 200, userResponse(user));
  }
  const resetMatch = route.match(/^\/api\/admin\/users\/([^/]+)\/temporary-password$/);
  if (method === 'POST' && resetMatch && uuid.test(resetMatch[1])) {
    const actor = await authenticated(req, ['administrator']);
    const hasBody = req.headers['content-type'] || req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0;
    const input = hasBody ? await body(req) : {};
    const temporary_password = input.temporary_password === undefined || input.temporary_password === ''
      ? crypto.randomBytes(18).toString('base64url') : newPassword(input.temporary_password);
    const user = await store.resetTeacherPassword(resetMatch[1], await hashPassword(temporary_password), actor);
    if (!user) fail(404, 'Teacher account not found.');
    await invalidateUser(user.id);
    return json(res, 200, { user: userResponse(user), temporary_password });
  }
  if (method === 'GET' && route === '/api/admin/logs') {
    await authenticated(req, ['administrator']);
    const value = url.searchParams.get('page') ?? '1';
    if (!/^[1-9]\d{0,7}$/.test(value)) fail(400, 'Choose a valid activity log page.');
    const page = Number(value);
    const pageSize = 10;
    const { items, total } = await store.listLogs((page - 1) * pageSize, pageSize);
    return json(res, 200, { items, total, page, pageSize, totalPages: Math.ceil(total / pageSize) });
  }
  if (method === 'GET' && route === '/api/announcements') {
    await authenticated(req);
    return json(res, 200, (await store.list('published')).map(postResponse));
  }

  const manager = route.match(/^\/api\/(admin|teacher)\/announcements(?:\/([^/]+))?(\/attachment)?$/);
  if (manager) {
    const [, roleRoute, rawId, file] = manager;
    const role = roleRoute === 'admin' ? 'administrator' : 'teacher';
    const actor = await authenticated(req, [role]);
    const id = rawId?.toLowerCase();
    if (rawId && !uuid.test(id)) fail(404, 'Announcement not found.');
    if (!id && method === 'GET') return json(res, 200, (await store.list(role === 'teacher' ? 'own' : 'all', actor.id)).map(postResponse));
    if (!id && method === 'POST') return save(req, res);
    if (id && !file && method === 'PUT') return save(req, res, id);
    if (id && !file && method === 'DELETE') {
      return locked(id, async () => {
        const removed = await store.remove(id, actor);
        if (!removed) fail(404, 'Announcement not found.');
        await clean(removed.attachment_key);
        return json(res, 200, { ok: true });
      });
    }
    if (id && file && method === 'GET') {
      const post = await store.get(id);
      if (!canManage(actor, post)) fail(404, 'Attachment not found.');
      return sendAttachment(res, url, post);
    }
  }
  const announcement = route.match(/^\/api\/announcements\/([^/]+)(\/attachment)?$/);
  if (method === 'GET' && announcement && uuid.test(announcement[1].toLowerCase())) {
    const actor = await authenticated(req);
    const post = await store.get(announcement[1].toLowerCase());
    if (!post || (post.status !== 'published' && !canManage(actor, post))) fail(404, 'Announcement not found.');
    if (announcement[2]) return sendAttachment(res, url, post);
    return json(res, 200, postResponse(post));
  }
  fail(404, 'Not found.');
}

async function handler(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  if (azure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  try {
    await routeRequest(req, res);
  } catch (error) {
    if (res.headersSent) { res.destroy(); return; }
    if (res.destroyed) return;
    const code = Number.isInteger(error.code) && error.code >= 400 && error.code <= 499 ? error.code : 500;
    if (code === 413) {
      res.setHeader('Connection', 'close');
      req.resume();
    }
    if (code === 500) console.error('Request failed:', error.name, error.code || '');
    json(res, code, { error: code === 500 ? 'Service temporarily unavailable. Please try again.' : error.message });
  }
}

if (hosted) {
  const app = require('express')();
  app.disable('x-powered-by');
  app.use(require('express').static(path.join(__dirname, 'public'), { index: false, redirect: false, setHeaders(res, file) {
    res.setHeader('Cache-Control', /\.(woff2|png|jpg|svg)$/.test(file) ? 'public, max-age=86400' : 'no-cache');
  } }));
  app.use(handler);
  module.exports = app;
} else {
  const server = azure ? (() => {
    const app = require('express')();
    app.disable('x-powered-by');
    app.use(handler);
    return app.listen(port, host);
  })() : http.createServer(handler).listen(port, host);
  server.on('listening', () => console.log('UAnnounce listening on ' + host + ':' + server.address().port + (azure ? ' (azure)' : ' (local)')));
}
