const { Pool } = require('pg');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
module.exports = function ({ account, logEntry, announcementAction, conflict, staleSession }) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3, connectionTimeoutMillis: 10000, idleTimeoutMillis: 10000 });
  const now = () => new Date().toISOString();
  const ownedBy = (post, actor) => post && (actor.role === 'administrator' || post.author_id === actor.id);
  async function read() {
    const result = await pool.query('SELECT data FROM app_state WHERE id=1');
    if (!result.rows[0]) throw Error('Database not initialized');
    return result.rows[0].data;
  }
  async function change(operation) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query('SELECT data FROM app_state WHERE id=1 FOR UPDATE');
      const db = result.rows[0].data;
      const value = operation(db);
      if (value !== null) await client.query('UPDATE app_state SET data=$1 WHERE id=1', [JSON.stringify(db)]);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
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
      const db = await read();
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
      const db = await read();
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
      return (await read()).users.find(user => user.email === login || user.username === login) || null;
    },
    async findUser(id) {
      return (await read()).users.find(user => user.id === id) || null;
    },
    async listUsers() {
      return (await read()).users.filter(user => user.role !== 'administrator')
        .sort((first, second) => first.full_name.localeCompare(second.full_name));
    },
    async listLogs(offset, limit) {
      const logs = (await read()).logs;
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
      if (buffer.length > 2 * 1024 * 1024) throw Object.assign(Error('Demo attachments are limited to 2 MB.'), {code: 400});
      await pool.query('INSERT INTO app_attachments(key,content) VALUES($1,$2)', [key,buffer]);
    },
    async download(key) {
      const {rows} = await pool.query('SELECT content FROM app_attachments WHERE key=$1',[key]);
      if (!rows[0]) throw Object.assign(Error('Attachment not found'), {code: 'ENOENT'});
      return Readable.from([rows[0].content]);
    },
    async removeBlob(key) { if(key) await pool.query('DELETE FROM app_attachments WHERE key=$1',[key]); },
    async sessionSet(token, entry) {
      await pool.query('INSERT INTO app_sessions(token_hash,user_id,version,expires) VALUES($1,$2,$3,to_timestamp($4/1000.0))',[digest(token),entry.id,entry.version,entry.expires]);
    },
    async sessionGet(token) {
      if(!token) return null;
      const {rows}=await pool.query('SELECT user_id AS id,version,extract(epoch from expires)*1000 AS expires FROM app_sessions WHERE token_hash=$1 AND expires>now()',[digest(token)]);
      return rows[0] || null;
    },
    async sessionDelete(token) { if(token) await pool.query('DELETE FROM app_sessions WHERE token_hash=$1',[digest(token)]); },
    async sessionInvalidate(id) { await pool.query('DELETE FROM app_sessions WHERE user_id=$1',[id]); },
    async throttle(key,limit) {
      const {rows}=await pool.query("INSERT INTO app_attempts(key,count,expires) VALUES($1,1,now()+interval '15 minutes') ON CONFLICT(key) DO UPDATE SET count=CASE WHEN app_attempts.expires<=now() THEN 1 ELSE app_attempts.count+1 END, expires=CASE WHEN app_attempts.expires<=now() THEN now()+interval '15 minutes' ELSE app_attempts.expires END RETURNING count",[key]);
      if(rows[0].count>limit) throw Object.assign(Error('Too many attempts. Try again in 15 minutes.'),{code:429});
    },
    async resetThrottle(key) { await pool.query('DELETE FROM app_attempts WHERE key=$1',[key]); }
  };
};
function digest(token) { return crypto.createHash('sha256').update(token).digest('hex'); }
