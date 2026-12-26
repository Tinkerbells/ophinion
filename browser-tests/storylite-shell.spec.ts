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
const RESTORED_FAILURE_STORY = '/#/canvas/stories-shell--restored-failure';
const MULTI_ATTACHMENT_FAILURE_STORY = '/#/canvas/stories-shell--multi-attachment-failure';
const PREVIOUS_FAILURE_STORY = '/#/canvas/stories-shell--previous-failure';
const IDENTICAL_FAILURE_STORY = '/#/canvas/stories-shell--identical-failure';
const ATTACHMENT_ONLY_FAILURE_STORY = '/#/canvas/stories-shell--attachment-only-failure';
const PICKER_FAILURE_STORY = '/#/canvas/stories-shell--picker-failure';
const UNAVAILABLE_RETRY_FAILURE_STORY = '/#/canvas/stories-shell--unavailable-retry-failure';
const REPEATED_FAILURE_STORY = '/#/canvas/stories-shell--repeated-failure';

async function openStory(page: Page, url: string, heading: string) {
  await page.goto(url);
  await expect(page.getByRole('heading', { name: heading })).toBeVisible();
}

async function blobIsLive(page: Page, url: string): Promise<boolean> {
  return page.evaluate(async (target) => {
    try {
      const response = await fetch(target);
      return response.ok;
    } catch {
      return false;
    }
  }, url);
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
  await expect(workspace.getByLabel(/^You: Why does a quadratic graph/)).toBeVisible();
  await expect(workspace.getByLabel(/^Assistant: A vertex/)).toBeVisible();
  await expect(nav.getByRole('button', { name: 'Cell respiration, busy' })).toBeVisible();
  await expect(nav.getByText('Busy')).toBeVisible();
  const recent = nav.getByRole('button', { name: 'Recent' });
  await recent.click();
  await expect(recent).toHaveAttribute('aria-expanded', 'false');
  await expect(nav.getByRole('button', { name: 'Essay feedback' })).toBeHidden();

  await nav.getByRole('button', { name: 'Search sessions' }).click();
  const search = nav.getByRole('textbox', { name: 'Search sessions' });
  await expect(search).toBeFocused();
  await search.fill('essay');
  await expect(nav.getByRole('button', { name: 'Essay feedback' })).toBeVisible();
  await expect(nav.getByRole('button', { name: 'Algebra foundations' })).toHaveCount(0);
  await search.fill('no match');
  await expect(nav.getByText('No matching sessions')).toBeVisible();
  await nav.getByRole('button', { name: 'Clear search' }).click();
  await expect(recent).toHaveAttribute('aria-expanded', 'false');
  await expect(nav.getByRole('button', { name: 'Essay feedback' })).toBeHidden();
  await recent.click();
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
  const contextTrigger = page.getByRole('button', { name: 'Context', exact: true });
  await contextTrigger.click();
  const contextDialog = page.getByRole('dialog', { name: 'Context' });
  await expect(contextDialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(contextDialog).toHaveCount(0);
  await expect(contextTrigger).toBeFocused();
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
  await expect(page.getByRole('button', { name: 'Reasoning: Medium' })).toBeVisible();

  await page.getByRole('button', { name: 'Model: Writing coach' }).click();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Space');
  await expect(modelList).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Model: Tutor model' })).toBeVisible();

  const reasoningTrigger = page.getByRole('button', { name: 'Reasoning: Low' });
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
  await expect(reasoningList.getByRole('option', { name: 'Low' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.keyboard.press('End');
  await expect(reasoningList.getByRole('option', { name: 'Max' })).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(reasoningList.getByRole('option', { name: 'Extra high' })).toBeFocused();
  await page.keyboard.press('Space');
  await expect(reasoningList).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Reasoning: Extra high' })).toBeVisible();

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
    await expect(page.getByRole('button', { name: 'Configure', exact: true })).toHaveCount(1);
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
    const privateDetails = /ECONNREFUSED|token=|\/home\//;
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
  await expect(page.getByRole('button', { name: 'Send' })).toHaveCount(0);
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

test('copy and fork keep the original conversation and its next draft independent', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await openStory(page, '/#/canvas/stories-shell--conversation', 'Algebra foundations');
  const meter = page.getByRole('button', { name: 'Context window 25% used' });
  const usage = page.getByRole('dialog', { name: 'Context window' });
  await meter.hover();
  await expect(usage).toContainText('25% used');
  await expect(usage).not.toHaveAttribute('aria-modal', 'true');
  await page.keyboard.press('Escape');
  await expect(usage).toBeHidden();
  await meter.focus();
  await expect(usage).toContainText('32k / 128k tokens');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Copy turn' }).click();
  await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    'A vertex is where the curve changes direction. Completing the square makes that turning point visible.',
  );
  const message = page.getByRole('textbox', { name: 'Message' });
  await message.fill('Continue in the original');
  await page.getByRole('button', { name: 'Fork chat from here' }).click();
  await expect(page.getByRole('heading', { name: 'Branch of Algebra foundations' })).toBeVisible();
  await expect(message).toHaveValue('');
  await expect(page.getByLabel(/^Assistant: A vertex/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Context window: No context data' })).toBeVisible();
  await message.fill('Explore another method');
  await page.getByRole('button', { name: 'Algebra foundations', exact: true }).click();
  await expect(message).toHaveValue('Continue in the original');
});

test('composer keeps the next question and local materials when generation stops', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1120, height: 700 });
  await openStory(page, '/#/canvas/stories-shell--responding', 'Algebra foundations');
  const message = page.getByRole('textbox', { name: 'Message' });
  await expect(page.getByRole('button', { name: 'Dictation unavailable' })).toBeDisabled();
  await page.keyboard.press('Alt+l');
  await expect(message).toBeFocused();
  await message.fill('Explain these notes');
  await page.getByRole('button', { name: 'Add attachment' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByText('Upload files', { exact: true }).click();
  await (
    await chooser
  ).setFiles([
    { name: 'algebra.txt', mimeType: 'text/plain', buffer: Buffer.from('Vertex form') },
    { name: 'exercise.txt', mimeType: 'text/plain', buffer: Buffer.from('Solve for x') },
  ]);
  await expect(page.getByText('algebra.txt', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(message).toHaveValue('Explain these notes');
  await expect(page.getByText('exercise.txt', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('Explain these notes', { exact: true })).toBeVisible();
  await expect(page.getByText('algebra.txt', { exact: true })).toHaveCount(1);
});

test('an image can be added and removed from a compact draft', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 680 });
  await openStory(page, EMPTY_STORY, 'Empty session');
  const image = await page.getByRole('heading', { name: 'Empty session' }).screenshot();
  await page.getByRole('button', { name: 'Add attachment' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByText('Add image', { exact: true }).click();
  await (await chooser).setFiles({ name: 'diagram.png', mimeType: 'image/png', buffer: image });
  const remove = page.getByRole('button', { name: /Remove.*diagram.png/ });
  await expect(remove).toBeInViewport();
  await expectNoHorizontalScroll(page);
  await remove.click();
  await expect(remove).toBeHidden();
});

test('restored failure edits and retries the visible draft with keyboard on wide layout', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, MULTI_ATTACHMENT_FAILURE_STORY, 'Failure preview');
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('Message not sent');
  await expect(alert).toContainText('Check the connection and try again.');
  const retry = page.getByRole('button', { name: 'Send edited draft' });
  await expect(retry).toBeVisible();
  expect((await retry.boundingBox())?.height).toBe(28);
  expect(
    (await page.getByRole('button', { name: 'Send', exact: true }).boundingBox())?.height,
  ).toBe(32);
  expect((await page.getByRole('button', { name: 'Add attachment' }).boundingBox())?.height).toBe(
    28,
  );
  const firstRemove = page.getByRole('button', { name: 'Remove file attachment vertex-notes.txt' });
  const secondRemove = page.getByRole('button', {
    name: 'Remove file attachment vertex-extra.txt',
  });
  for (const remove of [firstRemove, secondRemove]) {
    expect((await remove.boundingBox())?.height).toBe(28);
    expect((await remove.boundingBox())?.width).toBe(28);
  }
  await retry.focus();
  await expect(retry).toBeFocused();
  expect(await retry.evaluate((element) => getComputedStyle(element).boxShadow)).not.toBe('none');

  const message = page.getByRole('textbox', { name: 'Message' });
  await firstRemove.focus();
  await page.keyboard.press('Enter');
  await expect(firstRemove).toHaveCount(0);
  await expect(secondRemove).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(secondRemove).toHaveCount(0);
  await expect(message).toBeFocused();
  await expect(message).toHaveValue('How do I find the vertex?');
  await message.fill('Edited vertex question');
  await retry.focus();
  await page.keyboard.press('Space');
  await expect(page.getByText('Message not sent')).toBeHidden();
  await expect(page.getByLabel(/^You: Edited vertex question$/)).toBeVisible();
  await expect(message).toBeFocused();
  await expect(page.getByTestId('composer-attachment-chip')).toHaveCount(0);
  await expectNoHorizontalScroll(page);
});

test('previous failure retries its submission with pointer and keeps the next draft', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, PREVIOUS_FAILURE_STORY, 'Failure preview');
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('Message not sent');
  const retry = page.getByRole('button', { name: 'Try sending again' });
  await expect(retry).toBeVisible();
  expect((await retry.boundingBox())?.height).toBe(28);
  const message = page.getByRole('textbox', { name: 'Message' });
  await expect(message).toHaveValue('Next draft');
  const chips = page.getByTestId('composer-attachment-chip');
  await expect(chips).toHaveCount(1);
  await expect(chips.getByText('next-notes.txt', { exact: true })).toBeVisible();
  await expect(chips.getByText('first-notes.txt', { exact: true })).toHaveCount(0);
  const removeNext = page.getByRole('button', { name: 'Remove file attachment next-notes.txt' });
  expect((await removeNext.boundingBox())?.height).toBe(28);
  expect((await removeNext.boundingBox())?.width).toBe(28);

  await retry.click();
  await expect(page.getByText('Message not sent')).toBeHidden();
  await expect(
    page.getByLabel(/^You: First question\. Attachments: first-notes\.txt$/),
  ).toBeVisible();
  await expect(message).toHaveValue('Next draft');
  await expect(chips.getByText('next-notes.txt', { exact: true })).toBeVisible();
  await expectNoHorizontalScroll(page);
});

test('identical next drafts stay preserved after retrying the failed submission', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, IDENTICAL_FAILURE_STORY, 'Failure preview');
  await expect(page.getByRole('alert')).toContainText('Message not sent');
  const retry = page.getByRole('button', { name: 'Try sending again' });
  const message = page.getByRole('textbox', { name: 'Message' });
  const chips = page.getByTestId('composer-attachment-chip');
  await expect(message).toHaveValue('First question');
  await expect(chips.getByText('first-notes.txt', { exact: true })).toBeVisible();
  await retry.click();
  await expect(page.getByText('Message not sent')).toBeHidden();
  await expect(
    page.getByLabel(/^You: First question\. Attachments: first-notes\.txt$/),
  ).toBeVisible();
  await expect(message).toHaveValue('First question');
  await expect(chips.getByText('first-notes.txt', { exact: true })).toBeVisible();
});

