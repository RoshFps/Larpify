import { stat } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { DEVICE_ID, mockAccessForm, mockFriends, mockSpotify, mockSyncServer, playingOn, signIn, type FriendsStore, type World } from './mockSpotify';

const playlistSettings = {
  enabled: true,
  idleMinutes: 1,
  source: 'playlist',
  playlist: { id: 'pl0', uri: 'spotify:playlist:pl0', name: 'Late Night Drive', imageUrl: null },
  artists: [],
  volume: 0.6,
  // Off by default in tests so results don't depend on what time CI runs.
  quietHours: { enabled: false, start: 2, end: 8 },
};

async function openNav(page: Page, label: string) {
  await page.getByRole('navigation', { name: 'Main' }).locator('visible=true').getByRole('button', { name: label }).click();
}

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    // The mocked token endpoint answers 400 on purpose; everything else is a bug,
    // including Content-Security-Policy violations.
    if (msg.type() === 'error' && !msg.text().includes('400')) errors.push(msg.text());
  });
  return errors;
}

test('login sends the user to Spotify with PKCE and no client secret', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/');
  const button = page.getByRole('button', { name: 'Log in with Spotify' });
  await expect(button).toBeVisible();

  await page.route('https://accounts.spotify.com/authorize**', (route) => route.fulfill({ body: 'ok' }));
  const [request] = await Promise.all([
    page.waitForRequest((r) => r.url().startsWith('https://accounts.spotify.com/authorize')),
    button.click(),
  ]);
  const params = new URL(request.url()).searchParams;
  expect(params.get('response_type')).toBe('code');
  expect(params.get('code_challenge_method')).toBe('S256');
  expect(params.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(params.get('state')).toBeTruthy();
  expect(params.get('show_dialog')).toBe('true');
  expect(params.has('client_secret')).toBe(false);
  expect(errors).toEqual([]);
});

test('autopilot waits while you listen, takes over when idle, and backs off', async ({ page, context }) => {
  const errors = collectErrors(page);
  const world: World = { playback: playingOn('phone', "Roshan's iPhone"), lastPlayRequest: null };
  await mockSpotify(context, world);
  await signIn(context, playlistSettings);
  await page.clock.install();
  await page.goto('/');

  await expect(page.getByText('You’re listening')).toBeVisible();

  world.playback = playingOn('phone', "Roshan's iPhone", false);
  await page.clock.fastForward(31_000);
  await expect(page.getByText('Watching', { exact: true })).toBeVisible();

  await page.clock.fastForward(61_000);
  await expect(page.getByText('Playing on this tab')).toBeVisible();
  await expect.poll(() => world.lastPlayRequest).toEqual({ context_uri: 'spotify:playlist:pl0' });

  // You pick your phone back up: the tab's player goes quiet and autopilot steps aside.
  world.playback = playingOn('phone', "Roshan's iPhone");
  await page.evaluate(() => (window as unknown as { __player: { emit(e: string, d: null): void } }).__player.emit('player_state_changed', null));
  // A tick can still be in flight when the clock jumps, so allow a second poll.
  await expect(async () => {
    await page.clock.fastForward(31_000);
    await expect(page.getByText('You’re listening')).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  expect(errors).toEqual([]);
});

test('artist mode only queues tracks by the picked artists', async ({ page, context }) => {
  const world: World = { playback: null, lastPlayRequest: null };
  await mockSpotify(context, world);
  await signIn(context, playlistSettings);
  await page.goto('/');

  const nav = page.getByRole('navigation', { name: 'Main' }).locator('visible=true');
  await nav.getByRole('button', { name: 'Artists' }).click();
  await page.getByPlaceholder('What artists do you want?').fill('f');
  await page.getByRole('button', { name: /Frank Ocean/ }).click();
  await page.getByRole('button', { name: /FKA twigs/ }).click();
  await expect(page.getByRole('list', { name: 'Selected artists' }).getByRole('listitem')).toHaveCount(2);

  await nav.getByRole('button', { name: 'Home' }).click();
  await page.getByRole('button', { name: 'Start now' }).click();
  await expect.poll(() => world.lastPlayRequest?.uris?.length).toBe(30);
  // The mock credits every search result to Frank Ocean only, so FKA twigs
  // contributes nothing and every queued track must be his.
  expect(world.lastPlayRequest?.uris?.every((uri) => uri.startsWith('spotify:track:s'))).toBe(true);
});

test('a revoked session clears tokens and returns to login', async ({ page, context }) => {
  await mockSpotify(context, { playback: null, lastPlayRequest: null });
  await signIn(context, undefined, -1);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Log in with Spotify' })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('larpify.tokens'))).toBeNull();
});

test('logging out leaves nothing behind for the next person', async ({ page, context }) => {
  await mockSpotify(context, { playback: null, lastPlayRequest: null });
  await signIn(context, playlistSettings);
  await page.goto('/');
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page.getByRole('button', { name: 'Log in with Spotify' })).toBeVisible();
  const leftovers = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('larpify.')));
  expect(leftovers).toEqual([]);
});

