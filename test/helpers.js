const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { hashPassword } = require('../store');

const workspace = path.join(__dirname, '..');
const adminPassword = 'integration-only-admin';
const studentPassword = 'integration-only-student';
const teacherPassword = 'integration-only-teacher';
const legacyPostId = '63c12715-4d68-4c88-82a4-7e516ae23d05';
const stamp = '2025-06-01T02:00:00.000Z';
const legacyAttachment = Buffer.from('%PDF-1.4\nLegacy fixture\n%%EOF\n');
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z5FgAAAAASUVORK5CYII=', 'base64');

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'classboard-test-'));
  const attachmentDir = path.join(dir, 'attachments');
  fs.mkdirSync(attachmentDir);
  fs.writeFileSync(path.join(attachmentDir, 'legacy-file'), legacyAttachment);
  const dbFile = path.join(dir, 'db.json');
  const legacy = {
    admins: [{ username: 'admin', password_hash: await hashPassword(adminPassword) }],
    posts: [{ id: legacyPostId, title: 'Legacy campus notice', category: 'General', content: 'Original announcement.',
      status: 'published', created_at: stamp, updated_at: stamp, attachment_key: 'legacy-file',
      attachment_name: 'original.pdf', attachment_type: 'application/pdf' }]
  };
  fs.writeFileSync(dbFile, JSON.stringify(legacy));

  const probe = net.createServer();
  await new Promise((resolve, reject) => probe.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const origin = 'http://localhost:' + port;
  let child;
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  async function start() {
    child = spawn(process.execPath, ['server.js'], {
      cwd: workspace, env: { ...process.env, APP_MODE: 'local', HOST: '127.0.0.1', PORT: String(port),
        DATA_DIR: dir, PUBLIC_ORIGIN: origin, SCHOOL_EMAIL_DOMAIN: 'school.test' }, stdio: 'pipe'
    });
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('Server startup timed out')), 8000);
      child.stdout.on('data', chunk => {
        if (String(chunk).includes('listening')) { clearTimeout(timeout); resolve(); }
      });
      child.once('exit', code => { clearTimeout(timeout); reject(Error('Server exited during startup (' + code + ')')); });
      child.once('error', error => { clearTimeout(timeout); reject(error); });
    });
  }
  async function close() {
    await stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  try { await start(); } catch (error) { await close(); throw error; }
  return { origin, dir, attachmentDir, dbFile, legacy, start, stop, close };
}

function client(fixture) {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async request(route, method = 'GET', input, options = {}) {
      const headers = { Origin: fixture.origin, ...(cookie ? { Cookie: cookie } : {}), ...options.headers };
      if (input !== undefined) headers['Content-Type'] = 'application/json';
      const response = await fetch(fixture.origin + route, {
        method, redirect: options.redirect || 'manual', headers, body: input === undefined ? undefined : JSON.stringify(input)
      });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';')[0];
      return response;
    }
  };
}
module.exports = { fixture, client, adminPassword, studentPassword, teacherPassword, legacyPostId, legacyAttachment, image };