test('attachment-only edits stay separate from the retried submission', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, ATTACHMENT_ONLY_FAILURE_STORY, 'Failure preview');
  await expect(page.getByRole('alert')).toContainText('Message not sent');
  const retry = page.getByRole('button', { name: 'Try sending again' });
  const message = page.getByRole('textbox', { name: 'Message' });
  const chips = page.getByTestId('composer-attachment-chip');
  await expect(message).toHaveValue('');
  await expect(chips.getByText('next-notes.txt', { exact: true })).toBeVisible();
  await retry.click();
  await expect(page.getByText('Message not sent')).toBeHidden();
  await expect(
    page.getByLabel(/^You: First question\. Attachments: first-notes\.txt$/),
  ).toBeVisible();
  await expect(message).toHaveValue('');
  await expect(chips.getByText('next-notes.txt', { exact: true })).toBeVisible();
});

test('retry action disables with safe reasons for blank drafts and unavailable models', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, RESTORED_FAILURE_STORY, 'Failure preview');
  const message = page.getByRole('textbox', { name: 'Message' });
  const retry = page.getByRole('button', { name: 'Send edited draft' });
  await message.fill('');
  await expect(retry).toBeDisabled();
  await expect(page.getByText('Type a message before sending.')).toBeVisible();
  await message.fill('Edited');
  await expect(retry).toBeEnabled();

  await openStory(page, UNAVAILABLE_RETRY_FAILURE_STORY, 'Failure preview');
  const unavailableAlert = page.getByRole('alert');
  await expect(unavailableAlert).toContainText('Message not sent');
  await expect(page.getByRole('button', { name: 'Send edited draft' })).toBeDisabled();
  await expect(unavailableAlert.getByText('Provider is unreachable.')).toBeVisible();
});

