import { expect, test, type Page } from '@playwright/test';
import { doubleInlineText, expectNoHorizontalScroll } from './support';

const SHELL_STORY = '/#/canvas/stories-shell--default';
const EMPTY_STORY = '/#/canvas/stories-shell--empty-session';
const LONG_STORY = '/#/canvas/stories-shell--long-transcript';
const UNCONFIGURED_STORY = '/#/canvas/stories-shell--unconfigured';
const UNAVAILABLE_STORY = '/#/canvas/stories-shell--unavailable-model';
const BUSY_STORY = '/#/canvas/stories-shell--busy-session';
const HISTORY_LOADING_STORY = '/#/canvas/stories-shell--history-loading';
const HISTORY_ERROR_STORY = '/#/canvas/stories-shell--history-error';

async function openStory(page: Page, url: string, heading: string) {
  await page.goto(url);
  await expect(page.getByRole('heading', { name: heading })).toBeVisible();
}

test('shell story shows all regions, search states, busy history and destination switching', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, SHELL_STORY, 'Algebra foundations');
  const nav = page.getByRole('navigation', { name: 'Sessions and navigation' });
  const context = page.getByRole('complementary', { name: 'Context' });
  await expect(nav).toBeVisible();
  await expect(context).toBeVisible();
  const workspace = page.getByRole('main', { name: 'Workspace' });
  await expect(workspace).toBeInViewport({ ratio: 1 });
  expect(await workspace.boundingBox()).toMatchObject({ y: 0, height: 820 });
  await expect(nav.getByRole('button', { name: 'Cell respiration, busy' })).toBeVisible();
  await expect(nav.getByText('Busy')).toBeVisible();

  const search = nav.getByRole('textbox', { name: 'Search sessions' });
  await search.fill('essay');
  await expect(nav.getByRole('button', { name: 'Essay feedback' })).toBeVisible();
  await expect(nav.getByRole('button', { name: 'Algebra foundations' })).toHaveCount(0);
  await search.fill('no match');
  await expect(nav.getByText('No matching sessions')).toBeVisible();
  await nav.getByRole('button', { name: 'Clear search' }).click();
  await expect(nav.getByRole('button', { name: 'Algebra foundations' })).toBeVisible();

  await nav.getByRole('button', { name: 'Reading' }).click();
  await expect(page.getByText('Reading destination preview')).toBeVisible();
  await nav.getByRole('button', { name: 'Session workspace' }).click();
  await expect(page.getByRole('heading', { name: 'Algebra foundations' })).toBeVisible();
});

