const sql = require('mssql');
const { BlobServiceClient } = require('@azure/storage-blob');
const { DefaultAzureCredential } = require('@azure/identity');

module.exports = function azureStore({ account, logEntry, announcementAction, conflict, staleSession }) {
  for (const key of ['AZURE_SQL_SERVER', 'AZURE_SQL_DATABASE', 'AZURE_SQL_USER', 'AZURE_SQL_PASSWORD']) {
    if (!process.env[key]) throw Error('Missing ' + key);
  }
  const config = {
    server: process.env.AZURE_SQL_SERVER, database: process.env.AZURE_SQL_DATABASE,
    user: process.env.AZURE_SQL_USER, password: process.env.AZURE_SQL_PASSWORD,
    connectionTimeout: 60000, requestTimeout: 60000, pool: { max: 4, min: 0 },
    options: { encrypt: true, trustServerCertificate: false }
  };
  const storageAccount = process.env.AZURE_STORAGE_ACCOUNT;
  const connectionString = process.env.AZURE_STORAGE_CONNECTION_STRING;
  if (!storageAccount && !connectionString) throw Error('Storage configuration missing');
  const blobs = connectionString ? BlobServiceClient.fromConnectionString(connectionString)
    : new BlobServiceClient('https://' + storageAccount + '.blob.core.windows.net', new DefaultAzureCredential());
  const container = blobs.getContainerClient(process.env.AZURE_STORAGE_CONTAINER || 'attachments');

  // Each operation closes its pool so idle SQL sessions can pause.
  async function connected(action) {
    const pool = new sql.ConnectionPool(config);
    pool.on('error', error => console.error('Azure SQL connection error:', error.code || error.name));
    try {
      await pool.connect();
      return await action(pool);
    } finally {
      await pool.close();
    }
  }
  async function execute(connection, statement, bind) {
    const request = connection.request();
    if (bind) bind(request);
    return (await request.query(statement)).recordset || [];
  }
  const query = (statement, bind) => connected(pool => execute(pool, statement, bind));
  async function mutate(action) {
    return connected(async pool => {
      const transaction = pool.transaction();
      await transaction.begin();
      try {
        const result = await action((statement, bind) => execute(transaction, statement, bind));
        await transaction.commit();
        return result;
      } catch (error) {
        try { await transaction.rollback(); } catch { /* The connection can already be closed. */ }
        if ([2601, 2627].includes(error.number)) throw conflict();
        throw error;
      }
    });
  }
  const uuid = (request, key, id) => request.input(key, sql.UniqueIdentifier, id);
  const string = (request, key, length, value) => request.input(key, sql.NVarChar(length), value);
  const postSelect = "SELECT a.*, COALESCE(u.full_name,N'UAnnounce') AS author_name, COALESCE(u.role,N'administrator') AS author_role FROM dbo.Announcements a LEFT JOIN dbo.Users u ON a.author_id=u.id ";
  const getPost = async (run, id) => (await run(postSelect + 'WHERE a.id=@id', request => uuid(request, 'id', id)))[0] || null;
  const addOwner = (request, actor) => uuid(request, 'owner', actor.role === 'administrator' ? null : actor.id);
  const canWrite = '(@owner IS NULL OR author_id=@owner)';
  function postFields(request, post) {
    string(request, 'title', 200, post.title);
    string(request, 'category', 50, post.category);
    string(request, 'content', sql.MAX, post.content);
    string(request, 'status', 12, post.status);
    string(request, 'attachment_key', 64, post.attachment_key);
    string(request, 'attachment_name', 255, post.attachment_name);
    string(request, 'attachment_type', 100, post.attachment_type);
  }
  function profileFields(request, input) {
    string(request, 'name', 120, input.full_name);
    string(request, 'email', 254, input.email);
    string(request, 'course', 100, input.course);
    string(request, 'department', 100, input.department);
    request.input('year', sql.TinyInt, input.year_level ?? null);
  }
  function currentActor(request, actor) {
    uuid(request, 'id', actor.id);
    request.input('version', sql.Int, actor.auth_version);
  }
  async function verifyActor(run, actor) {
    if (!actor) return;
    const rows = await run('SELECT id FROM dbo.Users WITH (UPDLOCK, HOLDLOCK) WHERE id=@id AND active=1 AND auth_version=@version AND must_change_password=0 AND role=@role', request => {
      currentActor(request, actor);
      string(request, 'role', 16, actor.role);
    });
    if (!rows.length) throw staleSession();
  }
  async function audit(run, actor, action, id, label) {
    const log = logEntry(actor, action, id, label);
    await run('INSERT dbo.ActivityLogs(id, actor_id, actor_name, action, target_id, target_label) VALUES(@id,@actor,@name,@action,@target,@label)', request => {
      uuid(request, 'id', log.id);
      uuid(request, 'actor', log.actor_id);
      uuid(request, 'target', log.target_id);
      string(request, 'name', 120, log.actor_name);
      string(request, 'action', 48, log.action);
      string(request, 'label', 200, log.target_label);
    });
  }

  return {
    async list(scope = 'all', userId) {
      if (scope === 'published') return query(postSelect + "WHERE a.status='published' ORDER BY CASE WHEN a.category='Emergency' THEN 0 ELSE 1 END, a.published_at DESC, a.created_at DESC");
      if (scope === 'own') return query(postSelect + 'WHERE a.author_id=@owner ORDER BY a.created_at DESC', request => uuid(request, 'owner', userId));
      return query(postSelect + 'ORDER BY a.created_at DESC');
    },
    async get(id) { return getPost(query, id); },
    async create(input, actor) {
      return mutate(async run => {
        await verifyActor(run, actor);
        const [inserted] = await run(`
          INSERT dbo.Announcements(title,category,content,status,attachment_key,attachment_name,attachment_type,author_id,published_at)
          OUTPUT INSERTED.id
          VALUES(@title,@category,@content,@status,@attachment_key,@attachment_name,@attachment_type,@author,
            CASE WHEN @status='published' THEN SYSUTCDATETIME() END)`, request => {
          postFields(request, input);
          uuid(request, 'author', actor?.id || null);
        });
        if (actor) await audit(run, actor, announcementAction(null, input), inserted.id, input.title);
        return getPost(run, inserted.id);
      });
    },
    async update(id, input, actor) {
      return mutate(async run => {
        await verifyActor(run, actor);
        const [updated] = await run(`
          UPDATE dbo.Announcements
          SET title=@title,category=@category,content=@content,status=@status,attachment_key=@attachment_key,
            attachment_name=@attachment_name,attachment_type=@attachment_type,updated_at=SYSUTCDATETIME(),
            published_at=CASE WHEN @status='published' AND status<>'published' THEN SYSUTCDATETIME() ELSE published_at END
          OUTPUT DELETED.status AS status
          WHERE id=@id AND ` + canWrite, request => {
          postFields(request, input);
          uuid(request, 'id', id);
          addOwner(request, actor);
        });
        if (!updated) return null;
        await audit(run, actor, announcementAction(updated, input), id, input.title);
        return getPost(run, id);
      });
    },
    async remove(id, actor) {
      return mutate(async run => {
        await verifyActor(run, actor);
        const [post] = await run('DELETE dbo.Announcements OUTPUT DELETED.* WHERE id=@id AND ' + canWrite, request => {
          uuid(request, 'id', id);
          addOwner(request, actor);
        });
        if (!post) return null;
        await audit(run, actor, 'announcement.deleted', id, post.title);
        return post;
      });
    },
    async findLogin(login) {
      return (await query('SELECT * FROM dbo.Users WHERE email=@login OR username=@login', request => string(request, 'login', 254, login)))[0] || null;
    },
    async findUser(id) {
      return (await query('SELECT * FROM dbo.Users WHERE id=@id', request => uuid(request, 'id', id)))[0] || null;
    },
    async listUsers() {
      return query("SELECT id,username,email,full_name,role,student_id,course,year_level,department,active,must_change_password FROM dbo.Users WHERE role<>'administrator' ORDER BY full_name");
    },
    async listLogs(offset, limit) {
      const rows = await query(`
        SELECT totals.total, entries.*
        FROM (SELECT COUNT(*) AS total FROM dbo.ActivityLogs) totals
        OUTER APPLY (
          SELECT id, actor_id, actor_name, action, target_id, target_label, created_at
          FROM dbo.ActivityLogs ORDER BY created_at DESC, id DESC
          OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY
        ) entries
        ORDER BY entries.created_at DESC, entries.id DESC`, request => {
        request.input('offset', sql.Int, offset);
        request.input('limit', sql.Int, limit);
      });
      return { items: rows.flatMap(({ total, ...entry }) => entry.id ? [entry] : []), total: rows[0]?.total ?? 0 };
    },
    async createUser(input, actor) {
      const user = account(input);
      return mutate(async run => {
        await verifyActor(run, actor);
        await run(`
          INSERT dbo.Users(id, username, email, full_name, role, password_hash, student_id, course, year_level, department, must_change_password)
          VALUES(@id,@username,@email,@name,@role,@password,@student,@course,@year,@department,@temporary)`, request => {
          uuid(request, 'id', user.id);
          string(request, 'username', 80, user.username);
          string(request, 'role', 16, user.role);
          string(request, 'password', 200, user.password_hash);
          string(request, 'student', 40, user.student_id);
          request.input('temporary', sql.Bit, user.must_change_password);
          profileFields(request, user);
        });
        await audit(run, actor || user, 'account.created', user.id, user.full_name);
        return user;
      });
    },
    async updateProfile(actor, input) {
      return mutate(async run => {
        const [user] = await run(`
          UPDATE dbo.Users SET full_name=@name,email=@email,course=@course,year_level=@year,department=@department
          OUTPUT INSERTED.* WHERE id=@id AND active=1 AND auth_version=@version`, request => {
          currentActor(request, actor);
          profileFields(request, { ...actor, ...input });
        });
        if (user) await audit(run, actor, 'account.profile_updated', actor.id, user.full_name);
        return user || null;
      });
    },
    async setPassword(actor, hash) {
      return mutate(async run => {
        const [user] = await run(`
          UPDATE dbo.Users SET password_hash=@password,must_change_password=0,auth_version=auth_version+1
          OUTPUT INSERTED.* WHERE id=@id AND active=1 AND auth_version=@version`, request => {
          currentActor(request, actor);
          string(request, 'password', 200, hash);
        });
        if (user) await audit(run, actor, 'account.password_changed', actor.id, actor.full_name);
        return user || null;
      });
    },
    async resetTeacherPassword(id, hash, actor) {
      return mutate(async run => {
        await verifyActor(run, actor);
        const [user] = await run(`
          UPDATE dbo.Users SET password_hash=@password,must_change_password=1,auth_version=auth_version+1
          OUTPUT INSERTED.* WHERE id=@id AND role='teacher'`, request => {
          uuid(request, 'id', id);
          string(request, 'password', 200, hash);
        });
        if (user) await audit(run, actor, 'account.password_reset', user.id, user.full_name);
        return user || null;
      });
    },
    async setActive(id, active, actor) {
      return mutate(async run => {
        await verifyActor(run, actor);
        const [user] = await run(`
          UPDATE dbo.Users SET active=@active,auth_version=auth_version+1
          OUTPUT INSERTED.* WHERE id=@id AND role<>'administrator' AND active<>@active`, request => {
          uuid(request, 'id', id);
          request.input('active', sql.Bit, active);
        });
        if (user) {
          await audit(run, actor, active ? 'account.activated' : 'account.deactivated', id, user.full_name);
          return user;
        }
        return (await run("SELECT * FROM dbo.Users WHERE id=@id AND role<>'administrator'", request => uuid(request, 'id', id)))[0] || null;
      });
    },
    async upload(key, buffer, type) {
      await container.getBlockBlobClient(key).uploadData(buffer, { blobHTTPHeaders: { blobContentType: type } });
    },
    async download(key) {
      return (await container.getBlobClient(key).download()).readableStreamBody;
    },
    async removeBlob(key) {
      if (key) await container.getBlobClient(key).deleteIfExists();
    }
  };
};
