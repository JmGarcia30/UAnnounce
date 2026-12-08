const { makeStore, hashPassword } = require('../store');
const crypto = require('node:crypto');

async function initAdmin() {
  const username = (process.argv[2] || 'admin').toLowerCase();
  if (!/^[a-z0-9_.-]{3,80}$/.test(username)) throw Error('Invalid username');
  const store = makeStore();
  if (await store.findLogin(username)) throw Error('Account already exists; no changes made.');
  const password = crypto.randomBytes(18).toString('base64url');
  await store.createUser({ username, full_name: username, role: 'administrator', password_hash: await hashPassword(password) });
  console.log('Username: ' + username + '\nPassword: ' + password + '\nSave securely; do not screenshot.');
}
initAdmin().catch(error => { console.error(error.message); process.exitCode = 1; });