test('layout fits the screen without sideways scrolling', async ({ page, context }) => {
  await mockSpotify(context, { playback: playingOn(DEVICE_ID, 'Larpify (this tab)'), lastPlayRequest: null });
  await signIn(context, playlistSettings);
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Roshan');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow).toBe(false);
});

test('quiet hours keep autopilot from starting overnight', async ({ page, context }) => {
  const world: World = { playback: null, lastPlayRequest: null };
  await mockSpotify(context, world);
  // The fake clock jumps to 3 AM, so the fake session must outlive that jump.
  await signIn(context, { ...playlistSettings, quietHours: { enabled: true, start: 2, end: 8 } }, 7 * 24 * 3_600_000);
  await page.clock.install({ time: new Date(2026, 10, 3, 3, 0) });
  await page.goto('/');

  await expect(page.getByText('Quiet hours', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Autopilot rests until 8 AM.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start now' })).toHaveCount(0);

  // Well past the 1-minute idle time, still inside quiet hours: nothing plays.
  await page.clock.fastForward(5 * 60_000);
  expect(world.lastPlayRequest).toBeNull();
});

test('recap predicts a top 10 and can target an artist with autopilot', async ({ page, context }) => {
  const errors = collectErrors(page);
  await mockSpotify(context, { playback: null, lastPlayRequest: null });
  await signIn(context, playlistSettings);
  await page.goto('/');

  const nav = page.getByRole('navigation', { name: 'Main' }).locator('visible=true');
  await nav.getByRole('button', { name: 'Recap' }).click();

  const artists = page.getByRole('region', { name: 'Top artists' }).getByRole('listitem');
  await expect(artists).toHaveCount(10);
  // FKA twigs leads the 6-month and 4-week lists, which outweigh Frank Ocean's 12-month lead.
  await expect(artists.first()).toContainText('FKA twigs');
  await expect(page.getByRole('region', { name: 'Top songs' }).getByRole('listitem')).toHaveCount(10);

  // The chart explains a ranking on hover/focus.
  await page.getByRole('button', { name: /^#1 FKA twigs/ }).focus();
  await expect(page.getByRole('tooltip')).toContainText('6 months: #1');

  // #1 lately: Spotify's 4-week and 6-month leaders.
  const lately = page.getByRole('region', { name: 'Your #1 lately' });
  await expect(lately).toContainText('Last 4 weeks');
  await expect(lately).toContainText('FKA twigs');

  // Predictor: someone outside the top 10 needs more than someone already close.
  const predictor = page.getByRole('region', { name: 'Make a new artist your #1' });
  const estimate = predictor.getByRole('status');
  await expect(estimate).toContainText('songs');
  await predictor.getByLabel('Who').selectOption({ label: '#13 Arca' });
  await expect(estimate).toContainText('Arca');
  await predictor.getByRole('radio', { name: 'Songs' }).click();
  await expect(page.getByRole('region', { name: 'Make a new song your #1' })).toBeVisible();

  await page.getByRole('radio', { name: /#13 Arca/ }).click();
  await expect(page.getByText(/Arca.*is predicted at/)).toBeVisible();
  await page.getByRole('button', { name: 'Play only Arca on autopilot' }).click();

  await expect(page.getByText('Only their songs will play')).toBeVisible();
  const settings = await page.evaluate(() => JSON.parse(localStorage.getItem('larpify.settings')!));
  expect(settings.source).toBe('artists');
  expect(settings.artists.map((a: { name: string }) => a.name)).toEqual(['Arca']);
  expect(errors).toEqual([]);
});

test('recap can be saved as an image without uploading anything', async ({ page, context }) => {
  const errors = collectErrors(page);
  // Phones that can share files open the share sheet instead; this covers the download.
  await page.addInitScript(() => Object.defineProperty(navigator, 'canShare', { value: () => false }));
  await mockSpotify(context, { playback: null, lastPlayRequest: null });
  await signIn(context, playlistSettings);
  await page.goto('/');
  await openNav(page, 'Recap');
  await page.getByRole('region', { name: 'Top artists' }).waitFor();
  const uploads: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET') uploads.push(request.url());
  });
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Save as image' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe(`larpify-recap-${new Date().getFullYear()}.png`);
  const { size } = await stat(await download.path());
  expect(size).toBeGreaterThan(20_000);
  expect(uploads).toEqual([]);
  expect(errors).toEqual([]);
});

test('recap asks for the extra permission on older sessions', async ({ page, context }) => {
  await mockSpotify(context, { playback: null, lastPlayRequest: null, topScopeMissing: true });
  await signIn(context, playlistSettings);
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Main' }).locator('visible=true').getByRole('button', { name: 'Recap' }).click();
  await expect(page.getByRole('button', { name: 'Allow access' })).toBeVisible();
});

test('settings changed on one device show up on the other', async ({ browser }) => {
  const world: World = { playback: null, lastPlayRequest: null };
  const server = { doc: null as unknown };

  const openDevice = async () => {
    const context = await browser.newContext();
    await mockSpotify(context, world);
    await mockSyncServer(context, server);
    await signIn(context, playlistSettings);
    const page = await context.newPage();
    await page.clock.install();
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    return page;
  };

  const pc = await openDevice();
  const phone = await openDevice();
  const idleSetting = (page: typeof pc, minutes: number) =>
    page.getByRole('radiogroup', { name: 'Idle time before autopilot starts' }).getByRole('radio', { name: `${minutes} min` });

  await idleSetting(pc, 20).click();
  await pc.clock.fastForward(2_000); // push is debounced
  await expect.poll(() => (server.doc as { settings?: { idleMinutes?: number } })?.settings?.idleMinutes).toBe(20);

  await phone.clock.fastForward(61_000); // next pull
  await expect(idleSetting(phone, 20)).toHaveAttribute('aria-checked', 'true');

  // Volume is per device and must not travel.
  const phoneVolume = await phone.evaluate(() => JSON.parse(localStorage.getItem('larpify.settings')!).volume);
  expect(phoneVolume).toBe(0.6);

  await pc.context().close();
  await phone.context().close();
});

test('a friend can ask to be added from the login page', async ({ page, context }) => {
  const errors = collectErrors(page);
  const sent: Record<string, string>[] = [];
  await mockAccessForm(context, sent);
  await page.goto('/');
  await page.getByRole('button', { name: 'New here? Ask to be added' }).click();
  await page.getByLabel('Your name').fill('  Priya ');
  await page.getByLabel('The email you use for Spotify').fill('Priya@Example.com');
  await page.getByRole('button', { name: 'Request access' }).click();
  await expect(page.getByText('Request sent.')).toBeVisible();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ access_key: 'e2e-form-key', name: 'Priya', spotify_email: 'priya@example.com' });
  // The owner's address is never in the page: Web3Forms maps the key to it.
  const html = await page.content();
  expect(html).not.toMatch(/@gmail\.com/);
  expect(errors).toEqual([]);
});

test('bad emails are caught before anything is sent', async ({ page, context }) => {
  const sent: Record<string, string>[] = [];
  await mockAccessForm(context, sent);
  await page.goto('/');
  await page.getByRole('button', { name: 'New here? Ask to be added' }).click();
  await page.getByLabel('Your name').fill('Sam');
  await page.getByLabel('The email you use for Spotify').fill('sam@x');
  await page.getByRole('button', { name: 'Request access' }).click();
  await expect(page.getByRole('alert')).toContainText('email');
  expect(sent).toEqual([]);
});

test('an account that is not on the list yet can ask from inside', async ({ page, context }) => {
  const sent: Record<string, string>[] = [];
  await mockSpotify(context, { playback: null, lastPlayRequest: null, notAllowlisted: true });
  await mockAccessForm(context, sent);
  await signIn(context);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Almost in' })).toBeVisible();
  await page.getByLabel('Your name').fill('Sam');
  await page.getByLabel('The email you use for Spotify').fill('sam@example.com');
  await page.getByRole('button', { name: 'Request access' }).click();
  await expect(page.getByText('Request sent.')).toBeVisible();
  expect(sent.map((r) => r.spotify_email)).toEqual(['sam@example.com']);

  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page.getByRole('button', { name: 'Log in with Spotify' })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('larpify.tokens'))).toBeNull();
});

