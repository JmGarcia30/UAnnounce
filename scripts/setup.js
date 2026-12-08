const fs = require('node:fs');
const crypto = require('node:crypto');
const { makeStore, hashPassword } = require('../store');

if (!fs.existsSync('.env')) fs.copyFileSync('.env.example', '.env');
process.env.APP_MODE = 'local';

async function setup() {
  const store = makeStore();
  if (!await store.findLogin('admin')) {
    const password = crypto.randomBytes(18).toString('base64url');
    await store.createUser({ username: 'admin', full_name: 'ClassBoard Admin', role: 'administrator',
      password_hash: await hashPassword(password) });
    console.log('Demo admin username: admin\nDemo admin password: ' + password + '\nSave this password privately.');
  } else {
    console.log('Existing demo admin preserved.');
  }
  if (!(await store.list()).length) {
    for (const [title, category, content] of [
      ['Midterm examination schedule', 'Academic', 'Please check your assigned classroom and examination schedule with your instructor.'],
      ['Campus cloud architecture seminar', 'Events', 'IT students are invited to attend the campus seminar. Further details will be announced.'],
      ['Welcome to ClassBoard', 'General', 'Your central hub for official school announcements and campus updates.']
    ]) {
      await store.create({ title, category, content, status: 'published', attachment_key: null,
        attachment_name: null, attachment_type: null });
    }
  }
  console.log('Local demo ready. Run npm start.');
}
setup().catch(error => { console.error(error.message); process.exitCode = 1; });
