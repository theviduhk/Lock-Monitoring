const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

// ================== CONFIG ==================
// Credentials: GitHub Secrets (TM_USER / TM_PASS) are used if they exist.
// Otherwise the fallback values below are used (ONLY safe in a PRIVATE repo).
const FALLBACK_USER = 'PUT_YOUR_EMAIL_HERE';
const FALLBACK_PASS = 'PUT_YOUR_NEW_PASSWORD_HERE';

const USERNAME = (process.env.TM_USER || '').trim() || FALLBACK_USER;
const PASSWORD = (process.env.TM_PASS || '').trim() || FALLBACK_PASS;
if (USERNAME.startsWith('PUT_') || PASSWORD.startsWith('PUT_')) {
  console.error('No credentials found. Fill FALLBACK_USER / FALLBACK_PASS in monitor.js or add GitHub Secrets TM_USER / TM_PASS.');
  process.exit(1);
}
console.log(`Using credentials from ${process.env.TM_USER ? 'GitHub Secrets' : 'monitor.js fallback'} (user: ${USERNAME})`);

const DASHBOARD_URL = 'https://smart-prod.trax-cloud.com/leader-dashboard/dashboard';
const SCRIPT_PATH = path.join(__dirname, 'team-monitor.user.js');

const REDISPATCH_AFTER_MIN = 340; // queue the next run
const EXIT_AFTER_MIN = 348;       // finish before the job timeout (355)
const CHECK_EVERY_MS = 60 * 1000;
const HEARTBEAT_EVERY = 5;        // minutes

// ---- Auto-restart thresholds ----
const STUCK_MIN = 3;              // monitorData has not run for this long -> restart
const API_DEAD_MIN = 3;           // every project API failing for this long -> restart
const EMPTY_MIN = 10;             // no lock data at all for this long -> restart
const RESTART_COOLDOWN_MIN = 15;  // minimum gap between "empty data" restarts (avoids restart loops)
// ============================================

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function screenshot(page, name) {
  try {
    if (!page) return;
    fs.mkdirSync('debug', { recursive: true });
    await page.screenshot({ path: `debug/${name}-${Date.now()}.png`, fullPage: true });
  } catch (e) {}
}

async function needsLogin(page) {
  if (!page.url().includes('leader-dashboard')) return true;
  const n = await page.locator('input[type="password"]').count().catch(() => 0);
  return n > 0;
}

async function clickSubmit(page) {
  const candidates = [
    'button[type="submit"]',
    'input[type="submit"]',
    'button:has-text("Sign in")',
    'button:has-text("Log in")',
    'button:has-text("Login")',
    'button:has-text("Next")',
    'button:has-text("Continue")',
    'button:has-text("Submit")',
  ];
  for (const sel of candidates) {
    const el = page.locator(sel).first();
    if (await el.isVisible().catch(() => false)) {
      await el.click();
      return;
    }
  }
  await page.keyboard.press('Enter');
}