test('picker attachment stays live through failed send retry and releases on removal', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, PICKER_FAILURE_STORY, 'Failure preview');
  const message = page.getByRole('textbox', { name: 'Message' });
  await message.fill('Retry image');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  await page.getByRole('button', { name: 'Add attachment' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByText('Upload files', { exact: true }).click();
  await (await chooser).setFiles({ name: 'sketch.png', mimeType: 'image/png', buffer: png });
  const chip = page.getByTestId('composer-attachment-chip');
  await expect(chip).toContainText('sketch.png');
  const blobUrl = (await chip.locator('img').getAttribute('src')) ?? '';
  expect(blobUrl).toMatch(/^blob:/);
  expect(await blobIsLive(page, blobUrl)).toBe(true);

  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Message not sent');
  await expect(chip).toContainText('sketch.png');
  expect(await blobIsLive(page, blobUrl)).toBe(true);

  await page.getByRole('button', { name: 'Send edited draft' }).click();
  await expect(page.getByText('Message not sent')).toBeHidden();
  await expect(page.getByLabel(/^You: Retry image\. Attachments: sketch\.png$/)).toBeVisible();
  expect(await blobIsLive(page, blobUrl)).toBe(true);

  await page.getByRole('button', { name: 'Add attachment' }).click();
  const secondChooser = page.waitForEvent('filechooser');
  await page.getByText('Upload files', { exact: true }).click();
  await (
    await secondChooser
  ).setFiles({
    name: 'second.png',
    mimeType: 'image/png',
    buffer: png,
  });
  const secondChip = page.getByTestId('composer-attachment-chip');
  await expect(secondChip).toContainText('second.png');
  const secondBlobUrl = (await secondChip.locator('img').getAttribute('src')) ?? '';
  expect(secondBlobUrl).toMatch(/^blob:/);
  await page.getByRole('button', { name: 'Remove image attachment second.png' }).click();
  await expect(secondChip).toHaveCount(0);
  expect(await blobIsLive(page, secondBlobUrl)).toBe(false);
});

