const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const csvPath = process.env.CSV_PATH
  ? path.resolve(process.env.CSV_PATH)
  : path.join(__dirname, '200.csv');
const endAt = Number(process.env.END_AT || Number.MAX_SAFE_INTEGER);
const progressPath = path.join(__dirname, 'suno-progress.csv');
const profileDir = path.join(__dirname, '.suno-profile');
const headless = process.env.HEADLESS === '1';
const startAt = Number(process.env.START_AT || 1);

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      if (quoted && text[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (char === ',' && !quoted) {
      row.push(field);
      field = '';
    } else if ((char === '\n' || char === '\r') && !quoted) {
      if (char === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((value) => value !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += char;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function loadPrompts() {
  const parsed = parseCsv(fs.readFileSync(csvPath, 'utf8'));
  const headers = parsed.shift();
  return parsed.map((values) => Object.fromEntries(headers.map((header, index) => [header, values[index] || ''])));
}

function loadSubmittedIds() {
  if (!fs.existsSync(progressPath)) return new Set();
  return new Set(fs.readFileSync(progressPath, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => line.split(',')[0]));
}

function logSubmission(id, title, status) {
  fs.appendFileSync(progressPath, `${id},${title},${status},${new Date().toISOString()}\n`);
}

async function openCreateDialog(page) {
  let dialog = page.getByRole('dialog', { name: 'Create' });
  if (!(await dialog.isVisible().catch(() => false))) {
    await page.goto('https://suno.com/create', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(15000);
    dialog = page.getByRole('dialog', { name: 'Create' });
  }

  dialog = page.getByRole('dialog', { name: 'Create' });
  await dialog.waitFor({ state: 'visible', timeout: 60000 });
  return dialog;
}

(async () => {
  const prompts = loadPrompts();
  const submitted = loadSubmittedIds();
  const cdpUrl = process.env.CDP_URL;
  let browser;
  let context;

  if (cdpUrl) {
    browser = await chromium.connectOverCDP(cdpUrl);
    context = browser.contexts()[0];
    if (!context) throw new Error('No browser context found at CDP_URL.');
  } else {
    fs.mkdirSync(profileDir, { recursive: true });
    context = await chromium.launchPersistentContext(profileDir, {
      headless,
      viewport: { width: 1440, height: 900 },
    });
  }

  const page = context.pages().find((tab) => tab.url().startsWith('https://suno.com')) || await context.newPage();

  await page.goto('https://suno.com/create', { waitUntil: 'domcontentloaded', timeout: 60000 });
  if (page.url().includes('/sign-in')) {
    if (headless || cdpUrl) {
      throw new Error(cdpUrl
        ? 'Suno is signed out in the connected Chrome profile. Sign in through the regular browser, then rerun.'
        : 'Suno is signed out. Run once without HEADLESS=1 to sign in.');
    }
    console.log('Please sign in to Suno in the opened browser.');
    await page.waitForURL((url) => url.pathname === '/create', { timeout: 600000 });
  }

  for (const prompt of prompts) {
    const id = Number(prompt.id);
    if (id < startAt || id > endAt || submitted.has(prompt.id)) continue;

    try {
      const dialog = await openCreateDialog(page);
      const advanced = dialog.getByRole('tab', { name: 'Advanced' });
      if (await advanced.count() && !(await advanced.getAttribute('aria-selected').then((value) => value === 'true'))) {
        await advanced.click();
      }

      await dialog.getByRole('textbox', { name: 'Styles' }).first().fill(prompt.prompt, { timeout: 30000 });
      await dialog.locator('input[placeholder="Song Title (Optional)"]').fill(prompt.title, { timeout: 10000 });

      const more = dialog.getByRole('button', { name: 'More Options' });
      if (await more.count()) {
        await more.click().catch(() => {});
        await page.waitForTimeout(300);
      }

      const exclude = dialog.getByPlaceholder('Exclude styles');
      if (await exclude.count()) {
        await exclude.fill(prompt.exclude, { timeout: 10000 });
      }

      const lyrics = dialog.getByRole('textbox', { name: 'Lyrics editor' });
      if (await lyrics.count()) await lyrics.fill('');

      const create = dialog.getByRole('button', { name: 'Create song' });
      await create.waitFor({ state: 'visible', timeout: 30000 });
      if (!(await create.isEnabled())) {
        console.log(`Stopped at ${prompt.id}: Create button is disabled.`);
        logSubmission(prompt.id, prompt.title, 'blocked');
        break;
      }

      await create.click({ timeout: 30000 });
      submitted.add(prompt.id);
      logSubmission(prompt.id, prompt.title, 'submitted');
      console.log(`Submitted ${prompt.id}/200 - ${prompt.title}`);
      await page.waitForTimeout(Number(process.env.SUBMIT_DELAY_MS || 15000));
    } catch (error) {
      console.error(`Failed at ${prompt.id}: ${error.message}`);
      logSubmission(prompt.id, prompt.title, 'failed');
      await page.waitForTimeout(30000);
    }
  }

  if (cdpUrl) await browser.close();
  else await context.close();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