async function login(page) {
  await page.goto(DASHBOARD_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(5000);

  if (!(await needsLogin(page))) {
    log('Already logged in');
    return;
  }

  log('Logging in...');
  const userSel = [
    'input[type="email"]',
    'input[name="username"]',
    'input[name="email"]',
    'input[id*="user" i]',
    'input[id*="email" i]',
    'input[type="text"]',
  ].join(', ');

  const user = page.locator(userSel).first();
  await user.waitFor({ state: 'visible', timeout: 30000 });
  await user.fill(USERNAME);

  const pass = page.locator('input[type="password"]').first();
  if (!(await pass.isVisible().catch(() => false))) {
    // two-step login (username -> next -> password)
    await clickSubmit(page);
    await pass.waitFor({ state: 'visible', timeout: 30000 });
  }
  await pass.fill(PASSWORD);
  await clickSubmit(page);

  await page.waitForURL(/leader-dashboard/, { timeout: 60000 });
  await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
  log('Login OK:', page.url());
}

async function inject(page) {
  await page.evaluate(() => {
    const old = document.getElementById('tm-shadow-host');
    if (old) old.remove();
  });
  await page.addScriptTag({ url: 'https://code.jquery.com/jquery-3.7.1.min.js' });
  await page.addScriptTag({ url: 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js' });
  await page.addScriptTag({ content: fs.readFileSync(SCRIPT_PATH, 'utf8') });
  log('Userscript injected');
}

async function setup(page) {
  let lastErr;
  for (let i = 1; i <= 3; i++) {
    try {
      await login(page);
      await inject(page);
      return;
    } catch (e) {
      lastErr = e;
      log(`Setup attempt ${i} failed:`, e.message);
      await screenshot(page, `setup-fail-${i}`);
      await sleep(5000);
    }
  }
  throw lastErr;
}

// Reads health info exposed by the userscript (window.__tm) and the UI
async function getInfo(page) {
  return page.evaluate(() => {
    const host = document.getElementById('tm-shadow-host');
    const r = host && host.shadowRoot;
    const t = window.__tm;
    if (!r || !t) return null;
    const g = s => (r.querySelector(s) || {}).textContent || '';
    const now = Date.now();
    return {
      ts: g('.tm-ts'),
      fb: g('#tm-fbstat'),
      proj: g('.tm-projstat'),
      tasks: t.tasks,
      sinceRun: (now - t.lastRun) / 60000,
      sinceApiOk: (now - t.lastApiOk) / 60000,
      sinceNonEmpty: (now - t.lastNonEmpty) / 60000,
    };
  });
}

function dispatchNextRun() {
  try {
    const ref = process.env.GITHUB_REF_NAME || 'main';
    execSync(`gh workflow run monitor.yml --ref ${ref}`, { stdio: 'inherit' });
    log('Next run queued');
  } catch (e) {
    log('Could not queue next run:', e.message);
  }
}

(async () => {
  const start = Date.now();
  let dispatched = false;
  let lastRestart = Date.now();

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  let ctx = null;
  let page = null;

  // Fresh context = fresh cookies/session/JS. Old workers and timers are all destroyed.
  async function newSession() {
    if (ctx) await ctx.close().catch(() => {});
    ctx = null; page = null;
    ctx = await browser.newContext({
      bypassCSP: true,
      viewport: { width: 1500, height: 900 },
      permissions: ['notifications'],
    });
    page = await ctx.newPage();
    page.on('pageerror', e => log('pageerror:', e.message));
    await setup(page);
    lastRestart = Date.now();
  }

  let needRestart = true; // initial start
  let tick = 0;

  while (true) {
    const elapsedMin = (Date.now() - start) / 60000;
    if (elapsedMin >= EXIT_AFTER_MIN) break;

    if (!dispatched && elapsedMin >= REDISPATCH_AFTER_MIN) {
      dispatchNextRun();
      dispatched = true;
    }

    if (needRestart) {
      try {
        log('Starting fresh session...');
        await newSession();
        needRestart = false;
      } catch (e) {
        log('Session start failed:', e.message);
        await screenshot(page, 'session-fail');
        await sleep(15000);
        continue; // try again
      }
    }

    await sleep(CHECK_EVERY_MS);
    tick++;

    try {
      const info = await getInfo(page);
      const sessionBad = await needsLogin(page);
      const sinceRestartMin = (Date.now() - lastRestart) / 60000;

      let reason = null;
      if (!info) reason = 'UI/script missing';
      else if (sessionBad) reason = 'session expired / login page';
      else if (info.sinceRun > STUCK_MIN) reason = `monitorData stuck ${info.sinceRun.toFixed(1)}m`;
      else if (info.sinceApiOk > API_DEAD_MIN) reason = `all APIs failing ${info.sinceApiOk.toFixed(1)}m`;
      else if (info.sinceNonEmpty > EMPTY_MIN && sinceRestartMin > RESTART_COOLDOWN_MIN)
        reason = `no lock data for ${info.sinceNonEmpty.toFixed(1)}m`;

      if (reason) {
        log('Restarting from scratch ->', reason, info || '');
        await screenshot(page, 'before-restart');
        needRestart = true;
        continue;
      }

      if (tick % HEARTBEAT_EVERY === 0) {
        log(`Heartbeat | last refresh: ${info.ts} | tasks: ${info.tasks} | firebase: ${info.fb} | projects: ${info.proj}`);
      }
    } catch (e) {
      log('Loop error:', e.message);
      needRestart = true; // page crash etc.
    }
  }

  log('Time limit reached, closing.');
  await browser.close();
  process.exit(0);
})().catch(err => {
  console.error('FATAL', err);
  process.exit(1);
});