test('focus returns to the composer input on retry and after repeated failure', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, REPEATED_FAILURE_STORY, 'Failure preview');
  const retry = page.getByRole('button', { name: 'Send edited draft' });
  const message = page.getByRole('textbox', { name: 'Message' });
  await retry.focus();
  await page.keyboard.press('Space');
  await expect(page.getByText('Message not sent')).toBeVisible();
  await expect(message).toBeFocused();
  await retry.focus();
  await page.keyboard.press('Space');
  await expect(page.getByText('Message not sent')).toBeHidden();
  await expect(page.getByLabel(/^You: Try twice$/)).toBeVisible();
  await expect(message).toBeFocused();
});

test.describe('compact touch failure controls', () => {
  test.use({ viewport: { width: 390, height: 760 }, hasTouch: true });

  test('restored failure keeps touch targets and accessible removal and retry labels', async ({
    page,
  }) => {
    await openStory(page, RESTORED_FAILURE_STORY, 'Failure preview');
    await expect(page.getByRole('alert')).toContainText('Message not sent');
    const retry = page.getByRole('button', { name: 'Send edited draft' });
    expect((await retry.boundingBox())?.height).toBe(44);
    expect(
      (await page.getByRole('button', { name: 'Send', exact: true }).boundingBox())?.height,
    ).toBe(44);
    expect((await page.getByRole('button', { name: 'Add attachment' }).boundingBox())?.height).toBe(
      44,
    );
    const remove = page.getByRole('button', { name: 'Remove file attachment vertex-notes.txt' });
    await expect(remove).toBeVisible();
    expect((await remove.boundingBox())?.height).toBe(44);
    expect((await remove.boundingBox())?.width).toBe(44);
    await expectNoHorizontalScroll(page);
    await remove.tap();
    await expect(remove).toHaveCount(0);
    await page.getByRole('textbox', { name: 'Message' }).fill('Compact edited');
    await retry.tap();
    await expect(page.getByLabel(/^You: Compact edited$/)).toBeVisible();
    await expect(page.getByText('Message not sent')).toBeHidden();
    await expectNoHorizontalScroll(page);
  });

  test('previous failure retry keeps the next draft on touch', async ({ page }) => {
    await openStory(page, PREVIOUS_FAILURE_STORY, 'Failure preview');
    const retry = page.getByRole('button', { name: 'Try sending again' });
    expect((await retry.boundingBox())?.height).toBe(44);
    const removeNext = page.getByRole('button', { name: 'Remove file attachment next-notes.txt' });
    expect((await removeNext.boundingBox())?.height).toBe(44);
    expect((await removeNext.boundingBox())?.width).toBe(44);
    const message = page.getByRole('textbox', { name: 'Message' });
    await expect(message).toHaveValue('Next draft');
    await retry.tap();
    await expect(page.getByText('Message not sent')).toBeHidden();
    await expect(
      page.getByLabel(/^You: First question\. Attachments: first-notes\.txt$/),
    ).toBeVisible();
    await expect(message).toHaveValue('Next draft');
    await expect(
      page.getByTestId('composer-attachment-chip').getByText('next-notes.txt', { exact: true }),
    ).toBeVisible();
    await expectNoHorizontalScroll(page);
  });
});

