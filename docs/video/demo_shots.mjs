// Stages a real Docket server with demo data and screenshots its review page on a phone, for the video.
// Usage: node docs/video/demo_shots.mjs   (needs Playwright with Chromium)
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { setup, POLICY } from '../../test/helpers.js';
import { addToken } from '../../src/auth.js';
import { Client } from '../../src/client.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');

const policy = { ...POLICY, checks: [
  { name: 'tests', run: 'if [ -f FAIL ]; then printf "search.test.js\\n  x ranks exact matches first\\n    expected: \\"Rome\\"  got: \\"Romania\\"\\n1 failed, 41 passed\\n"; exit 1; fi; echo ok', timeoutSec: 30 },
  { name: 'lint', run: 'echo ok', timeoutSec: 30 },
], rules: [
  { paths: ['docket.json', '.github/**'], merge: 'never' },
  { paths: ['secure/**'], merge: 'human', approvers: ['role:security', 'sam'] },
  { paths: ['**'], merge: 'auto' },
] };
const t = await setup({ policy });
try {
  const sam = addToken(t.dataDir, { name: 'sam', kind: 'human' }).token;
  const land = async (who, title, files, notes) => {
    const c = t.as(who);
    const i = await c.file({ title, description: notes });
    const a = await c.start(i.id);
    t.work(a, files);
    await c.submit(a.id, { notes });
    await t.server.drain();
    return a;
  };
  await land('bot', 'Login page shows the last sign-in time', { 'src/app.txt': 'line 1\nline 2\nline 3\nlast sign-in time\n' }, 'Added the timestamp under the form.');
  await land('bot2', 'Checkout survives an empty basket', { 'FAIL': 'x\n', 'src/cart.txt': 'empty basket guard\n' }, 'Guarded the empty case.');
  const failed = await land('bot2', 'Search ranks exact matches first', { 'FAIL': 'x\n', 'src/search.txt': 'score exact matches higher\n' }, 'Reordered the scoring.');
  const wait = await land('bot', 'Rotate the payment provider keys', { 'secure/keys.txt': 'rotated\n', 'src/pay.txt': 'read keys from vault\n' }, 'Keys now come from the vault; old keys removed.');

  // Real CLI output for the terminal scenes.
  const { execFile } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const cli = (args, cwd = t.root) => new Promise((done) => execFile('node', [join(HERE, '../../bin/docket.js'), ...args], { cwd, encoding: 'utf8', env: { ...process.env, DOCKET_URL: t.server.url, DOCKET_TOKEN: t.tokens.bot, HOME: t.root } },
    (err, out, errOut) => done(`$ docket ${args.map((a) => / /.test(a) ? `"${a}"` : a).join(' ')}\n${out}${errOut}\n`)));
  let log = await cli(['file', 'Invoices show the VAT number', '--paths', 'src/**']);
  const iid = log.match(/\b([0-9a-f]{6})\b/)[1];
  const started = await cli(['start', iid, '--model', 'claude']);
  log += started;
  const aid = started.match(/attempt ([0-9a-f]{6})/)?.[1] ?? started.match(/\b([0-9a-f]{6})\b/g).find((x) => x !== iid);
  t.work({ branch: `docket/${iid}/${aid}` }, { 'src/invoice.txt': 'vat number\n' });
  log += await cli(['submit', aid, '--notes', 'VAT number under the address']);
  await t.server.drain();
  log += await cli(['show', aid]);
  writeFileSync(join(HERE, 'assets/cli.txt'), log.replace(/http:\/\/127\.0\.0\.1:\d+/g, 'https://docket.acme.dev'));

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ ...devices['iPhone 13'], colorScheme: 'dark' });
  const page = await ctx.newPage();
  await page.goto(t.server.url);
  await page.waitForSelector('.about');
  await page.screenshot({ path: join(HERE, 'assets/signin-phone.png') });
  await page.fill('input[type=password]', sam);
  await page.click('form button[type=submit]');
  await page.waitForTimeout(800);
  const tidy = () => page.evaluate(() => { for (const el of document.querySelectorAll('header code, header .repo, header span')) if (/docket-test/.test(el.textContent)) el.textContent = 'acme/shop'; });
  await tidy(); await page.screenshot({ path: join(HERE, 'assets/inbox-phone.png') });
  const at = async (id, heading, file) => {
    await page.goto(`${t.server.url}/#/attempt/${id}`);
    await page.waitForTimeout(800);
    await tidy();
    await page.evaluate((text) => { const el = [...document.querySelectorAll('h2, h3')].find((x) => x.textContent.toLowerCase().includes(text)); el?.scrollIntoView(); window.scrollBy(0, -40); }, heading);
    await page.waitForTimeout(200);
    await page.screenshot({ path: join(HERE, file) });
  };
  await at(wait.id, 'why it needs a person', 'assets/attempt-phone.png');
  await at(failed.id, 'checks', 'assets/failed-phone.png');
  await browser.close();
  const { execFileSync } = await import('node:child_process');
  // Crop to the part each scene is about.
  const crop = (f, top, bottom) => execFileSync('python3', ['-c', `from PIL import Image; i=Image.open('${join(HERE, f)}'); i.crop((0,${top},i.width,${bottom})).save('${join(HERE, f)}')`]);
  crop('assets/inbox-phone.png', 300, 1120); crop('assets/attempt-phone.png', 90, 930); crop('assets/failed-phone.png', 0, 1080);
  console.log('shots written');
} finally { await t.done(); }