test('when Spotify rate limits, Recap keeps the last result and the app backs off', async ({ page, context }) => {
  const world: World = { playback: null, lastPlayRequest: null };
  await mockSpotify(context, world);
  await signIn(context, playlistSettings);
  await page.goto('/');
  await openNav(page, 'Recap');
  await expect(page.getByRole('region', { name: 'Top artists' })).toBeVisible();

  // Spotify starts refusing everything for 10 minutes.
  world.rateLimitSeconds = 600;
  const before = world.requestCount ?? 0;
  await page.evaluate(() => {
    const cache = JSON.parse(localStorage.getItem('larpify.recapCache')!);
    cache.updatedAt = 0; // force a refresh on the next visit
    localStorage.setItem('larpify.recapCache', JSON.stringify(cache));
  });
  await page.reload();
  await openNav(page, 'Recap');
  await expect(page.getByRole('region', { name: 'Top artists' })).toBeVisible();
  expect(world.requestCount).toBeGreaterThan(before);

  // Once Spotify has said "wait", reloading and clicking around sends nothing more.
  await page.waitForTimeout(1_000); // let calls already in flight land
  const afterRefusal = world.requestCount!;
  await page.reload();
  await openNav(page, 'Home');
  await openNav(page, 'Recap');
  await expect(page.getByRole('region', { name: 'Top artists' })).toBeVisible();
  expect(world.requestCount).toBe(afterRefusal);
});

