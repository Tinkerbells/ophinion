import { expect, test, type Page } from '@playwright/test';
import { doubleInlineText, expectNoHorizontalScroll } from './support';

async function openStory(page: Page, id: string, heading: string) {
  await page.goto(`/#/canvas/${id}`);
  await expect(page.getByRole('heading', { name: heading }).first()).toBeVisible();
}

test('picker groups models by provider and searches across providers with stale and unavailable markers', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, 'stories-shell--provider-picker', 'Algebra foundations');
  const trigger = page.getByRole('button', { name: 'Model: Model A' });
  await trigger.click();
  const list = page.getByRole('listbox', { name: 'Model' });
  await expect(list).toBeVisible();
  await expect(list.getByText('Local OMP')).toBeVisible();
  await expect(list.getByText('Remote API')).toBeVisible();
  await expect(list.getByRole('option', { name: /Offline model/ })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await expect(list.getByText('Stale')).toBeVisible();

  const search = list.getByRole('textbox', { name: 'Search models' });
  await search.fill('remote');
  await expect(list.getByRole('option', { name: /Remote model/ })).toBeVisible();
  await expect(list.getByRole('option', { name: /Offline model/ })).toBeVisible();
  await expect(list.getByRole('option', { name: /Model A/ })).toHaveCount(0);
  await search.fill('local model-b');
  await expect(list.getByRole('option', { name: 'Model B' })).toBeVisible();
  await expect(list.getByRole('option', { name: /Remote model/ })).toHaveCount(0);
  await search.fill('nothing matches');
  await expect(list.getByText('No matching models')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('picker preserves a selected model that is no longer in the catalog', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, 'stories-shell--unavailable-selection', 'Algebra foundations');
  const trigger = page.getByRole('button', { name: 'Model: missing-model, unavailable' });
  await expect(trigger).toBeVisible();
  await expect(
    page.getByText('The selected model is no longer configured. Choose another model.'),
  ).toBeInViewport();
  await expect(page.getByLabel(/^Assistant: A vertex/)).toBeVisible();
  await page.getByRole('textbox', { name: 'Message' }).fill('Continue this chat');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  await trigger.click();
  const list = page.getByRole('listbox', { name: 'Model' });
  await expect(list.getByRole('option', { name: /missing-model/ })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(list.getByRole('option', { name: /missing-model/ })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
});

test('provider create form renders omp metadata defaults, conditional fields and secret handling', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, 'stories-models--create-provider', 'Provider form preview');
  await page.getByRole('button', { name: 'Add provider' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add provider' });
  await expect(dialog).toBeVisible();
  expect(
    Math.round(
      (await dialog.getByRole('button', { name: 'Create provider' }).boundingBox())?.height ?? 0,
    ),
  ).toBe(32);
  expect(
    Math.round(
      (await dialog.getByRole('textbox', { name: 'Executable' }).locator('..').boundingBox())
        ?.height ?? 0,
    ),
  ).toBe(32);
  const typeField = dialog.getByRole('button', { name: /^Provider type:/ });
  expect(Math.round((await typeField.boundingBox())?.height ?? 0)).toBe(32);
  await expect(typeField).toContainText('Oh My Pi');
  await expect(dialog.getByRole('textbox', { name: 'Executable' })).toHaveValue('omp');
  await expect(dialog.getByRole('textbox', { name: 'Default model' })).toHaveValue('');
  await expect(dialog.getByRole('textbox', { name: 'Timeout' })).toHaveValue('30000');
  await expect(dialog.getByRole('textbox', { name: 'Proxy URL' })).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'API key' })).toHaveValue('');

  await dialog.getByRole('button', { name: /^Run mode:/ }).click();
  const modeList = page.getByRole('listbox', { name: 'Run mode' });
  await modeList.getByRole('option', { name: 'Headless' }).click();
  await expect(dialog.getByRole('textbox', { name: 'Proxy URL' })).toHaveCount(0);

  await dialog.getByRole('textbox', { name: 'Configuration id' }).fill('omp-preview');
  await dialog.getByRole('textbox', { name: 'Provider name' }).fill('OMP preview');
  await dialog.getByRole('textbox', { name: 'Default model' }).fill('model-a');
  await dialog.getByRole('textbox', { name: 'API key' }).fill('write-only-secret');
  await dialog.getByRole('button', { name: 'Create provider' }).click();
  await expect(page.getByRole('dialog', { name: 'Add provider' })).toHaveCount(0);
});