test('compact sidebar and context overlays close with Escape and restore focus', async ({
  page,
}) => {
  await page.setViewportSize({ width: 420, height: 760 });
  await openStory(page, EMPTY_STORY, 'Empty session');
  await page.getByRole('button', { name: 'Show sidebar' }).click();
  const sidebarDialog = page.getByRole('dialog', { name: 'Sessions and navigation' });
  await expect(sidebarDialog).toBeVisible();
  await expect(
    sidebarDialog.getByRole('button', { name: 'Close Sessions and navigation' }),
  ).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sidebarDialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Show sidebar' })).toBeFocused();

  await page.getByRole('button', { name: 'Show sidebar' }).click();
  await sidebarDialog.getByRole('button', { name: 'Empty session' }).click();
  await expect(sidebarDialog).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Empty session' })).toBeVisible();

  await openStory(page, SHELL_STORY, 'Algebra foundations');
  const contextDialog = page.getByRole('dialog', { name: 'Context' });
  await expect(contextDialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(contextDialog).toHaveCount(0);
  await expect(
    page
      .getByRole('button', { name: 'Show context' })
      .or(page.getByRole('button', { name: 'Context' }))
      .first(),
  ).toBeVisible();
});

test('composer draft, send, stop and model reasoning work in the story', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, SHELL_STORY, 'Algebra foundations');
  const message = page.getByRole('textbox', { name: 'Message' });
  await message.fill('Why is the vertex useful?');
  await expect(page.getByRole('button', { name: 'Send' })).toBeEnabled();

  const modelTrigger = page.getByRole('button', { name: 'Model: Tutor model' });
  await expect(modelTrigger).toHaveAttribute('aria-expanded', 'false');
  await modelTrigger.click();
  await expect(modelTrigger).toHaveAttribute('aria-expanded', 'true');
  const modelList = page.getByRole('listbox', { name: 'Model' });
  await expect(modelList).toBeVisible();
  await expect
    .poll(async () => {
      const box = await modelList.boundingBox();
      return box ? box.y >= 0 && box.y + box.height <= 820 : false;
    })
    .toBe(true);
  await expect(modelList.getByRole('option', { name: /Tutor model/ })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(modelList.getByRole('option', { name: /Research model/ })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await page.keyboard.press('End');
  await expect(modelList.getByRole('option', { name: /Writing coach/ })).toBeFocused();
  await page.keyboard.press('Home');
  await expect(modelList.getByRole('option', { name: /Tutor model/ })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(modelList.getByRole('option', { name: /Writing coach/ })).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(modelList.getByRole('option', { name: /Tutor model/ })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(modelList).toHaveCount(0);
  await expect(modelTrigger).toHaveAttribute('aria-expanded', 'false');
  await expect(modelTrigger).toBeFocused();

  await modelTrigger.click();
  await page.keyboard.press('End');
  await expect(modelList.getByRole('option', { name: /Writing coach/ })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(modelList).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Model: Writing coach' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reasoning: concise' })).toBeVisible();

  await page.getByRole('button', { name: 'Model: Writing coach' }).click();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Space');
  await expect(modelList).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Model: Tutor model' })).toBeVisible();

  const reasoningTrigger = page.getByRole('button', { name: 'Reasoning: quick' });
  await expect(reasoningTrigger).toHaveAttribute('aria-expanded', 'false');
  await reasoningTrigger.click();
  await expect(reasoningTrigger).toHaveAttribute('aria-expanded', 'true');
  const reasoningList = page.getByRole('listbox', { name: 'Reasoning level' });
  await expect
    .poll(async () => {
      const box = await reasoningList.boundingBox();
      return box ? box.y >= 0 && box.y + box.height <= 820 : false;
    })
    .toBe(true);
  await expect(reasoningList.getByRole('option', { name: 'quick' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.keyboard.press('End');
  await expect(reasoningList.getByRole('option', { name: 'deep' })).toBeFocused();
  await page.keyboard.press('Space');
  await expect(reasoningList).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Reasoning: deep' })).toBeVisible();

  await page.getByRole('button', { name: 'Send' }).click();
  await expect(message).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
  await expect(message).toBeEnabled();
  await message.fill('Next draft keeps typing');
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0);
  await expect(message).toHaveValue('Next draft keeps typing');
  await expect(page.getByText('Why is the vertex useful?', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Send' }).click();
  await expect(
    page.getByText('Preview response completed without contacting a provider.'),
  ).toBeVisible();
});

for (const width of [420, 900]) {
  test(`catalog loading, missing and unreachable states at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    await openStory(page, '/#/canvas/stories-shell--catalog-loading', 'Algebra foundations');
    await expect(page.getByRole('progressbar', { name: 'Loading models' })).toBeVisible();
    const message = page.getByRole('textbox', { name: 'Message' });
    await message.fill('Waiting for models');
    await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();
    await openStory(page, UNCONFIGURED_STORY, 'Algebra foundations');
    await expect(page.getByRole('button', { name: 'Model: not configured' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();
    await expect(page.getByText('No models are configured for this session.')).toBeVisible();
    await page.getByRole('button', { name: 'Configure', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('Configuration is outside this preview.');

    await openStory(page, UNAVAILABLE_STORY, 'Algebra foundations');
    await expect(
      page.getByRole('button', { name: 'Model: Research model, unavailable' }),
    ).toBeVisible();
    await expect(page.getByText('Provider is unreachable.')).toBeVisible();
    await message.fill('Ready after switching');
    await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();
    await page.getByRole('button', { name: 'Model: Research model, unavailable' }).click();
    await expect(page.getByRole('option', { name: /Research model/ })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    const list = page.getByRole('listbox', { name: 'Model' });
    await expect(list).toBeInViewport({ ratio: 1 });
    const privateDetails = /private-provider|ECONNREFUSED|token=|\/home\/|Local preview/;
    await expect(page.getByText(privateDetails)).toHaveCount(0);
    await expect(page.getByRole('option', { name: privateDetails })).toHaveCount(0);
    await list.getByRole('option', { name: 'Tutor model' }).click();
    await expect(page.getByRole('button', { name: 'Model: Tutor model' })).toBeFocused();
    await expect(message).toHaveValue('Ready after switching');
    await expect(page.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  test(`switching sessions retires the open menu without changing either selection at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 700 });
    await page.clock.install();
    await openStory(page, '/#/canvas/stories-shell--session-switch', 'Algebra foundations');
    const message = page.getByRole('textbox', { name: 'Message' });
    await message.fill('Algebra only');
    const tutor = page.getByRole('button', { name: 'Model: Tutor model' });
    await tutor.click();
    await page.getByRole('option', { name: 'Writing coach' }).click();
    const coach = page.getByRole('button', { name: 'Model: Writing coach' });
    await coach.click();
    const list = page.getByRole('listbox', { name: 'Model' });
    await expect(list).toBeInViewport({ ratio: 1 });
    await page.clock.fastForward(10000);
    await expect(page.getByRole('heading', { name: 'Essay feedback' })).toBeVisible();
    await expect(list).toHaveCount(0);
    await expect(tutor).toBeInViewport();
    await expect(message).toHaveValue('');
    await message.fill('Essay only');
    await page.getByRole('button', { name: 'Show sidebar' }).click();
    await page.getByRole('button', { name: 'Algebra foundations' }).click();
    await expect(coach).toBeInViewport();
    await expect(message).toHaveValue('Algebra only');
  });
}

test('busy session keeps the next draft, and 320-unit doubled text reflows without scrolling', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, BUSY_STORY, 'Algebra foundations');
  const message = page.getByRole('textbox', { name: 'Message' });
  await expect(message).toHaveValue('Stop keeps my next draft');
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
  await message.fill('Updated while busy');
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0);
  await expect(message).toHaveValue('Updated while busy');

  await page.setViewportSize({ width: 320, height: 720 });
  await openStory(page, EMPTY_STORY, 'Empty session');
  await expectNoHorizontalScroll(page);
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
  await page.getByRole('button', { name: 'Show sidebar' }).click();
  const overlay = page.getByRole('dialog', { name: 'Sessions and navigation' });
  await expect(overlay).toBeVisible();
  await doubleInlineText(page);
  await expectNoHorizontalScroll(page);
  await expect(overlay.getByRole('button', { name: 'New session' })).toBeVisible();
  await overlay.getByRole('button', { name: 'Close Sessions and navigation' }).click();
  await expectNoHorizontalScroll(page);
  await expect(page.getByRole('main', { name: 'Workspace' })).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(720);
  await expect(page.getByRole('heading', { name: 'Empty session' })).toBeInViewport({ ratio: 1 });
  await expect(message).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('button', { name: 'Send' })).toBeInViewport({ ratio: 1 });
});

