import { expect, test, type Locator, type Page } from '@playwright/test';

declare global {
  interface Window {
    __revealSamples?: number[];
    __revealObserver?: MutationObserver;
  }
}

const STREAMING_STORY = '/#/canvas/stories-streaming--streaming-reply';
const LONG_HISTORY_STORY = '/#/canvas/stories-streaming--long-history';

const FIRST_TEXT = 'First arrived chunk.';
const BURST_TEXT =
  'First arrived chunk. The burst grows in measured pieces while only arrived characters paint.';
const BURST_SUFFIX = BURST_TEXT.slice(FIRST_TEXT.length);
const LONG_REPLY_TEXT =
  'A long streamed reply exercises pacing and layout without invented text. '.repeat(320);
const REDUCED_MOTION_FULL_TEXT = FIRST_TEXT + LONG_REPLY_TEXT;
const FINAL_ANSWER =
  'Final streamed answer. The authoritative terminal result replaces any partial text.';
const FIRST_REASONING = 'Compare the received prefix with the answer before deciding what to show.';

async function openStory(page: Page, url: string, heading = 'Streaming reply') {
  await page.goto(url);
  await expect(page.getByRole('heading', { name: heading })).toBeVisible();
}

async function startTurn(page: Page, expectedDraft = 'Explain how a streamed reply arrives.') {
  const message = page.getByRole('textbox', { name: 'Message' });
  await expect(message).toHaveValue(expectedDraft);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
}

async function controlHeight(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return Math.round(box?.height ?? 0);
}

function answerLocator(page: Page): Locator {
  return page.locator('[data-testid^="message-answer-"]').last();
}

async function installRevealSampler(page: Page): Promise<void> {
  await page.evaluate(() => {
    const elements = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid^="message-answer-"]'),
    );
    const element = elements.at(-1);
    const samples: number[] = [];
    const record = () => {
      const length = (element?.textContent ?? '').length;
      if (samples.at(-1) !== length) samples.push(length);
    };
    const observer = new MutationObserver(record);
    if (element) {
      observer.observe(element, { subtree: true, childList: true, characterData: true });
    }
    record();
    window.__revealSamples = samples;
    window.__revealObserver = observer;
  });
}

async function readRevealSamples(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    window.__revealObserver?.disconnect();
    return window.__revealSamples ?? [];
  });
}

