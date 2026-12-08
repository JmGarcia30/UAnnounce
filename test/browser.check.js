const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium, devices } = require(process.env.CLASSBOARD_PLAYWRIGHT_MODULE || 'playwright');
const { fixture, adminPassword, studentPassword, teacherPassword, image } = require('./helpers');

const title = 'Emergency campus access notice';
const content = 'Campus access has changed. Check the map and follow instructions.\n\n'.repeat(95) + 'END OF CAMPUS NOTICE';
const heading = (page, name) => page.getByRole('heading', { name, exact: true });
const visible = locator => locator.waitFor({ state: 'visible' });
const hidden = locator => locator.waitFor({ state: 'hidden' });
const action = (page, name) => page.getByRole('button', { name, exact: true });
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true });

async function layout(page, width) {
  const viewport = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    content: document.documentElement.scrollWidth,
    visual: window.visualViewport.width
  }));
  assert.equal(viewport.width, width);
  assert.equal(viewport.visual, width);
  assert.ok(viewport.content <= width, JSON.stringify(viewport));
}
async function login(page, origin, name, password, route = '/login') {
  await page.goto(origin + route);
  await page.getByLabel('Email address or username', { exact: true }).fill(name);
  const field = page.locator('#loginForm').getByLabel('Password', { exact: true });
  await field.fill(password);
  await action(page, 'Show password').click();
  assert.equal(await field.getAttribute('type'), 'text');
  await action(page, 'Hide password').click();
  assert.equal(await field.getAttribute('type'), 'password');
  await action(page, 'Log in').click();
}
async function changePassword(page, oldPassword, newPassword) {
  const current = page.getByLabel('Current password', { exact: true });
  const next = page.getByLabel('New password', { exact: true });
  const confirmation = page.getByLabel('Confirm new password', { exact: true });
  await current.pressSequentially(oldPassword);
  await next.pressSequentially(newPassword);
  await confirmation.pressSequentially(newPassword);
  assert.ok(await next.inputValue() === newPassword, 'The new password accepts keystrokes');
  await action(page, 'Show new password').click();
  assert.equal(await next.getAttribute('type'), 'text');
  assert.equal(await confirmation.getAttribute('type'), 'password');
  await action(page, 'Hide new password').click();
  assert.equal(await next.getAttribute('type'), 'password');
  await action(page, 'Update password').click();
}
async function signOut(page, origin) {
  await action(page, 'Sign out').click();
  await page.waitForURL(origin + '/');
}

