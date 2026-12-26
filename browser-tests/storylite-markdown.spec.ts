import { expect, test, type Locator, type Page } from '@playwright/test';

const FORMATTING_STORY = '/#/canvas/stories-markdown--formatting';
const CODE_MATH_STORY = '/#/canvas/stories-markdown--code-math-diagram';
const RESTRICTED_STORY = '/#/canvas/stories-markdown--restricted-destinations';
const WIDE_TABLE_STORY = '/#/canvas/stories-markdown--wide-table';
const EMPTY_STORY = '/#/canvas/stories-markdown--empty';
const LIVE_APPEARANCE_STORY = '/#/canvas/stories-markdown--live-appearance';
const COMPACT_STORY = '/#/canvas/stories-markdown--compact-muted';

function answer(page: Page): Locator {
  return page.getByTestId('message-answer-story');
}

async function openStory(page: Page, url: string, heading?: string) {
  await page.goto(url);
  if (heading !== undefined) {
    await expect(page.getByRole('heading', { name: heading, level: 1 })).toBeVisible();
  } else {
    await expect(page.getByTestId('message-answer-story')).toBeVisible();
  }
}

async function selectAnswerContents(page: Page) {
  await page.evaluate(() => {
    const element = document.querySelector('[data-testid="message-answer-story"]');
    if (!element) throw new Error('Missing Markdown story answer');
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    if (!selection) throw new Error('Missing selection');
    selection.removeAllRanges();
    selection.addRange(range);
  });
}

test('formats Markdown constructs, exposes labeled copy controls and copies source', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openStory(page, FORMATTING_STORY, 'Rendering check');
  const root = answer(page);

  await expect(root.locator('strong')).toHaveText('bold text');
  await expect(root.locator('code').filter({ hasText: 'inline code' }).first()).toBeVisible();
  const link = root.getByRole('link', { name: 'a link', exact: true });
  await expect(link).toHaveAttribute('href', 'https://example.com/docs');
  await expect(root.locator('ol > li').first()).toContainText('First step');
  await expect(root.locator('ol li ul li').first()).toHaveText('Nested bullet');
  const tasks = root.locator('input[type="checkbox"]');
  await expect(tasks).toHaveCount(2);
  await expect(tasks.nth(0)).toBeChecked();
  await expect(tasks.nth(1)).not.toBeChecked();
  await expect(root.locator('table th').first()).toHaveText('Concept');
  await expect(root.locator('table td').filter({ hasText: 'Strong' })).toBeVisible();
  await expect(root).toContainText('Helpful callout');
  await expect(root.locator('blockquote')).toContainText('Quoted paragraph');
  await expect(root.locator('blockquote code').first()).toContainText('const x = 1');
  await expect(root.getByRole('link', { name: 'https://example.com/auto' })).toHaveAttribute(
    'href',
    'https://example.com/auto',
  );

  await root.getByRole('button', { name: 'Preview image' }).click();
  const preview = page.getByRole('dialog', { name: 'Preview image' });
  await expect(preview).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();

  await link.click({ button: 'right' });
  const linkMenu = page.getByRole('dialog', { name: 'Link' });
  await expect(linkMenu).toBeVisible();
  await linkMenu.getByRole('button', { name: 'Copy link' }).click();
  await expect(linkMenu).toBeHidden();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    'https://example.com/docs',
  );
  await expect(root.locator('sup')).toContainText('1');
  await expect(root).toContainText('Footnote text.');
  await expect(root.locator('img[alt="Preview image"]')).toBeVisible();
  await expect(root).toContainText('::field{required}');
  await expect(root).toContainText('malformed **emphasis stays literal');

  const quote = root.locator('blockquote').filter({ hasText: 'Quoted paragraph' }).first();
  await quote.getByRole('button', { name: 'Copy quote' }).click();
  await expect(quote.getByRole('button', { name: 'Copied' })).toBeVisible();
  const quoteCopied = await page.evaluate(() => navigator.clipboard.readText());
  expect(quoteCopied).toContain('Quoted paragraph with const x = 1;');
  expect(quoteCopied).toContain('const inQuote = true;');
  expect(quoteCopied).not.toContain('> ');

  const codeBlock = quote;
  await codeBlock.getByRole('button', { name: 'Copy code' }).click();
  await expect(quote.getByRole('button', { name: 'Copied' })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('const inQuote = true;');

  await selectAnswerContents(page);
  await page.keyboard.press('Control+C');
  const selectionText = await page.evaluate(() => navigator.clipboard.readText());
  expect(selectionText).toContain('Rendering check');
  expect(selectionText).toContain('Use bold text and inline code with a link.');
  expect(selectionText).not.toContain('Use **');
  expect(selectionText).not.toContain('**bold text**');
  expect(selectionText).not.toContain('`inline code`');
  expect(selectionText).not.toContain('`const x = 1;`');
  expect(selectionText).not.toContain('- First step');
  expect(selectionText).toContain('First step\nNested bullet\nSecond step');
  expect(selectionText).toContain('Concept\tMastery');
  expect(selectionText).toContain('Retrieval\tStrong');
  const richHtml = await page.evaluate(async () => {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      if (!item.types.includes('text/html')) continue;
      return await (await item.getType('text/html')).text();
    }
    return '';
  });
  expect(richHtml).toContain('href="https://example.com/docs"');
  expect(richHtml).toContain('href="https://example.com/auto"');
  expect(richHtml).not.toContain('docs/guide.md"');
  expect(richHtml).toContain('guide.md');
});