test('changing system appearance keeps the open picker, focus and draft', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await openStory(page, '/#/canvas/stories-shell--conversation', 'Algebra foundations');
  const message = page.getByRole('textbox', { name: 'Message' });
  await message.fill('What happens if the coefficient is negative?');
  await page.getByRole('button', { name: 'Model: Tutor model' }).click();
  const selected = page.getByRole('option', { name: /Tutor model/ });
  await expect(selected).toBeFocused();
  const heading = page.getByRole('heading', { name: 'Algebra foundations' });
  const lightColor = await heading.evaluate((node) => getComputedStyle(node).color);
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(heading).not.toHaveCSS('color', lightColor);
  await expect(selected).toBeFocused();
  await expect(selected).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Escape');
  await expect(message).toHaveValue('What happens if the coefficient is negative?');
});

test('a narrow long draft scrolls inside the input without pushing actions away', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 540 });
  await openStory(page, '/#/canvas/stories-shell--long-draft', 'Algebra foundations');
  const message = page.getByRole('textbox', { name: 'Message' });
  await message.focus();
  await page.keyboard.press('Control+End');
  await expect.poll(() => message.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  const draft = await message.inputValue();
  await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
  await page.getByRole('button', { name: 'Exit fullscreen' }).click();
  await expect(message).toHaveValue(draft);
  await expect(message).toBeFocused();
  await expect(page.getByRole('button', { name: 'Send' })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('button', { name: 'Model: Tutor model' })).toBeInViewport({
    ratio: 1,
  });
  await expectNoHorizontalScroll(page);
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

  await expect
    .poll(() =>
      scroller.evaluate(
        (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
      ),
    )
    .toBeLessThanOrEqual(1);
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

  test('touch opens context usage on press and returns focus on dismissal', async ({ page }) => {
    await openStory(page, '/#/canvas/stories-shell--conversation', 'Algebra foundations');
    const trigger = page.getByRole('button', { name: 'Context window 25% used' });
    await trigger.focus();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await trigger.tap();
    const dialog = page.getByRole('dialog', { name: 'Context window' });
    await expect(dialog).toHaveAttribute('aria-modal', 'true');
    await expect(dialog).toContainText('32k / 128k tokens');
    await dialog.getByRole('button', { name: 'Close' }).tap();
    await expect(trigger).toBeFocused();
  });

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
    await expect(nav).toHaveCSS('width', '319px');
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
  const local = nav.getByRole('button', { name: 'Unsent notes' });
  await expect(local).toBeVisible();
  await expect(nav.getByRole('button', { name: 'Algebra foundations' })).toHaveCount(0);
  await nav.getByRole('button', { name: 'Search sessions' }).click();
  const search = nav.getByRole('textbox', { name: 'Search sessions' });
  await search.fill('algebra');
  await expect(local).toHaveCount(0);
  await expect(nav.getByText('No matching sessions')).toBeVisible();
  await search.fill('UNSENT');
  await expect(local).toBeVisible();
  await expect(nav.getByRole('button', { name: /Delete/ })).toHaveCount(0);
  const retry = nav.getByRole('button', { name: 'Try again' });
  await retry.focus();
  await expect(retry).toBeFocused();
  await retry.press('Enter');
  await expect(nav.getByRole('alert')).toHaveCount(0);
  await expect(local).toBeVisible();
  await search.clear();
  await expect(nav.getByRole('button', { name: 'Algebra foundations', exact: true })).toBeVisible();
  await expect(nav.getByRole('button', { name: 'Session workspace' })).toBeVisible();
});