async function nextFrame(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
}

async function markTranscriptScroller(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const main = document.querySelector<HTMLElement>('[role="main"]');
    if (!main) return false;
    const scroller = Array.from(main.querySelectorAll<HTMLElement>('*')).find((element) => {
      const overflow = getComputedStyle(element).overflowY;
      return (
        (overflow === 'auto' || overflow === 'scroll') &&
        element.scrollHeight > element.clientHeight + 10
      );
    });
    if (!scroller) return false;
    scroller.setAttribute('data-testid', 'transcript-scroller');
    return true;
  });
}

test('long transcript follows the bottom only while already at the bottom', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, LONG_STORY, 'Algebra foundations');
  await expect(
    page.getByText(
      'Transcript line 1. This preview fills the workspace so scroll following and review states can be checked.',
    ),
  ).toBeAttached();
  expect(await markTranscriptScroller(page)).toBe(true);
  const scroller = page.getByTestId('transcript-scroller');
  const message = page.getByRole('textbox', { name: 'Message' });
  await expect(message).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();

  await scroller.evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(0);
  await nextFrame(page);
  await message.fill('First while scrolled up');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(
    page.getByText('Preview response completed without contacting a provider.'),
  ).toHaveCount(1);
  expect(await scroller.evaluate((element) => element.scrollTop)).toBeLessThanOrEqual(5);

  await scroller.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect
    .poll(() =>
      scroller.evaluate(
        (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
      ),
    )
    .toBeLessThanOrEqual(1);
  await nextFrame(page);
  await message.fill('Second at bottom');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(
    page.getByText('Preview response completed without contacting a provider.'),
  ).toHaveCount(2);
  await expect
    .poll(() =>
      scroller.evaluate(
        (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
      ),
    )
    .toBeLessThanOrEqual(40);
});

test('fine-pointer desktop shell bounds and resize preserve draft, focus and scroll', async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await openStory(page, LONG_STORY, 'Algebra foundations');
  const message = page.getByRole('textbox', { name: 'Message' });
  await message.fill('Resize draft');
  await message.focus();
  expect(await markTranscriptScroller(page)).toBe(true);
  const scroller = page.getByTestId('transcript-scroller');
  await scroller.evaluate((element) => {
    element.scrollTop = 120;
    element.dispatchEvent(new Event('scroll'));
  });

  const main = page.getByRole('main', { name: 'Workspace' });
  const mainBox = await main.boundingBox();
  expect(mainBox?.height).toBe(700);
  const send = page.getByRole('button', { name: 'Send' });
  expect((await send.boundingBox())?.height).toBe(32);
  const messageBox = await message.boundingBox();
  expect(messageBox?.x).toBeGreaterThanOrEqual(mainBox?.x ?? 0);
  expect((messageBox?.x ?? 0) + (messageBox?.width ?? 0)).toBeLessThanOrEqual(
    (mainBox?.x ?? 0) + (mainBox?.width ?? 0) + 1,
  );
  expect((messageBox?.y ?? 0) + (messageBox?.height ?? 0)).toBeLessThanOrEqual(701);
  await expectNoHorizontalScroll(page);

  await page.setViewportSize({ width: 420, height: 720 });
  await expect(message).toHaveValue('Resize draft');
  await expect(message).toBeFocused();
  expect(await scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(20);

  await page.setViewportSize({ width: 900, height: 700 });
  await expect(message).toHaveValue('Resize draft');
  await expect(message).toBeFocused();
  const restoredScroll = await scroller.evaluate((element) => element.scrollTop);
  expect(restoredScroll).toBeGreaterThan(20);
  expect(restoredScroll).toBeLessThan(300);
  await expectNoHorizontalScroll(page);
});