test('provider create form focuses the first invalid field and keeps input', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 820 });
  await openStory(page, 'stories-models--create-provider', 'Provider form preview');
  await page.getByRole('button', { name: 'Add provider' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add provider' });
  const id = dialog.getByRole('textbox', { name: 'Configuration id' });
  const name = dialog.getByRole('textbox', { name: 'Provider name' });
  await id.fill('omp-preview');
  await dialog.getByRole('button', { name: 'Create provider' }).click();
  await expect(dialog.getByText('This field is required.')).toBeVisible();
  await expect(name).toBeFocused();
  await expect(id).toHaveValue('omp-preview');
  const model = dialog.getByRole('textbox', { name: 'Default model' });
  await expect(model).toBeVisible();
});

test('provider detail renders status, diagnostics, model curation and secret presence without disclosure', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, 'stories-models--provider-detail-example', 'OMP local preview');
  await expect(page.getByText('Write-only secret')).toHaveCount(0);
  const search = page.getByRole('textbox', { name: 'Search provider models' });
  await search.fill('model-b');
  await expect(page.getByText('Model B')).toBeVisible();
  await expect(page.getByText('Model A', { exact: true })).toHaveCount(0);
  await search.fill('');

  const hideButtons = page.getByRole('button', { name: 'Hide', exact: true });
  await expect(hideButtons).toHaveCount(3);
  await hideButtons.first().click();
  await expect(page.getByRole('alert')).toContainText('The default model cannot be hidden.');
  await expect(page.getByText('Model A', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Show', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Add model', exact: true }).click();
  const addDialog = page.getByRole('dialog', { name: 'Add manual model' });
  await addDialog.getByRole('button', { name: 'Add model' }).click();
  await expect(addDialog.getByText('Enter a model id.')).toBeVisible();
  await addDialog.getByRole('textbox', { name: 'Model id' }).fill('model-a');
  await addDialog.getByRole('button', { name: 'Add model' }).click();
  await expect(addDialog.getByText('This model id already exists.')).toBeVisible();
  await addDialog.getByRole('textbox', { name: 'Model id' }).fill('manual-2');
  await addDialog.getByRole('button', { name: 'Add model' }).click();
  await expect(page.getByRole('dialog', { name: 'Add manual model' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Remove provider' }).click();
  const removeDialog = page.getByRole('dialog', { name: 'Remove provider' });
  await expect(removeDialog).toBeVisible();
  await expect(removeDialog).toContainText('Remove OMP local preview?');
  await expect(removeDialog).toContainText('Saved chat transcripts remain in history.');
  await removeDialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(removeDialog).toHaveCount(0);
});

test('provider edit form derives fields from metadata, hides conditional fields and focuses invalid input', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await openStory(page, 'stories-models--provider-detail-example', 'OMP local preview');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit provider' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/Type: Oh My Pi/)).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'Executable' })).toHaveValue('omp');
  await expect(dialog.getByRole('textbox', { name: 'Default model' })).toHaveValue('model-a');
  await expect(dialog.getByRole('textbox', { name: 'Proxy URL' })).toBeVisible();
  const secret = dialog.getByRole('textbox', { name: 'API key' });
  await expect(secret).toHaveValue('');
  await expect(dialog.getByText('Saved', { exact: true })).toBeVisible();
  await expect(dialog.getByText('write-only-secret')).toHaveCount(0);

  await dialog.getByRole('button', { name: /^Run mode:/ }).click();
  const modeList = page.getByRole('listbox', { name: 'Run mode' });
  await modeList.getByRole('option', { name: 'Headless' }).click();
  await expect(dialog.getByRole('textbox', { name: 'Proxy URL' })).toHaveCount(0);

  const executable = dialog.getByRole('textbox', { name: 'Executable' });
  await executable.fill('');
  await dialog.getByRole('button', { name: 'Save provider' }).click();
  await expect(dialog.getByText('This field is required.')).toBeVisible();
  await expect(executable).toBeFocused();
  await expect(dialog.getByRole('textbox', { name: 'Provider name' })).toHaveValue(
    'OMP local preview',
  );
});