test('renders highlighted code, KaTeX math and Mermaid with code fallback', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 1280, height: 1000 });
  await openStory(page, CODE_MATH_STORY, undefined);
  const root = answer(page);

  await expect(root.locator('[data-ophinion-markdown-tag="code"]').first()).toContainText(
    'const answer',
  );
  await expect(root).toContainText('plain source stays readable');

  await expect(root.locator('[data-math-source="$x^2$"]')).toBeVisible();
  await expect(root.locator('[data-math-source="$x^2$"] .katex')).toBeVisible();
  const displayMath = root.locator('[role="math"][data-display="block"]');
  await expect(displayMath).toBeVisible();
  await expect(displayMath.locator('.katex')).toBeVisible();
  await expect(root).toContainText('$PATH');
  await expect(root).toContainText('$9.99');

  await expect(root.locator('iframe').first()).toBeAttached({ timeout: 20_000 });
  await expect(root).not.toContainText('graph TD');
  await expect(root).toContainText('not a valid diagram :::');

  const copyButtons = root.getByRole('button', { name: 'Copy code' });
  await expect(copyButtons).toHaveCount(3);

  await page.evaluate(() => {
    const math = document.querySelector('[role="math"][data-display="block"]');
    if (!math) throw new Error('Missing display math');
    const range = document.createRange();
    range.selectNodeContents(math);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  });
  await page.keyboard.press('Control+C');
  const mathCopy = await page.evaluate(() => navigator.clipboard.readText());
  expect(mathCopy.match(/\\sum_i x_i/g)).toHaveLength(1);
  expect(mathCopy).not.toContain('katex-mathml');
});

test('restricts untrusted destinations, sanitizes raw HTML and keeps alt text', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openStory(page, RESTRICTED_STORY, undefined);
  const root = answer(page);

  await expect(root).toContainText('unsafe');
  await expect(root).toContainText('file');
  await expect(root.locator('a[href^="javascript:"]')).toHaveCount(0);
  await expect(root.locator('a[href^="file:"]')).toHaveCount(0);
  await expect(root.locator('a[href$="docs/guide.md"]')).toHaveCount(0);
  await expect(root).toContainText('Restricted image');
  await expect(root).toContainText('Broken image');
  await expect(root.locator('script')).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as { __markdownExecuted?: boolean }).__markdownExecuted),
  ).toBeUndefined();
});

test('scrolls a wide table inside its own box without page overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await openStory(page, WIDE_TABLE_STORY, undefined);
  const overflow = await page.evaluate(() => ({
    document: document.documentElement.scrollWidth - window.innerWidth,
    body: document.body.scrollWidth - window.innerWidth,
  }));
  expect(overflow.document).toBeLessThanOrEqual(1);
  expect(overflow.body).toBeLessThanOrEqual(1);
  const wrapper = answer(page).locator('table').locator('..');
  const metrics = await wrapper.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      overflowX: style.overflowX,
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    };
  });
  expect(metrics.overflowX).toBe('auto');
  expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth);
});

test('renders no content or error for whitespace-only input', async ({ page }) => {
  await openStory(page, EMPTY_STORY, undefined);
  await expect(answer(page)).toHaveText('');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('updates Markdown colors in place when appearance changes', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openStory(page, LIVE_APPEARANCE_STORY, 'Appearance check');
  const root = page.getByTestId('message-answer-live-appearance');
  const heading = root.getByRole('heading', { name: 'Appearance check', level: 1 });
  const beforeHeading = await heading.evaluate((element) => getComputedStyle(element).color);
  await expect(root).toContainText('const themed = true;');
  const beforeToken = await root
    .locator('[data-ophinion-markdown-tag="code"] span')
    .first()
    .evaluate((element) => getComputedStyle(element).color);

  await page.getByRole('button', { name: 'Switch appearance', exact: true }).click();

  await expect
    .poll(async () => heading.evaluate((element) => getComputedStyle(element).color))
    .not.toBe(beforeHeading);
  await expect
    .poll(async () =>
      root
        .locator('[data-ophinion-markdown-tag="code"] span')
        .first()
        .evaluate((element) => getComputedStyle(element).color),
    )
    .not.toBe(beforeToken);
  await expect(root).toContainText('const themed = true;');
  await expect(root.locator('strong')).toHaveText('emphasis');
});

test('compact touch layout gives Markdown copy controls touch targets', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await openStory(page, COMPACT_STORY, 'Rendering check');
  const copy = answer(page).getByRole('button', { name: 'Copy code' }).first();
  const box = await copy.boundingBox();
  expect(box).not.toBeNull();
  expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
});
