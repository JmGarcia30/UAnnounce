const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);

const categories = ['Academic', 'Events', 'Emergency', 'General'];
const now = () => new Date().toISOString();

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await scrypt(password, salt, 64);
  return salt + ':' + hash.toString('hex');
}

async function checkPassword(password, saved) {
  const [salt, hex] = saved.split(':');
  const expected = Buffer.from(hex, 'hex');
  const actual = await scrypt(password, salt, 64);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function account(input) {
  return {
    id: crypto.randomUUID(), username: null, email: null, student_id: null,
    course: null, year_level: null, department: null, active: true,
    must_change_password: false, auth_version: 0, created_at: now(), ...input
  };
}

function logEntry(actor, action, target, label) {
  return {
    id: crypto.randomUUID(), actor_id: actor?.id || null,
    actor_name: actor?.full_name || 'System', action, target_id: target, target_label: label, created_at: now()
  };
}

function announcementAction(old, post) {
  if (old?.status === post.status) return 'announcement.updated';
  if (post.status === 'published') return 'announcement.published';
  if (post.status === 'archived') return 'announcement.archived';
  return old ? 'announcement.drafted' : 'announcement.created';
}

function ownedBy(post, actor) {
  return post && (actor.role === 'administrator' || post.author_id === actor.id);
}

function conflict() {
  return Object.assign(new Error('An account already uses that email, student ID, or username.'), { code: 409 });
}

function staleSession() {
  return Object.assign(new Error('Please sign in again.'), { code: 401 });
}

function localStore() {
  const dir = path.resolve(process.env.DATA_DIR || '.data');
  const file = path.join(dir, 'db.json');
  const blobs = path.join(dir, 'attachments');
  fs.mkdirSync(blobs, { recursive: true, mode: 0o700 });
  function write(db) {
    const temp = file + '.' + crypto.randomUUID();
    try {
      fs.writeFileSync(temp, JSON.stringify(db, null, 2), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  if (fs.existsSync(file)) {
    const old = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (old.version === undefined) {
      if (!Array.isArray(old.admins) || !Array.isArray(old.posts)) throw Error('Unexpected legacy database structure.');
      const backup = path.join(dir, 'db.v1.backup.json');
      if (!fs.existsSync(backup)) fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
      const { admins, posts, ...metadata } = old;
      write({
        ...metadata, version: 2, logs: [],
        users: admins.map(admin => account({ ...admin, full_name: admin.username, role: 'administrator' })),
        posts: posts.map(post => ({
          ...post, author_id: null, published_at: post.status === 'published' ? post.created_at : null
        }))
      });
    } else if (old.version !== 2) {
      throw Error('Unsupported local database version.');
    }
  }

  function read() {
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { version: 2, users: [], posts: [], logs: [] };
  }
  function change(operation) {
    const db = read();
    const result = operation(db);
    if (result !== null) write(db);
    return result;
  }
  function ensureUnique(db, input) {
    const duplicate = db.users.some(user => user.id !== input.id && ['username', 'email', 'student_id']
      .some(key => input[key] && input[key] === user[key]));
    if (duplicate) throw conflict();
  }
  function withAuthor(db, post) {
    if (!post) return null;
    const author = db.users.find(user => user.id === post.author_id);
    return { ...post, author_name: author?.full_name || 'UAnnounce', author_role: author?.role || 'administrator' };
  }
  function audit(db, actor, action, id, label) {
    db.logs.push(logEntry(actor, action, id, label));
  }
  function verifyActor(db, actor) {
    if (actor && !db.users.some(user => user.id === actor.id && user.role === actor.role && user.active
      && !user.must_change_password && user.auth_version === actor.auth_version)) throw staleSession();
  }

  return {
    async list(scope = 'all', userId) {
      const db = read();
      return db.posts.filter(post => scope === 'all' || (scope === 'published' && post.status === 'published')
        || (scope === 'own' && post.author_id === userId))
        .sort((first, second) => {
          if (scope === 'published') {
            return Number(second.category === 'Emergency') - Number(first.category === 'Emergency')
              || (second.published_at || second.created_at).localeCompare(first.published_at || first.created_at);
          }
          return second.created_at.localeCompare(first.created_at);
        }).map(post => withAuthor(db, post));
    },
    async get(id) {
      const db = read();
      return withAuthor(db, db.posts.find(post => post.id === id));
    },
    async create(input, actor) {
      return change(db => {
        verifyActor(db, actor);
        const stamp = now();
        const post = { ...input, id: crypto.randomUUID(), created_at: stamp, updated_at: stamp,
          author_id: actor?.id || null, published_at: input.status === 'published' ? stamp : null };
        db.posts.push(post);
        if (actor) audit(db, actor, announcementAction(null, post), post.id, post.title);
        return withAuthor(db, post);
      });
    },
    async update(id, input, actor) {
      return change(db => {
        verifyActor(db, actor);
        const index = db.posts.findIndex(post => post.id === id);
        const old = db.posts[index];
        if (!ownedBy(old, actor)) return null;
        const post = { ...old, ...input, updated_at: now() };
        if (input.status === 'published' && old.status !== 'published') post.published_at = post.updated_at;
        db.posts[index] = post;
        audit(db, actor, announcementAction(old, post), id, post.title);
        return withAuthor(db, post);
      });
    },
    async remove(id, actor) {
      return change(db => {
        verifyActor(db, actor);
        const index = db.posts.findIndex(post => post.id === id);
        const post = db.posts[index];
        if (!ownedBy(post, actor)) return null;
        db.posts.splice(index, 1);
        audit(db, actor, 'announcement.deleted', id, post.title);
        return post;
      });
    },
    async findLogin(login) {
      return read().users.find(user => user.email === login || user.username === login) || null;
    },
    async findUser(id) {
      return read().users.find(user => user.id === id) || null;
    },
    async listUsers() {
      return read().users.filter(user => user.role !== 'administrator')
        .sort((first, second) => first.full_name.localeCompare(second.full_name));
    },
    async listLogs(offset, limit) {
      const logs = read().logs;
      const end = Math.max(0, logs.length - offset);
      return { items: logs.slice(Math.max(0, end - limit), end).reverse(), total: logs.length };
    },
    async createUser(input, actor) {
      return change(db => {
        verifyActor(db, actor);
        const user = account(input);
        ensureUnique(db, user);
        db.users.push(user);
        audit(db, actor || user, 'account.created', user.id, user.full_name);
        return user;
      });
    },
    async updateProfile(actor, input) {
      return change(db => {
        const current = db.users.find(user => user.id === actor.id && user.active && user.auth_version === actor.auth_version);
        if (!current) return null;
        const update = { ...current, ...input };
        ensureUnique(db, update);
        Object.assign(current, input);
        audit(db, actor, 'account.profile_updated', current.id, current.full_name);
        return current;
      });
    },
    async setPassword(actor, password_hash) {
      return change(db => {
        const user = db.users.find(item => item.id === actor.id && item.active && item.auth_version === actor.auth_version);
        if (!user) return null;
        Object.assign(user, { password_hash, must_change_password: false, auth_version: user.auth_version + 1 });
        audit(db, actor, 'account.password_changed', user.id, user.full_name);
        return user;
      });
    },
    async resetTeacherPassword(id, password_hash, actor) {
      return change(db => {
        verifyActor(db, actor);
        const user = db.users.find(item => item.id === id && item.role === 'teacher');
        if (!user) return null;
        Object.assign(user, { password_hash, must_change_password: true, auth_version: user.auth_version + 1 });
        audit(db, actor, 'account.password_reset', user.id, user.full_name);
        return user;
      });
    },
    async setActive(id, active, actor) {
      return change(db => {
        verifyActor(db, actor);
        const user = db.users.find(item => item.id === id && item.role !== 'administrator');
        if (!user) return null;
        if (user.active !== active) {
          user.active = active;
          user.auth_version++;
          audit(db, actor, active ? 'account.activated' : 'account.deactivated', id, user.full_name);
        }
        return user;
      });
    },
    async upload(key, buffer) {
      fs.writeFileSync(path.join(blobs, key), buffer, { mode: 0o600, flag: 'wx' });
    },
    async download(key) {
      const handle = await fs.promises.open(path.join(blobs, key));
      return handle.createReadStream();
    },
    async removeBlob(key) {
      if (key) fs.rmSync(path.join(blobs, key), { force: true });
    }
  };
}

function makeStore(override) {
  const mode = override || process.env.APP_MODE || 'local';
  if (mode === 'neon') return require('./neon-store')({ account, logEntry, announcementAction, conflict, staleSession });
  if (mode === 'local') return localStore();
  if (mode === 'azure') return require('./azure-store')({ account, logEntry, announcementAction, conflict, staleSession });
  throw Error('Invalid APP_MODE');
}

module.exports = { makeStore, hashPassword, checkPassword, categories };