test('three tabs on one account start playback only once', async ({ browser }) => {
  const world: World = { playback: playingOn('phone', "Roshan's iPhone", false), lastPlayRequest: null };
  const server = { doc: null as unknown };

  const openTab = async (deviceId: string) => {
    const context = await browser.newContext();
    await mockSpotify(context, world, deviceId);
    await mockSyncServer(context, server);
    await signIn(context, playlistSettings);
    const page = await context.newPage();
    await page.clock.install();
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    return page;
  };
  const tabs = await Promise.all(['tab-a', 'tab-b', 'tab-c'].map(openTab));

  // Everyone goes idle together; the first tab to notice takes over.
  for (const tab of tabs) await tab.clock.fastForward(31_000);
  await tabs[0]!.clock.fastForward(61_000);
  await expect.poll(() => world.playCount).toBe(1);
  await expect(tabs[0]!.getByText('Playing on this tab')).toBeVisible();

  // The others re-check before starting, see music already going, and stay out of it.
  for (const tab of tabs.slice(1)) await tab.clock.fastForward(92_000);
  for (const tab of tabs.slice(1)) await expect(tab.getByText('Playing on this tab')).toHaveCount(0);
  expect(world.playCount).toBe(1);

  await Promise.all(tabs.map((tab) => tab.context().close()));
});