test('unknown provider type is read-only and cannot be edited through a guessed form', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await openStory(page, 'stories-models--unknown-provider', 'Future provider');
  await expect(page.getByRole('alert')).toContainText('Unknown provider type');
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Remove provider' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Add model', exact: true })).toBeDisabled();
  await expect(page.getByRole('textbox', { name: 'Executable' })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Default model' })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Base URL' })).toHaveCount(0);
  await expect(page.getByText('endpoint: https://example.test')).toBeVisible();
});

test('model browser groups and searches models across providers', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await openStory(page, 'stories-models--model-browser-example', 'Model browser preview');
  await expect(page.getByText('OMP local preview')).toBeVisible();
  await expect(page.getByText('Remote classroom API')).toBeVisible();
  const search = page.getByRole('textbox', { name: 'Search models' });
  await search.fill('remote classroom');
  await expect(page.getByText('Shared remote model')).toBeVisible();
  await expect(page.getByText('Model A', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Stale').first()).toBeVisible();
  await search.fill('nothing');
  await expect(page.getByText('No models match this search.')).toBeVisible();
});

test('default route form validates a missing provider and saves a provider and model choice', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 760 });
  await openStory(page, 'stories-models--default-route', 'Default route preview');
  const providerField = page.getByRole('button', { name: /^Default provider:/ });
  await page.getByRole('button', { name: 'Save default route' }).click();
  await expect(page.getByText('Choose an enabled provider.')).toBeVisible();
  await expect(providerField).toBeFocused();

  await providerField.click();
  const providers = page.getByRole('listbox', { name: 'Default provider' });
  await providers.getByRole('option', { name: 'OMP local preview' }).click();
  await expect(providerField).toContainText('OMP local preview');
  const modelField = page.getByRole('button', { name: /^Default model:/ });
  await expect(modelField).toContainText('Model A');
  await page.getByRole('button', { name: 'Save default route' }).click();
  await expect(page.getByText(/Current default: OMP local preview/)).toBeVisible();
});

test('compact provider create form keeps touch sizing and avoids horizontal scroll', async ({
  page,
}) => {
  await page.setViewportSize({ width: 420, height: 760 });
  await openStory(page, 'stories-models--create-provider', 'Provider form preview');
  const add = page.getByRole('button', { name: 'Add provider' });
  expect(Math.round((await add.boundingBox())?.height ?? 0)).toBe(44);
  await add.click();
  const dialog = page.getByRole('dialog', { name: 'Add provider' });
  const save = dialog.getByRole('button', { name: 'Create provider' });
  expect(Math.round((await save.boundingBox())?.height ?? 0)).toBe(44);
  const typeField = dialog.getByRole('button', { name: /^Provider type:/ });
  expect(Math.round((await typeField.boundingBox())?.height ?? 0)).toBe(44);
  const executable = dialog.getByRole('textbox', { name: 'Executable' });
  expect(Math.round((await executable.locator('..').boundingBox())?.height ?? 0)).toBe(44);
  const overflow = await page.evaluate(() => ({
    document: document.documentElement.scrollWidth - window.innerWidth,
    body: document.body.scrollWidth - window.innerWidth,
  }));
  expect(overflow.document).toBeLessThanOrEqual(1);
  expect(overflow.body).toBeLessThanOrEqual(1);
});

test('provider detail and edit form fit 320 width with doubled text', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await openStory(page, 'stories-models--provider-detail-example', 'OMP local preview');
  await doubleInlineText(page);
  await expectNoHorizontalScroll(page);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit provider' });
  await expect(dialog).toBeVisible();
  await doubleInlineText(page);
  await expectNoHorizontalScroll(page);
  const dialogOverflow = await page
    .locator('dialog[open]')
    .evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(dialogOverflow).toBeLessThanOrEqual(1);
});