test('Playwright verifies the three roles and announcement modal', { timeout: 180000 }, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  t.diagnostic('Chromium ' + browser.version());
  const layouts = [
    ['desktop', { viewport: { width: 1440, height: 900 } }, 1440],
    ['mobile emulation', { ...devices['iPhone SE'], viewport: { width: 320, height: 720 }, screen: { width: 320, height: 720 } }, 320]
  ];

  for (const [name, options, width] of layouts) await t.test(name + ' — all roles', async () => {
    const app = await fixture();
    const contexts = [];
    const errors = [];
    async function newPage() {
      const context = await browser.newContext(options);
      contexts.push(context);
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      page.on('pageerror', error => errors.push(error.message));
      page.on('response', response => {
        if (response.status() >= 500) errors.push(response.status() + ' ' + new URL(response.url()).pathname);
      });
      return page;
    }
    try {
      const student = await newPage();
      const admin = await newPage();
      const teacher = await newPage();
      await student.goto(app.origin);
      await visible(student.getByRole('heading', { name: 'Welcome back', exact: true }));
      await visible(action(student, 'Log in'));
      if (width === 320) {
        await hidden(student.locator('#authShell .auth-right'));
      } else {
        await visible(student.locator('#authShell .auth-right'));
        const leftBox = await student.locator('#authShell .auth-left').boundingBox();
        const rightBox = await student.locator('#authShell .auth-right').boundingBox();
        assert.ok(rightBox.x >= leftBox.x + leftBox.width - 1);
      }
      await hidden(heading(student, 'Legacy campus notice'));
      await layout(student, width);
      await student.goto(app.origin + '/student');
      await student.waitForURL(app.origin + '/login');
      await student.locator('#tabRegister').click();
      await student.locator('#registerForm').getByLabel('Full name', { exact: true }).fill('Jordan Student');
      await student.locator('#registerForm').getByLabel('Student ID', { exact: true }).fill('IT-203');
      await student.locator('#registerForm').getByLabel('School email address', { exact: true }).fill('jordan@school.test');
      await student.locator('#registerForm').getByLabel('Course', { exact: true }).fill('Information Technology');
      assert.deepEqual(await student.locator('#registerForm select option').allTextContents(),
        ['Choose a year', '1st year', '2nd year', '3rd year', '4th year']);
      await student.locator('#registerForm').getByLabel('Year level', { exact: true }).selectOption('2');
      await student.locator('#registerForm').getByLabel('Password', { exact: true }).fill(studentPassword);
      await student.locator('#registerForm').getByLabel('Confirm password', { exact: true }).fill(studentPassword);
      await action(student, 'Create account').click();
      await student.waitForURL(app.origin + '/student');
      await visible(student.getByText('Welcome, Jordan Student.'));
      await visible(heading(student, 'Legacy campus notice'));
      await layout(student, width);

      await login(admin, app.origin, 'admin', adminPassword, '/');
      await admin.waitForURL(app.origin + '/admin');
      await visible(heading(admin, 'Administrator dashboard'));
      await visible(admin.getByText('Legacy campus notice', { exact: true }));
      await layout(admin, width);
      assert.equal(await admin.locator('.stat').filter({ hasText: 'Students' }).locator('strong').textContent(), '1');
      await action(admin, 'My profile').click();
      await admin.locator('#profileForm').getByLabel('Full name', { exact: true }).fill('Campus Admin');
      await action(admin, 'Save profile').click();
      await visible(admin.getByText('Welcome, Campus Admin.'));
      await action(admin, 'Teachers').click();
      await visible(admin.getByText('There are no teacher accounts yet.'));
      await action(admin, 'Create teacher account').click();
      await admin.locator('#teacherForm').getByLabel('Full name', { exact: true }).fill('Alex Teacher');
      await admin.locator('#teacherForm').getByLabel('School email', { exact: true }).fill('alex@school.test');
      await admin.locator('#teacherForm').getByLabel('Department (optional)', { exact: true }).fill('Computing');
      await action(admin, 'Create account').click();
      const credentials = dialog(admin, 'Teacher account created');
      await visible(credentials);
      const originalTemporary = await credentials.getByLabel('Temporary password', { exact: true }).inputValue();
      assert.ok(originalTemporary.length >= 8, 'A temporary password is generated');
      await action(admin, 'Copy password').click();
      await visible(credentials.getByText(/Password copied|Password selected/));
      await admin.mouse.click(1, 1);
      await visible(credentials);
      await action(admin, 'Done').click();
      await hidden(credentials);
      await admin.waitForFunction(() => document.getElementById('credentialPassword').value === '');

      await action(admin, 'Reset password for Alex Teacher').click();
      const reset = dialog(admin, 'Reset password for Alex Teacher');
      const resetField = reset.getByLabel('New temporary password', { exact: true });
      await resetField.pressSequentially('browser-temporary-password');
      assert.ok(await resetField.inputValue() === 'browser-temporary-password', 'The reset field accepts keystrokes');
      await reset.getByRole('button', { name: 'Reset password', exact: true }).click();
      const newCredentials = dialog(admin, 'Temporary password reset');
      await visible(newCredentials);
      const temporary = await newCredentials.getByLabel('Temporary password', { exact: true }).inputValue();
      assert.ok(temporary === 'browser-temporary-password' && temporary !== originalTemporary, 'The typed password was saved');
      await action(admin, 'Done').click();

      await login(teacher, app.origin, 'alex@school.test', temporary);
      await teacher.waitForURL(app.origin + '/change-password');
      await visible(teacher.getByText('Set a new password to finish signing in.'));
      await hidden(action(teacher, 'Create announcement'));
      await layout(teacher, width);
      await changePassword(teacher, temporary, teacherPassword);
      await teacher.waitForURL(app.origin + '/teacher');
      await visible(heading(teacher, 'My announcements'));
      await action(teacher, 'Students').count().then(count => assert.equal(count, 0));
      await visible(teacher.getByText('No announcements yet. Create your first announcement.'));
      await layout(teacher, width);
      await action(teacher, 'My profile').click();
      await teacher.locator('#profileForm').getByLabel('Department (optional)', { exact: true }).fill('School of Computing');
      await action(teacher, 'Save profile').click();
      await visible(teacher.getByText('Profile updated.', { exact: true }));
      await action(teacher, 'My announcements').click();
      await action(teacher, 'Create announcement').click();
      assert.equal(await teacher.getByLabel('Status', { exact: true }).inputValue(), 'draft');
      await teacher.getByLabel('Title', { exact: true }).fill(title);
      await teacher.getByLabel('Category', { exact: true }).selectOption('Emergency');
      await teacher.getByRole('textbox', { name: 'Announcement details', exact: true }).fill(content);
      await teacher.getByLabel(/Attachment \(PDF/).setInputFiles({ name: 'map.png', mimeType: 'image/png', buffer: image });
      await action(teacher, 'Save announcement').click();
      await visible(teacher.getByText(title, { exact: true }));
      assert.equal(await teacher.locator('.stat').filter({ hasText: 'Drafts' }).locator('strong').textContent(), '1');
      await student.reload();
      await visible(heading(student, 'Legacy campus notice'));
      await hidden(heading(student, title));
      await action(teacher, 'Edit ' + title).click();
      await teacher.getByLabel('Status', { exact: true }).selectOption('published');
      await action(teacher, 'Save announcement').click();
      await visible(teacher.getByText(title, { exact: true }));

      await action(admin, 'Overview').click();
      await action(admin, 'Create announcement').click();
      await admin.getByLabel('Title', { exact: true }).fill('Official school note');
      await admin.getByRole('textbox', { name: 'Announcement details', exact: true }).fill('General update.');
      await admin.getByLabel('Status', { exact: true }).selectOption('published');
      await action(admin, 'Save announcement').click();
      await visible(admin.getByText('Official school note', { exact: true }));

      await student.reload();
      await visible(heading(student, title));
      assert.equal(await student.locator('#feed article').first().getByRole('heading').textContent(), title);
      await visible(student.getByText(/Alex Teacher · Published/));
      const official = student.getByRole('article').filter({ has: heading(student, 'Official school note') });
      await visible(official.getByText(/UAnnounce · Official university announcement · Published/));
      assert.equal(await official.getByText(/Campus Admin/).count(), 0);
      await hidden(student.getByText(/END OF CAMPUS NOTICE/));
      await layout(student, width);
      await action(student, 'General').click();
      await hidden(heading(student, title));
      await action(student, 'Emergency').click();
      await hidden(heading(student, 'Official school note'));
      await student.getByRole('searchbox', { name: 'Search' }).fill('no matches');
      await visible(student.getByText('No announcements match your search.'));
      await student.getByRole('searchbox', { name: 'Search' }).fill('alex teacher');
      await visible(heading(student, title));

      const card = student.getByRole('article').filter({ has: heading(student, title) });
      await card.click({ position: { x: 15, y: 16 } });
      const notice = dialog(student, title);
      await visible(notice);
      assert.equal(await student.evaluate(() => document.activeElement.id), 'announcementTitle');
      assert.ok(await notice.locator('.dialog-content').evaluate(node => node.scrollHeight > node.clientHeight));
      await student.keyboard.press('Tab');
      assert.ok(await notice.evaluate(node => node.contains(document.activeElement)));
      await student.keyboard.press('Escape');
      await hidden(notice);
      const read = action(student, 'Read More: ' + title);
      await student.waitForFunction(() => document.activeElement?.classList.contains('read-more'));
      await read.press('Enter');
      await visible(notice);
      await notice.locator('.dialog-content').evaluate(node => { node.scrollTop = node.scrollHeight; });
      await visible(notice.getByText(/END OF CAMPUS NOTICE/));
      const imagePreview = notice.getByRole('img', { name: 'Attachment preview for map.png' });
      await visible(imagePreview);
      await imagePreview.evaluate(node => node.decode());
      const popupEvent = student.waitForEvent('popup');
      await notice.getByRole('link', { name: 'View map.png' }).click();
      const popup = await popupEvent;
      await popup.waitForLoadState();
      assert.match(popup.url(), /attachment\?view=1$/);
      assert.equal(await popup.locator('img').count(), 1);
      await popup.close();
      const downloadEvent = student.waitForEvent('download');
      await notice.getByRole('link', { name: 'Download map.png' }).click();
      const download = await downloadEvent;
      assert.equal(download.suggestedFilename(), 'map.png');
      assert.deepEqual(fs.readFileSync(await download.path()), image);
      await action(student, 'Close announcement').click();
      await hidden(notice);
      await read.click();
      await visible(notice);
      await student.mouse.click(1, 1);
      await hidden(notice);
      await student.waitForFunction(() => document.activeElement?.classList.contains('read-more'));

      await action(student, 'My profile').click();
      await student.locator('#profileForm').getByLabel('Course', { exact: true }).fill('Computer Science');
      await student.locator('#profileForm').getByLabel('Year level', { exact: true }).selectOption('3');
      await action(student, 'Save profile').click();
      await visible(student.getByText('Profile updated.', { exact: true }));
      await action(student, 'Change password').click();
      await changePassword(student, studentPassword, studentPassword + '-new');
      await visible(student.getByText('Password updated.', { exact: true }));
      await signOut(student, app.origin);
      await login(student, app.origin, 'jordan@school.test', studentPassword + '-new');
      await student.waitForURL(app.origin + '/student');
      await action(student, 'My profile').click();
      assert.equal(await student.locator('#profileForm').getByLabel('Course', { exact: true }).inputValue(), 'Computer Science');

      await action(admin, 'Edit ' + title).click();
      await admin.getByLabel('Status', { exact: true }).selectOption('archived');
      await action(admin, 'Save announcement').click();
      await visible(admin.getByText(title, { exact: true }));
      await student.reload();
      await visible(heading(student, 'Official school note'));
      await hidden(heading(student, title));
      await teacher.reload();
      await visible(teacher.getByText(title, { exact: true }));
      await action(teacher, 'Delete ' + title).click();
      const confirmation = dialog(teacher, 'Delete announcement?');
      await visible(confirmation);
      await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
      await visible(teacher.getByText(title, { exact: true }));
      await action(teacher, 'Delete ' + title).click();
      await confirmation.getByRole('button', { name: 'Delete announcement', exact: true }).click();
      await hidden(teacher.getByText(title, { exact: true }));

      await action(admin, 'Students').click();
      await action(admin, 'Deactivate Jordan Student').click();
      await action(admin, 'Deactivate account').click();
      await visible(admin.getByText('Account deactivated.'));
      await student.reload();
      await student.waitForURL(app.origin + '/login');
      await action(admin, 'Activate Jordan Student').click();
      await action(admin, 'Activate account').click();
      await visible(admin.getByText('Account activated.'));
      await action(admin, 'Activity logs').click();
      await visible(admin.getByText('Announcement deleted', { exact: true }));
      await visible(admin.getByText('Account deactivated', { exact: true }));
      await visible(admin.getByText(/Page 1 of/));
      assert.ok(await action(admin, 'Previous').isDisabled());
      const newestOnFirstPage = await admin.locator('#logsList .admin-row').first().textContent();
      await action(admin, 'Next').click();
      await visible(admin.getByText(/Page 2 of/));
      assert.notEqual(await admin.locator('#logsList .admin-row').first().textContent(), newestOnFirstPage);
      await action(admin, 'Previous').click();
      await visible(admin.getByText(/Page 1 of/));
      assert.equal(await admin.locator('#logsList .admin-row').first().textContent(), newestOnFirstPage);

      await action(admin, 'Change password').click();
      await changePassword(admin, adminPassword, adminPassword + '-new');
      await visible(admin.getByText('Password updated.', { exact: true }));
      await signOut(admin, app.origin);
      await signOut(teacher, app.origin);
      assert.deepEqual(errors, []);
    } finally {
      await Promise.all(contexts.map(context => context.close()));
      await app.close();
    }
  });
});