test('recap asks Spotify for top lists only once a day', async ({ page, context }) => {
  const world: World = { playback: null, lastPlayRequest: null };
  const topCalls: string[] = [];
  context.on('request', (r) => {
    if (r.url().includes('/v1/me/top/')) topCalls.push(r.url());
  });
  await mockSpotify(context, world);
  await signIn(context, playlistSettings);
  await page.goto('/');
  await openNav(page, 'Recap');
  await expect(page.getByRole('region', { name: 'Top artists' })).toBeVisible();
  expect(topCalls).toHaveLength(6);

  await page.reload();
  await openNav(page, 'Recap');
  await expect(page.getByRole('region', { name: 'Top artists' })).toBeVisible();
  await openNav(page, 'Home');
  await openNav(page, 'Recap');
  expect(topCalls).toHaveLength(6);
});

test('friends: share a code, stop sharing, and compare with a friend', async ({ page, context }) => {
  const errors = collectErrors(page);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const store: FriendsStore = {
    mine: null,
    byCode: {
      PRYA22: {
        displayName: 'Priya',
        // Overlaps with the mocked top lists: FKA twigs (#1 here), Frank Ocean, Mitski.
        artists: [
          { id: 'ar2', name: 'FKA twigs' },
          { id: 'ex0', name: 'Mitski' },
          { id: 'ar0', name: 'Frank Ocean' },
          { id: 'zz', name: 'Someone Else' },
        ],
        tracks: [{ id: 'top2', name: 'Song by FKA twigs' }],
        updatedAt: 1,
      },
    },
  };
  await mockSpotify(context, { playback: null, lastPlayRequest: null });
  await mockFriends(context, store);
  await signIn(context, playlistSettings);
  await page.goto('/');
  await openNav(page, 'Friends');

  // Nothing is shared until you opt in.
  expect(store.mine).toBeNull();
  await page.getByRole('button', { name: 'Share my Recap' }).click();
  await expect(page.getByText('MINE22')).toBeVisible();
  const shared = store.mine!.recap as { artists: { name: string }[]; tracks: unknown[] };
  expect(shared.artists).toHaveLength(10);
  expect(JSON.stringify(shared)).not.toMatch(/token|email|fake-access/i);

  await page.getByRole('button', { name: 'Stop sharing' }).click();
  await expect(page.getByRole('button', { name: 'Share my Recap' })).toBeVisible();
  expect(store.mine).toBeNull();

  // Compare.
  await page.getByLabel('Their code').fill('prya22');
  await page.getByRole('button', { name: 'Compare' }).click();
  await expect(page.locator('.compare__match')).toContainText(/Priya match \d+%/);
  const artists = page.getByRole('region', { name: 'Artists in common' });
  await expect(artists).toContainText('FKA twigs');
  await expect(artists).toContainText('Mitski');
  await expect(artists).not.toContainText('Someone Else');

  await page.getByLabel('Their code').fill('NEVR22');
  await page.getByRole('button', { name: 'Compare' }).click();
  await expect(page.getByRole('alert')).toContainText('No one is sharing');
  await page.getByLabel('Their code').fill('abc');
  await page.getByRole('button', { name: 'Compare' }).click();
  await expect(page.getByRole('alert')).toContainText('6 letters');
  expect(errors.filter((e) => !e.includes('404'))).toEqual([]);
});