test('reasoning transitions from Thinking to Reasoning, stays out of copy, and re-expands after completion', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, STREAMING_STORY);
  await startTurn(page);

  await expect(
    page.getByRole('status', { name: 'Assistant is replying', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy turn', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Copy message', exact: true })).toHaveCount(0);
  await expect(page.locator('[data-testid^="message-answer-"]')).toHaveCount(0);

  await page.getByRole('button', { name: 'Emit reasoning', exact: true }).click();
  const thinking = page.getByRole('button', { name: 'Thinking', exact: true });
  await expect(thinking).toBeVisible();
  await expect(thinking).toHaveAttribute('aria-expanded', 'true');
  await expect(thinking).toHaveAttribute('aria-busy', 'true');
  await expect(thinking).toHaveAccessibleName('Thinking');
  expect(await controlHeight(thinking)).toBe(32);
  await expect(page.getByRole('status', { name: 'Reasoning in progress' })).toBeAttached();
  await expect(page.getByText(FIRST_REASONING, { exact: true })).toBeVisible();
  await expect(
    page.getByRole('status', { name: 'Assistant is replying', exact: true }),
  ).toHaveCount(0);
  await expect(page.locator('[data-testid^="message-answer-"]')).toHaveCount(0);

  await page.getByRole('button', { name: 'Emit first text', exact: true }).click();
  const reasoning = page.getByRole('button', { name: 'Reasoning', exact: true });
  await expect(reasoning).toBeVisible();
  await expect(reasoning).toHaveAttribute('aria-expanded', 'true');
  await expect(reasoning).not.toHaveAttribute('aria-busy', 'true');
  await expect(page.getByRole('status', { name: 'Reasoning complete' })).toBeAttached();
  await expect(page.getByRole('status', { name: 'Reasoning in progress' })).toHaveCount(0);
  await expect(answerLocator(page)).toHaveText(FIRST_TEXT);
  const reasoningBox = await reasoning.boundingBox();
  const answerBox = await answerLocator(page).boundingBox();
  expect(reasoningBox).not.toBeNull();
  expect(answerBox).not.toBeNull();
  expect((reasoningBox?.y ?? 0) + (reasoningBox?.height ?? 0)).toBeLessThanOrEqual(
    answerBox?.y ?? 0,
  );
  await expect(page.getByRole('button', { name: 'Copy turn', exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Complete reply', exact: true }).click();
  await expect(answerLocator(page)).toHaveText(FINAL_ANSWER);
  await expect(page.getByRole('button', { name: 'Reasoning', exact: true })).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  await expect(page.getByText(FIRST_REASONING, { exact: true })).toHaveCount(0);
  await expect(page.getByRole('status', { name: 'Reasoning complete' })).toBeAttached();
  await expect(page.getByRole('button', { name: 'Copy turn', exact: true })).toBeVisible();
  await reasoning.click();
  await expect(reasoning).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByText(FIRST_REASONING, { exact: true })).toBeVisible();
  await reasoning.click();
  await expect(reasoning).toHaveAttribute('aria-expanded', 'false');
  await page.getByRole('button', { name: 'Copy turn', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(FINAL_ANSWER);
  expect(copied).not.toContain(FIRST_REASONING);
});

test('reasoning disclosure is keyboard, pointer and touch operable with 44-unit touch targets', async ({
  page,
}) => {
  await page.setViewportSize({ width: 420, height: 760 });
  await page.emulateMedia({ colorScheme: 'light' });
  await openStory(page, STREAMING_STORY);
  await startTurn(page);
  await page.getByRole('button', { name: 'Emit reasoning', exact: true }).click();
  const trigger = page.getByRole('button', { name: 'Thinking', exact: true });
  await expect(trigger).toBeVisible();
  expect(await controlHeight(trigger)).toBeGreaterThanOrEqual(44);
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');

  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByText(FIRST_REASONING, { exact: true })).toHaveCount(0);

  await trigger.focus();
  await page.keyboard.press('Space');
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByText(FIRST_REASONING, { exact: true })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');

  await page.getByRole('button', { name: 'Emit first text', exact: true }).click();
  const completed = page.getByRole('button', { name: 'Reasoning', exact: true });
  await expect(completed).toHaveAttribute('aria-expanded', 'true');
  await expect(completed).not.toHaveAttribute('aria-busy', 'true');
  expect(await controlHeight(completed)).toBeGreaterThanOrEqual(44);
});

test('toggled-open reasoning stays expanded after completion and text-only replies have no block', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, STREAMING_STORY);
  await startTurn(page);
  await page.getByRole('button', { name: 'Emit reasoning', exact: true }).click();
  const thinking = page.getByRole('button', { name: 'Thinking', exact: true });
  await expect(thinking).toHaveAttribute('aria-expanded', 'true');
  await thinking.focus();
  await page.keyboard.press('Space');
  await expect(thinking).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Enter');
  await expect(thinking).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('button', { name: 'Complete reply', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Reasoning', exact: true })).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await expect(page.getByText(FIRST_REASONING, { exact: true })).toBeVisible();

  await page.getByRole('textbox', { name: 'Message' }).fill('Text only reply');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Emit first text', exact: true }).click();
  await expect(page.locator('[data-testid^="message-answer-"]').last()).toHaveText(FIRST_TEXT);
  const textOnlyTurn = page.locator('[role="article"]').last();
  await expect(textOnlyTurn.getByRole('button', { name: 'Thinking', exact: true })).toHaveCount(0);
  await expect(textOnlyTurn.getByRole('button', { name: 'Reasoning', exact: true })).toHaveCount(0);
});

test('paced reveal paints only arrived text, starts whole, snaps on completion and respects reduced motion', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, STREAMING_STORY);
  await startTurn(page);
  await expect(page.locator('[data-testid^="message-answer-"]')).toHaveCount(0);

  await page.getByRole('button', { name: 'Emit first text', exact: true }).click();
  await expect(answerLocator(page)).toHaveText(FIRST_TEXT);
  await expect(page.getByRole('button', { name: 'Copy turn', exact: true })).toHaveCount(0);

  await installRevealSampler(page);
  await page.getByRole('button', { name: 'Emit burst', exact: true }).click();
  await expect(answerLocator(page)).toHaveText(BURST_TEXT);
  const samples = await readRevealSamples(page);
  expect(samples[0]).toBe(FIRST_TEXT.length);
  expect(samples.at(-1)).toBe(BURST_TEXT.length);
  expect(samples.some((length) => length > FIRST_TEXT.length && length < BURST_TEXT.length)).toBe(
    true,
  );
  for (let index = 1; index < samples.length; index += 1) {
    expect(samples[index] ?? 0).toBeGreaterThanOrEqual(samples[index - 1] ?? 0);
  }
  expect(samples.every((length) => length <= BURST_TEXT.length)).toBe(true);
  await expect(page.getByRole('button', { name: 'Copy turn', exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Complete reply', exact: true }).click();
  await expect(answerLocator(page)).toHaveText(FINAL_ANSWER);
  await expect(page.getByRole('button', { name: 'Copy turn', exact: true })).toBeVisible();

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('textbox', { name: 'Message' }).fill('Reduced motion turn');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByRole('button', { name: 'Emit first text', exact: true }).click();
  await expect(page.locator('[data-testid^="message-answer-"]').last()).toHaveText(FIRST_TEXT);
  await installRevealSampler(page);
  await page.getByRole('button', { name: 'Emit long burst', exact: true }).click();
  await expect(page.locator('[data-testid^="message-answer-"]').last()).toHaveText(
    REDUCED_MOTION_FULL_TEXT,
  );
  const reducedSamples = await readRevealSamples(page);
  // The Markdown renderer trims the source's trailing space from rendered paragraph text.
  expect(reducedSamples).toEqual([FIRST_TEXT.length, REDUCED_MOTION_FULL_TEXT.trimEnd().length]);
});

test('follow stays near bottom, keeps a far reader anchored, preserves disclosure position and memoizes history', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, LONG_HISTORY_STORY);
  await expect(page.getByText('History line 24.', { exact: false })).toBeVisible();
  await page.evaluate(() => {
    const first = document.querySelector('[role="article"]');
    first?.setAttribute('data-history-stable', 'true');
  });
  await startTurn(page, 'Stream after scrolling through history.');
  await page.getByRole('button', { name: 'Emit reasoning', exact: true }).click();
  await page.getByRole('button', { name: 'Emit first text', exact: true }).click();
  await expect(answerLocator(page)).toHaveText(FIRST_TEXT);

  const scroller = page.getByTestId('transcript-scroller');
  const nearBottom = async () =>
    scroller.evaluate((element) => {
      const metrics = element as HTMLElement;
      return metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop <= 24;
    });
  await expect.poll(nearBottom).toBe(true);

  await page.getByRole('button', { name: 'Emit long burst', exact: true }).click();
  await expect
    .poll(async () => (await answerLocator(page).textContent())?.length ?? 0)
    .toBe((FIRST_TEXT + LONG_REPLY_TEXT).trimEnd().length);
  await expect.poll(nearBottom).toBe(true);

  await scroller.evaluate((element) => {
    const metrics = element as HTMLElement;
    metrics.scrollTop = 0;
    metrics.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(0);

  await page.getByRole('button', { name: 'Emit burst', exact: true }).click();
  await expect
    .poll(async () => (await answerLocator(page).textContent())?.length ?? 0)
    .toBe((FIRST_TEXT + LONG_REPLY_TEXT + BURST_SUFFIX).trimEnd().length);
  expect(await scroller.evaluate((element) => element.scrollTop)).toBeLessThanOrEqual(1);
  expect(
    await page.evaluate(() =>
      document.querySelector('[role="article"]')?.getAttribute('data-history-stable'),
    ),
  ).toBe('true');

  const reasoningTrigger = page.getByRole('button', { name: 'Reasoning', exact: true });
  await reasoningTrigger.evaluate((element) => element.scrollIntoView({ block: 'center' }));
  await expect(reasoningTrigger).toBeInViewport();
  const before = await reasoningTrigger.boundingBox();
  await expect(reasoningTrigger).toHaveAttribute('aria-expanded', 'true');
  await reasoningTrigger.click();
  await expect(reasoningTrigger).toHaveAttribute('aria-expanded', 'false');
  await expect
    .poll(async () => Math.round((await reasoningTrigger.boundingBox())?.y ?? 0))
    .toBe(Math.round(before?.y ?? 0));

  await scroller.evaluate((element) => {
    const metrics = element as HTMLElement;
    metrics.scrollTop = metrics.scrollHeight;
    metrics.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
  await expect.poll(nearBottom).toBe(true);
  const beforeBottomBurst = (await answerLocator(page).textContent())?.length ?? 0;
  await page.getByRole('button', { name: 'Emit burst', exact: true }).click();
  await expect
    .poll(async () => (await answerLocator(page).textContent())?.length ?? 0)
    .toBe(beforeBottomBurst + BURST_SUFFIX.length);
  await expect.poll(nearBottom).toBe(true);
});

test('stopped partial shows the stopped marker and copy excludes reasoning; failure removes the partial', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, STREAMING_STORY);
  await startTurn(page);
  await page.getByRole('button', { name: 'Emit reasoning', exact: true }).click();
  await page.getByRole('button', { name: 'Emit first text', exact: true }).click();
  await expect(answerLocator(page)).toHaveText(FIRST_TEXT);
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  await expect(page.getByText('Stopped', { exact: true })).toBeVisible();
  await expect(page.getByText(FIRST_TEXT, { exact: true })).toBeVisible();
  const copy = page.getByRole('button', { name: 'Copy turn', exact: true });
  await expect(copy).toBeVisible();
  await copy.click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(FIRST_TEXT);

  await page.getByRole('textbox', { name: 'Message' }).fill('Fail after partial');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByRole('button', { name: 'Emit first text', exact: true }).click();
  await expect(page.locator('[data-testid^="message-answer-"]').last()).toHaveText(FIRST_TEXT);
  await page.getByRole('button', { name: 'Fail reply', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Message not sent');
  await expect(page.getByText(FIRST_TEXT, { exact: true })).toHaveCount(1);
  await expect(
    page.getByRole('status', { name: 'Assistant is replying', exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('Fail after partial');
});