test.describe('wide touch tablet', () => {
  test.use({ viewport: { width: 900, height: 700 }, hasTouch: true });

  test('shell controls use touch sizing and stay in bounds', async ({ page }) => {
    await openStory(page, EMPTY_STORY, 'Empty session');
    const showSidebar = page.getByRole('button', { name: 'Show sidebar' });
    const send = page.getByRole('button', { name: 'Send' });
    const message = page.getByRole('textbox', { name: 'Message' });
    expect((await showSidebar.boundingBox())?.height).toBe(44);
    expect((await send.boundingBox())?.height).toBe(44);
    const messageBox = await message.boundingBox();
    expect((messageBox?.y ?? 0) + (messageBox?.height ?? 0)).toBeLessThanOrEqual(701);
    await expectNoHorizontalScroll(page);

    await showSidebar.click();
    const nav = page.getByRole('navigation', { name: 'Sessions and navigation' });
    await expect(nav).toBeVisible();
    const navBox = await nav.boundingBox();
    expect(navBox?.width).toBeGreaterThanOrEqual(287);
    expect(navBox?.width).toBeLessThanOrEqual(288);
    expect((await nav.getByRole('button', { name: 'New session' }).boundingBox())?.height).toBe(44);
    await expectNoHorizontalScroll(page);
  });
});

test('sidebar loading and safe error states keep destinations and recover on retry', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, HISTORY_LOADING_STORY, 'New session');
  const nav = page.getByRole('navigation', { name: 'Sessions and navigation' });
  await expect(nav.getByRole('progressbar', { name: 'Loading sessions' })).toBeVisible();
  await expect(nav.getByRole('button', { name: 'Session workspace' })).toBeVisible();

  await openStory(page, HISTORY_ERROR_STORY, 'Algebra foundations');
  await expect(nav.getByRole('alert')).toContainText('Session history unavailable');
  await expect(
    nav.getByText('Session history could not be loaded. Check the local service, then try again.'),
  ).toBeVisible();
  await expect(nav.getByText(/ECONNREFUSED|secret|token/)).toHaveCount(0);
  await nav.getByRole('button', { name: 'Try again' }).click();
  await expect(nav.getByRole('button', { name: 'Algebra foundations' })).toBeVisible();
  await expect(nav.getByRole('button', { name: 'Session workspace' })).toBeVisible();
});

test('regions stay mounted across dock, overlay and hidden states', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, SHELL_STORY, 'Algebra foundations');
  const nav = page.getByRole('navigation', { name: 'Sessions and navigation' });
  await expect(nav).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Context' })).toBeVisible();
  const search = nav.getByRole('textbox', { name: 'Search sessions' });
  await search.fill('essay');

  await page.setViewportSize({ width: 600, height: 760 });
  await expect(nav).toBeVisible();
  await page.setViewportSize({ width: 599, height: 760 });
  const contextDialog = page.getByRole('dialog', { name: 'Context' });
  await expect(contextDialog).toBeVisible();
  await expect(nav).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(contextDialog).toHaveCount(0);
  await expect(nav).toHaveCount(0);

  await page.setViewportSize({ width: 1280, height: 820 });
  await page.getByRole('button', { name: 'Show sidebar' }).click();
  await expect(nav).toBeVisible();
  await expect(nav.getByRole('textbox', { name: 'Search sessions' })).toHaveValue('essay');
  await expect(nav.getByRole('button', { name: 'Essay feedback' })).toBeVisible();
  await expect(nav.getByRole('button', { name: 'Algebra foundations' })).toHaveCount(0);
});

test('compact model selection uses the shared sheet and restores focus', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 760 });
  await openStory(page, EMPTY_STORY, 'Empty session');
  const trigger = page.getByRole('button', { name: 'Model: Tutor model' });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Model' });
  await expect(dialog).toBeVisible();
  const list = dialog.getByRole('listbox', { name: 'Model' });
  await expect(list.getByRole('option', { name: /Tutor model/ })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Model: Writing coach' })).toBeFocused();
});
