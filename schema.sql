-- ClassBoard schema v2. Run once as a database administrator before starting v2.
-- Also upgrades a v1 database in place. Take a verified database backup first.
SET XACT_ABORT ON;
SET ANSI_NULLS ON;
SET ANSI_PADDING ON;
SET ANSI_WARNINGS ON;
SET ARITHABORT ON;
SET QUOTED_IDENTIFIER ON;
SET CONCAT_NULL_YIELDS_NULL ON;
SET NUMERIC_ROUNDABORT OFF;
BEGIN TRANSACTION;

IF OBJECT_ID(N'dbo.Users', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.Users (
    id UNIQUEIDENTIFIER NOT NULL PRIMARY KEY DEFAULT NEWID(),
    username NVARCHAR(80) NULL,
    email NVARCHAR(254) NULL,
    full_name NVARCHAR(120) NOT NULL,
    role NVARCHAR(16) NOT NULL CHECK (role IN ('student','teacher','administrator')),
    password_hash NVARCHAR(200) NOT NULL,
    student_id NVARCHAR(40) NULL,
    course NVARCHAR(100) NULL,
    year_level TINYINT NULL CHECK (year_level BETWEEN 1 AND 4),
    department NVARCHAR(100) NULL,
    active BIT NOT NULL DEFAULT 1,
    must_change_password BIT NOT NULL DEFAULT 0,
    auth_version INT NOT NULL DEFAULT 0,
    created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    CONSTRAINT CK_ClassBoardUserProfile CHECK (
      (role = 'administrator' AND username IS NOT NULL AND student_id IS NULL) OR
      (role = 'teacher' AND email IS NOT NULL AND student_id IS NULL) OR
      (role = 'student' AND email IS NOT NULL AND student_id IS NOT NULL AND course IS NOT NULL AND year_level IS NOT NULL)
    )
  );
  CREATE UNIQUE INDEX UX_ClassBoardUsers_Username ON dbo.Users(username) WHERE username IS NOT NULL;
  CREATE UNIQUE INDEX UX_ClassBoardUsers_Email ON dbo.Users(email) WHERE email IS NOT NULL;
  CREATE UNIQUE INDEX UX_ClassBoardUsers_StudentID ON dbo.Users(student_id) WHERE student_id IS NOT NULL;

  IF OBJECT_ID(N'dbo.Admins', N'U') IS NOT NULL
    EXEC sys.sp_executesql N'
      INSERT dbo.Users(username, full_name, role, password_hash, created_at)
      SELECT LOWER(username), username, N''administrator'', password_hash, created_at FROM dbo.Admins;';
END;

IF OBJECT_ID(N'dbo.Announcements', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.Announcements (
    id UNIQUEIDENTIFIER NOT NULL PRIMARY KEY DEFAULT NEWID(),
    title NVARCHAR(200) NOT NULL,
    category NVARCHAR(50) NOT NULL CHECK (category IN ('Academic','Events','Emergency','General')),
    content NVARCHAR(MAX) NOT NULL,
    status NVARCHAR(12) NOT NULL DEFAULT 'draft' CHECK (status IN ('published','archived','draft')),
    attachment_key NVARCHAR(64) NULL,
    attachment_name NVARCHAR(255) NULL,
    attachment_type NVARCHAR(100) NULL,
    created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    author_id UNIQUEIDENTIFIER NULL CONSTRAINT FK_ClassBoardAnnouncementAuthor REFERENCES dbo.Users(id),
    published_at DATETIME2 NULL
  );
END;

IF COL_LENGTH(N'dbo.Announcements', N'author_id') IS NULL
BEGIN
  ALTER TABLE dbo.Announcements ADD author_id UNIQUEIDENTIFIER NULL
    CONSTRAINT FK_ClassBoardAnnouncementAuthor REFERENCES dbo.Users(id);
END;

IF COL_LENGTH(N'dbo.Announcements', N'published_at') IS NULL
BEGIN
  ALTER TABLE dbo.Announcements ADD published_at DATETIME2 NULL;
  EXEC sys.sp_executesql N'UPDATE dbo.Announcements SET published_at=created_at WHERE status=N''published'';';
END;

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'dbo.Announcements') AND name=N'IX_ClassBoardAnnouncementAuthor')
  EXEC sys.sp_executesql N'CREATE INDEX IX_ClassBoardAnnouncementAuthor ON dbo.Announcements(author_id, created_at DESC);';

IF OBJECT_ID(N'dbo.ActivityLogs', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.ActivityLogs (
    id UNIQUEIDENTIFIER NOT NULL PRIMARY KEY,
    actor_id UNIQUEIDENTIFIER NULL CONSTRAINT FK_ClassBoardLogActor REFERENCES dbo.Users(id),
    actor_name NVARCHAR(120) NOT NULL,
    action NVARCHAR(48) NOT NULL,
    target_id UNIQUEIDENTIFIER NOT NULL,
    target_label NVARCHAR(200) NOT NULL,
    created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
  );
  CREATE INDEX IX_ClassBoardActivityLogs_Date ON dbo.ActivityLogs(created_at DESC);
END;

COMMIT TRANSACTION;

-- Run grants separately for a restricted contained user in this database.
-- CREATE USER classboard_app WITH PASSWORD = '<replace-with-strong-password>';
-- GRANT SELECT, INSERT, UPDATE ON dbo.Users TO classboard_app;
-- GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.Announcements TO classboard_app;
-- GRANT SELECT, INSERT ON dbo.ActivityLogs TO classboard_app;
-- REVOKE SELECT, INSERT ON dbo.Admins FROM classboard_app; -- when upgrading v1