test('regions stay mounted across dock, overlay and hidden states', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, SHELL_STORY, 'Algebra foundations');
  const nav = page.getByRole('navigation', { name: 'Sessions and navigation' });
  await expect(nav).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Context' })).toBeVisible();
  await nav.getByRole('button', { name: 'Search sessions' }).click();
  const search = nav.getByRole('textbox', { name: 'Search sessions' });
  await expect(search).toBeFocused();
  await search.fill('essay');

  await page.setViewportSize({ width: 600, height: 760 });
  await expect(nav).toBeVisible();
  await expect(page.getByText('Alt+L to focus')).toBeHidden();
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

test('wide pickers stay anchored with a fractional visual viewport inset', async ({ page }) => {
  await page.setViewportSize({ width: 1120, height: 700 });
  await page.addInitScript(() => {
    Object.defineProperty(window.visualViewport, 'height', { get: () => window.innerHeight - 0.5 });
  });
  await openStory(page, EMPTY_STORY, 'Empty session');
  for (const [name, label] of [
    ['Model: Tutor model', 'Model'],
    ['Reasoning: Medium', 'Reasoning level'],
  ] as const) {
    const trigger = page.getByRole('button', { name });
    await trigger.click();
    const menu = page.getByRole('listbox', { name: label });
    await expect(menu).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect
      .poll(async () => {
        const button = await trigger.boundingBox();
        const box = await menu.boundingBox();
        return (
          box &&
          button &&
          Math.abs(box.x - button.x) < 1 &&
          Math.abs(button.y - box.y - box.height - 8) < 1
        );
      })
      .toBe(true);
    await trigger.click();
    await expect(menu).toBeHidden();
    await trigger.click();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
  }
});
test('phone model sheet opens at the bottom with reasoning inside it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 });
  await openStory(page, EMPTY_STORY, 'Empty session');
  await expect(page.getByRole('button', { name: /^Reasoning:/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Model: Tutor model' }).click();
  const dialog = page.getByRole('dialog', { name: 'Model' });
  const title = dialog.getByRole('heading', { name: 'Model' });
  expect((await title.boundingBox())?.y).toBeGreaterThan(300);
  const high = dialog.getByRole('radio', { name: 'High', exact: true });
  await high.click();
  await expect(high).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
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
