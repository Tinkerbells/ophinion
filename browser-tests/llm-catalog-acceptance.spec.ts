import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  configureHttpProvider,
  createFakeOmp,
  daemonSettingsRequest,
  expect,
  expectNoLeaks,
  expectNoLeaksInDaemonLog,
  FAKE_PROVIDER_SECRET,
  routeLlmWire,
  startIsolatedDaemon,
  test,
} from './llm-fixtures';
import {
  openDestination,
  chooseModel,
  catalogModelLabel,
  openProviderRow,
  providerModelRowAction,
  selectProviderType,
} from './llm-helpers';
import { observeNetwork } from './practice-fixtures';

test('omp provider form comes from daemon metadata, discovers harness models, validates edits and curates models', async ({
  page,
  daemon,
}) => {
  const fakeOmp = await createFakeOmp();
  const observation = observeNetwork(page);
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ colorScheme: 'light' });
    const baseOrigin = new URL('http://localhost:4189').origin;

    await page.goto('/settings/models');
    await expect(page.getByRole('heading', { name: 'Model configuration' })).toBeVisible();
    await page.getByRole('textbox', { name: 'Daemon endpoint' }).fill(daemon.endpoint);
    await page.getByLabel('Access token', { exact: true }).fill(daemon.token);
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(page.getByTestId('connection-status')).toHaveText('Connected');

    // Add an omp provider using fields generated from the daemon metadata.
    await page.getByRole('button', { name: 'Add provider', exact: true }).click();
    const createDialog = page.getByRole('dialog', { name: 'Add provider' });
    await expect(createDialog).toBeVisible();
    await selectProviderType(createDialog, 'Oh My Pi');
    await expect(createDialog.getByRole('textbox', { name: 'Executable' })).toHaveValue('omp');
    await expect(createDialog.getByRole('textbox', { name: 'Default model' })).toHaveValue('');
    await expect(createDialog.getByRole('textbox', { name: 'Task timeout (ms)' })).toHaveValue(
      '300000',
    );
    const hostConsent = createDialog.getByRole('switch', {
      name: 'Allow host permission tier',
      exact: true,
    });
    await expect(hostConsent).toHaveAttribute('aria-checked', 'false');
    const runMode = createDialog.getByRole('button', { name: /^Run mode:/ });
    await expect(runMode).toContainText('RPC');
    await runMode.click();
    const modeList = page.getByRole('listbox', { name: 'Run mode' });
    await expect(modeList.getByRole('option', { name: 'Headless', exact: true })).toBeVisible();
    await expect(modeList.getByRole('option', { name: 'RPC', exact: true })).toBeVisible();
    await modeList.getByRole('option', { name: 'RPC', exact: true }).click();
    await expect(createDialog.getByRole('textbox', { name: 'Base URL' })).toHaveCount(0);
    await expect(createDialog.getByLabel('API key', { exact: true })).toHaveCount(0);

    await createDialog.getByRole('textbox', { name: 'Configuration id' }).fill('omp-local');
    await createDialog.getByRole('textbox', { name: 'Provider name' }).fill('OMP Local');
    await createDialog.getByRole('textbox', { name: 'Executable' }).fill(fakeOmp.path);
    await createDialog.getByRole('textbox', { name: 'Default model' }).fill('fake/model-one');
    await createDialog.getByRole('button', { name: 'Create provider', exact: true }).click();
    await expect(createDialog).toHaveCount(0);

    const row = page.getByTestId('provider-row-omp-local');
    await expect(row).toContainText('Oh My Pi');
    await expect(row).toContainText('Ready');
    await expect(page.getByRole('heading', { name: 'OMP Local', exact: true })).toBeVisible();
    await expect(catalogModelLabel(page, 'Fake Model One')).toHaveCount(1);
    await expect(catalogModelLabel(page, 'Fake Model Two')).toHaveCount(1);

    // Test and refresh keep the discovered catalog ready.
    await page.getByRole('button', { name: 'Test', exact: true }).click();
    await expect(row).toContainText('Ready');
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(row).toContainText('2 models');
    await expect(catalogModelLabel(page, 'Fake Model Two')).toBeVisible();

    // Invalid edit shows field feedback and keeps the previous valid configuration.
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const editDialog = page.getByRole('dialog', { name: 'Edit provider' });
    await expect(editDialog).toBeVisible();
    await expect(editDialog.getByText(/Type: Oh My Pi/)).toBeVisible();
    await expect(editDialog.getByRole('textbox', { name: 'Executable' })).toHaveValue(fakeOmp.path);
    await editDialog.getByRole('textbox', { name: 'Provider name' }).fill('OMP Renamed');
    const timeoutField = editDialog.getByRole('textbox', { name: 'Task timeout (ms)' });
    await timeoutField.fill('10');
    await editDialog.getByRole('button', { name: 'Save provider', exact: true }).click();
    await expect(editDialog.getByText('Enter a number within the allowed range.')).toBeVisible();
    await expect(editDialog.getByText('Provider not saved', { exact: true })).toBeVisible();
    await expect(timeoutField).toBeFocused();
    await editDialog.getByRole('button', { name: 'Cancel', exact: true }).click();

    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const reopened = page.getByRole('dialog', { name: 'Edit provider' });
    await expect(reopened.getByRole('textbox', { name: 'Provider name' })).toHaveValue('OMP Local');
    await expect(reopened.getByRole('textbox', { name: 'Task timeout (ms)' })).toHaveValue(
      '300000',
    );
    await reopened.getByRole('button', { name: 'Cancel', exact: true }).click();

    // Daemon-side invalid update is rejected without replacing the saved config.
    const invalidServer = await daemonSettingsRequest(daemon, 'setProviderConfig', {
      config: {
        id: 'omp-local',
        type: 'omp',
        label: 'Should Not Save',
        enabled: true,
        settings: { command: fakeOmp.path, model: 'fake/model-one', timeoutMs: 1 },
        tools: { enabled: false, disabledTools: [] },
      },
    });
    expect(invalidServer.error).toMatchObject({
      code: 'provider_config_invalid',
      details: { field: 'settings.timeoutMs' },
    });
    const configDocument = JSON.parse(
      await readFile(join(daemon.dataDir, 'llm', 'config.json'), 'utf8'),
    ) as {
      providers: Array<{ id: string; label: string; settings: Record<string, unknown> }>;
    };
    expect(configDocument.providers.find((entry) => entry.id === 'omp-local')).toMatchObject({
      label: 'OMP Local',
      settings: { command: fakeOmp.path, model: 'fake/model-one', timeoutMs: 300000 },
    });

    // Valid edit persists the changed name and conditional run mode.
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const validDialog = page.getByRole('dialog', { name: 'Edit provider' });
    await validDialog.getByRole('textbox', { name: 'Provider name' }).fill('OMP Local Edited');
    await validDialog.getByRole('button', { name: /^Run mode:/ }).click();
    await page
      .getByRole('listbox', { name: 'Run mode' })
      .getByRole('option', { name: 'Headless', exact: true })
      .click();
    await validDialog.getByRole('button', { name: 'Save provider', exact: true }).click();
    await expect(validDialog).toHaveCount(0);
    await expect(
      page.getByRole('heading', { name: 'OMP Local Edited', exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId('provider-row-omp-local')).toContainText('OMP Local Edited');

    // Missing executable maps to a safe not_installed status, then recovers after edit/refresh.
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const brokenDialog = page.getByRole('dialog', { name: 'Edit provider' });
    await brokenDialog
      .getByRole('textbox', { name: 'Executable' })
      .fill('/nonexistent/ophinion-fake-omp');
    await brokenDialog.getByRole('button', { name: 'Save provider', exact: true }).click();
    await expect(page.getByTestId('provider-row-omp-local')).toContainText('Not installed');
    await expect(
      page.getByRole('alert').filter({ hasText: 'Harness executable not found' }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Test', exact: true }).click();
    await expect(page.getByTestId('provider-row-omp-local')).toContainText('Not installed');

    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const restoreDialog = page.getByRole('dialog', { name: 'Edit provider' });
    await restoreDialog.getByRole('textbox', { name: 'Executable' }).fill(fakeOmp.path);
    await restoreDialog.getByRole('button', { name: 'Save provider', exact: true }).click();
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(page.getByTestId('provider-row-omp-local')).toContainText('Ready');
    await expect(catalogModelLabel(page, 'Fake Model One')).toBeVisible();
    await expect(catalogModelLabel(page, 'Fake Model Two')).toBeVisible();

    // Manual model validation keeps input on failure and adds a valid model.
    await page.getByRole('button', { name: 'Add model', exact: true }).click();
    const addDialog = page.getByRole('dialog', { name: 'Add manual model' });
    await expect(addDialog).toBeVisible();
    await addDialog.getByRole('button', { name: 'Add model', exact: true }).click();
    await expect(addDialog.getByText('Enter a model id.')).toBeVisible();
    const modelIdField = addDialog.getByRole('textbox', { name: 'Model id' });
    await expect(modelIdField).toBeFocused();
    await modelIdField.fill('fake/model-one');
    await addDialog.getByRole('button', { name: 'Add model', exact: true }).click();
    await expect(addDialog.getByText('This model id already exists.')).toBeVisible();
    await modelIdField.fill('manual-one');
    await addDialog.getByRole('textbox', { name: 'Model label (optional)' }).fill('Manual Model');
    await addDialog.getByRole('button', { name: 'Add model', exact: true }).click();
    await expect(addDialog).toHaveCount(0);
    await expect(page.getByText('Manual Model', { exact: true }).first()).toBeVisible();

    // Search provider models.
    const search = page.getByRole('textbox', { name: 'Search provider models' });
    await search.fill('model two');
    await expect(catalogModelLabel(page, 'Fake Model Two')).toBeVisible();
    await expect(catalogModelLabel(page, 'Fake Model One')).toHaveCount(0);
    await search.fill('');
    await expect(catalogModelLabel(page, 'Fake Model One')).toBeVisible();

    // Hiding a model removes it from the effective catalog; hiding the default is rejected.
    await providerModelRowAction(page, 'Fake Model Two', 'Hide').click();
    await expect(catalogModelLabel(page, 'Fake Model Two')).toHaveCount(0);
    await expect(page.getByText('Hidden models', { exact: true })).toBeVisible();
    await providerModelRowAction(page, 'Fake Model One', 'Hide').click();
    await expect(
      page.getByRole('alert').filter({ hasText: 'The default model cannot be hidden.' }),
    ).toBeVisible();
    await expect(catalogModelLabel(page, 'Fake Model One')).toBeVisible();

    // The model picker shows grouped selectable models and excludes hidden ones.
    await openDestination(page, 'Session workspace');
    await expect(
      page.getByRole('button', { name: 'Model: Fake Model One', exact: true }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Model: Fake Model One', exact: true }).click();
    const picker = page.getByRole('listbox', { name: 'Model' });
    await expect(picker).toBeVisible();
    await expect(picker.getByText('OMP Local Edited', { exact: true })).toBeVisible();
    await expect(picker.getByRole('option', { name: /^Fake Model One/ })).toBeEnabled();
    await expect(picker.getByRole('option', { name: /^Manual Model/ })).toBeEnabled();
    await expect(picker.getByRole('option', { name: /^Fake Model Two/ })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // Restoring the model brings it back to the selectable catalog.
    await openDestination(page, 'Models');
    await openProviderRow(page, 'omp-local', 'OMP Local Edited');
    await providerModelRowAction(page, 'fake/model-two', 'Show').click();
    await expect(catalogModelLabel(page, 'Fake Model Two')).toBeVisible();
    await expect(page.getByText('Hidden from model selection', { exact: true })).toHaveCount(0);

    await observation.expectNoExternal([baseOrigin], daemon.endpoint);
    await observation.expectNoCredentialLeak(daemon.token);
    await expectNoLeaks(page, observation, [FAKE_PROVIDER_SECRET]);
    await expectNoLeaksInDaemonLog(daemon.dataDir, [daemon.token, FAKE_PROVIDER_SECRET]);
  } finally {
    await fakeOmp.dispose();
  }
});

test('stale catalog survives daemon restart, failed refresh keeps rows, and explicit refresh recovers', async ({
  page,
  daemon,
  provider,
}) => {
  const observation = observeNetwork(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  const baseOrigin = new URL('http://localhost:4189').origin;

  await configureHttpProvider(daemon, {
    id: 'http-main',
    label: 'Fake Main',
    baseUrl: provider.baseUrl,
    model: 'alpha',
  });
  await page.goto('/settings/models');
  await expect(page.getByRole('heading', { name: 'Model configuration' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Daemon endpoint' }).fill(daemon.endpoint);
  await page.getByLabel('Access token', { exact: true }).fill(daemon.token);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.getByTestId('connection-status')).toHaveText('Connected');
  const row = page.getByTestId('provider-row-http-main');
  await expect(row).toContainText('Ready');
  await expect(row).toContainText('2 models');
  await expect(catalogModelLabel(page, 'Alpha Model')).toBeVisible();

  const requestsBeforeRestart = provider.modelsRequests.length;
  provider.holdModels = true;
  provider.modelsMode = 'fail';
  await daemon.restart();
  await expect(page.getByTestId('connection-status')).toHaveText('Connected', {
    timeout: 20_000,
  });
  await expect
    .poll(() => provider.modelsRequests.length, { timeout: 20_000 })
    .toBeGreaterThan(requestsBeforeRestart);

  // While the automatic stale refresh is held, the restored catalog stays visible (no empty state).
  await expect(row).toContainText('Stale');
  await expect(row).toContainText('2 models');
  await expect(catalogModelLabel(page, 'Alpha Model')).toBeVisible();
  await expect(catalogModelLabel(page, 'Beta Model')).toBeVisible();
  await expect(page.getByRole('progressbar', { name: 'Loading providers' })).toHaveCount(0);
  await expect(page.getByText('No providers configured', { exact: true })).toHaveCount(0);

  // The failed refresh preserves the catalog, marks it stale and shows a safe diagnostic.
  provider.releaseModels();
  await expect(row).toContainText('Unreachable');
  await expect(row).toContainText('Stale');
  await expect(catalogModelLabel(page, 'Alpha Model')).toBeVisible();
  await expect(catalogModelLabel(page, 'Beta Model')).toBeVisible();
  await openProviderRow(page, 'http-main', 'Fake Main');
  await expect(
    page.getByRole('alert').filter({ hasText: 'OpenAI-compatible returned HTTP 500' }),
  ).toBeVisible();
  await expect(catalogModelLabel(page, 'Alpha Model')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('raw-provider-body-marker');

  // The chat picker keeps the stale rows with safe unavailable reasons.
  await openDestination(page, 'Session workspace');
  await page.getByRole('button', { name: /^Model: / }).click();
  const picker = page.getByRole('listbox', { name: 'Model' });
  await expect(picker).toBeVisible();
  const staleOption = picker.getByRole('option', { name: /Alpha Model/ });
  await expect(staleOption).toBeVisible();
  await expect(staleOption).toHaveAttribute('aria-disabled', 'true');
  await expect(staleOption).toContainText('Stale');
  await expect(staleOption).toContainText('Unavailable: Provider is unreachable.');
  await expect(picker.getByRole('option', { name: /Beta Model/ })).toBeVisible();
  await page.keyboard.press('Escape');

  // Explicit refresh recovers the catalog and clears stale/diagnostic state.
  await openDestination(page, 'Models');
  await openProviderRow(page, 'http-main', 'Fake Main');
  provider.modelsMode = 'ok';
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(row).toContainText('Ready');
  await expect(row).not.toContainText('Stale');
  await expect(catalogModelLabel(page, 'Alpha Model')).toBeVisible();

  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
  await observation.expectNoCredentialLeak(daemon.token);
  const sensitive = ['raw-provider-body-marker', '/home/voiduser/secret-body-marker'];
  await expectNoLeaks(page, observation, sensitive);
  await expectNoLeaksInDaemonLog(daemon.dataDir, [daemon.token, ...sensitive]);
});

test('the tutor picker changes the chat model without granting tool access', async ({
  page,
  daemon,
  provider,
}) => {
  await configureHttpProvider(daemon, {
    id: 'http-main',
    label: 'Main',
    baseUrl: provider.baseUrl,
    model: 'alpha',
    toolsEnabled: true,
  });
  await daemonSettingsRequest(daemon, 'setGrant', {
    target: 'caller',
    callerId: 'local',
    grants: ['llm.generate'],
  });
  await page.goto('/settings/models');
  await page.getByRole('textbox', { name: 'Daemon endpoint' }).fill(daemon.endpoint);
  await page.getByLabel('Access token', { exact: true }).fill(daemon.token);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.getByTestId('connection-status')).toHaveText('Connected');
  await chooseModel(page, 'Beta Model');
  await expect(
    page.getByRole('switch', { name: 'Allow tutor tools for Beta Model' }),
  ).toHaveAttribute('aria-checked', 'false');
  await openDestination(page, 'Session workspace');
  const model = page.getByRole('button', { name: 'Model: Beta Model' });
  await expect(model).toBeVisible();
  await model.hover();
  await expect(page.getByRole('tooltip')).toContainText('Choose the model for this session');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tooltip')).toHaveCount(0);
});
test('opening the picker while stale coalesces to one refresh and keeps rows visible', async ({
  page,
  daemon,
  provider,
}) => {
  const observation = observeNetwork(page);
  const wire = await routeLlmWire(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  const baseOrigin = new URL('http://localhost:4189').origin;

  await configureHttpProvider(daemon, {
    id: 'http-main',
    label: 'Fake Main',
    baseUrl: provider.baseUrl,
    model: 'alpha',
  });
  await daemonSettingsRequest(daemon, 'setGrant', {
    target: 'caller',
    callerId: 'local',
    grants: ['llm.generate'],
  });
  await page.goto('/settings/models');
  await expect(page.getByRole('heading', { name: 'Model configuration' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Daemon endpoint' }).fill(daemon.endpoint);
  await page.getByLabel('Access token', { exact: true }).fill(daemon.token);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await wire.waitForWelcome(1);
  await expect(page.getByTestId('connection-status')).toHaveText('Connected');
  await expect(page.getByTestId('provider-row-http-main')).toContainText('Ready');
  await expect(page.getByTestId('provider-row-http-main')).toContainText('2 models');

  await openDestination(page, 'Session workspace');
  const trigger = page.getByRole('button', { name: /^Model: / });
  await trigger.click();
  const list = page.getByRole('listbox', { name: 'Model' });
  await expect(list.getByRole('option', { name: /Alpha Model/ })).toBeEnabled();
  await expect(list.getByRole('option', { name: /Beta Model/ })).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);

  const requestsBeforeRestart = provider.modelsRequests.length;
  provider.holdModels = true;
  await daemon.restart();
  await wire.waitForWelcome(2);
  await wire.waitForClientMessage('llm.providers.sync.request', 2);
  await wire.waitForServerMessage('llm.providers.sync.response', 2);

  await trigger.click();
  await expect
    .poll(() => provider.modelsRequests.length, { timeout: 20_000 })
    .toBe(requestsBeforeRestart + 1);
  await expect(list).toBeVisible();
  const staleAlpha = list.getByRole('option', { name: /Alpha Model/ });
  await expect(staleAlpha).toHaveAttribute('aria-disabled', 'true');
  await expect(staleAlpha).toContainText('Stale');
  await expect(staleAlpha).toContainText(
    'Unavailable: The provider catalog has not been refreshed yet.',
  );
  await expect(list.getByRole('option', { name: /Beta Model/ })).toBeVisible();

  // Closing and reopening the picker while the refresh is in flight sends no duplicate request.
  await trigger.click();
  await expect(list).toHaveCount(0);
  await trigger.click();
  await expect(list).toBeVisible();
  await expect.poll(() => provider.modelsRequests.length).toBe(requestsBeforeRestart + 1);

  provider.releaseModels();
  await expect(list.getByRole('option', { name: /Alpha Model/ })).toBeEnabled({
    timeout: 20_000,
  });
  await expect(list.getByRole('option', { name: /Alpha Model/ })).not.toContainText('Stale');
  await expect(list.getByRole('option', { name: /Beta Model/ })).toBeEnabled();

  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
  await observation.expectNoCredentialLeak(daemon.token);
});

test('cold start with an unreachable daemon shows the persistent cached catalog without requests', async ({
  page,
  daemon,
  provider,
}) => {
  provider.requiredAuthorization = `Bearer ${FAKE_PROVIDER_SECRET}`;
  const fakeOmp = await createFakeOmp();
  try {
    await configureHttpProvider(daemon, {
      id: 'http-main',
      label: 'Fake Main',
      baseUrl: provider.baseUrl,
      model: 'alpha',
      apiKey: FAKE_PROVIDER_SECRET,
    });
    const ompSaved = await daemonSettingsRequest(daemon, 'setProviderConfig', {
      config: {
        id: 'omp-local',
        type: 'omp',
        label: 'OMP Local',
        enabled: true,
        settings: {
          command: fakeOmp.path,
          model: 'fake/model-one',
          mode: 'rpc',
          timeoutMs: 300_000,
          hostConsent: false,
        },
        tools: { enabled: false, disabledTools: [] },
      },
    });
    expect(ompSaved.error ?? null).toBeNull();
    const ompRefreshed = await daemonSettingsRequest(daemon, 'refreshCatalog', {
      configId: 'omp-local',
    });
    expect(ompRefreshed.error ?? null).toBeNull();

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/settings/models');
    await expect(page.getByRole('heading', { name: 'Model configuration' })).toBeVisible();
    await page.getByRole('textbox', { name: 'Daemon endpoint' }).fill(daemon.endpoint);
    await page.getByLabel('Access token', { exact: true }).fill(daemon.token);
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(page.getByTestId('connection-status')).toHaveText('Connected');
    await expect(page.getByTestId('provider-row-http-main')).toContainText('2 models');
    await expect(page.getByTestId('provider-row-omp-local')).toContainText('2 models');

    // Wait for the daemon-scoped provider cache and identity to reach persistent storage.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const values = Object.values(localStorage).join('\n');
          return (
            localStorage.getItem('@ophinion/llm-daemon-identity/v1') !== null &&
            values.includes('http-main') &&
            values.includes('omp-local') &&
            values.includes('Fake Model One')
          );
        }),
      )
      .toBe(true);
    const storedBeforeStop = await page.evaluate(() =>
      Object.entries(localStorage)
        .map(([key, value]) => `${key}\n${value}`)
        .join('\n'),
    );
    expect(storedBeforeStop).not.toContain(daemon.token);
    expect(storedBeforeStop).not.toContain(FAKE_PROVIDER_SECRET);
    expect(storedBeforeStop).not.toContain('raw-provider-body-marker');
    expect(storedBeforeStop).not.toContain('/home/voiduser/secret-body-marker');
    expect(storedBeforeStop).not.toContain(fakeOmp.path);
    expect(storedBeforeStop).toContain('[redacted]');

    const context = page.context();
    await page.close();
    await daemon.stop();
    const coldPage = await context.newPage();
    const coldObservation = observeNetwork(coldPage);
    await coldPage.setViewportSize({ width: 1280, height: 900 });
    await coldPage.emulateMedia({ colorScheme: 'light' });
    await coldPage.goto('/settings/models');
    await expect(coldPage.getByTestId('connection-status')).toHaveText('Disconnected');
    const httpRow = coldPage.getByTestId('provider-row-http-main');
    const ompRow = coldPage.getByTestId('provider-row-omp-local');
    await expect(httpRow).toContainText('Stale');
    await expect(httpRow).toContainText('2 models');
    await expect(httpRow).toContainText('Disconnected');
    await expect(ompRow).toContainText('Stale');
    await expect(ompRow).toContainText('2 models');
    await expect(coldPage.getByText('No providers configured', { exact: true })).toHaveCount(0);
    await expect(
      coldPage.getByRole('button', { name: 'Add provider', exact: true }),
    ).toBeDisabled();

    await httpRow.click();
    await expect(coldPage.getByRole('heading', { name: 'Fake Main', exact: true })).toBeVisible();
    await expect(catalogModelLabel(coldPage, 'Alpha Model')).toBeVisible();
    await expect(catalogModelLabel(coldPage, 'Beta Model')).toBeVisible();
    for (const name of ['Test', 'Edit', 'Refresh', 'Remove provider']) {
      await expect(coldPage.getByRole('button', { name, exact: true })).toBeDisabled();
    }
    await expect(coldPage.getByRole('switch', { name: 'Enabled', exact: true })).toBeDisabled();
    await expect(coldPage.getByRole('button', { name: 'Add model', exact: true })).toBeDisabled();

    // Cached models stay grouped/searchable and unavailable in the chat picker; sending is blocked.
    await openDestination(coldPage, 'Session workspace');
    await expect(coldPage.getByText('Choose a model for this session.')).toBeVisible();
    await coldPage.getByRole('button', { name: /^Model: / }).click();
    const picker = coldPage.getByRole('listbox', { name: 'Model' });
    await expect(picker).toBeVisible();
    await expect(picker.getByText('Fake Main', { exact: true })).toBeVisible();
    await expect(picker.getByText('OMP Local', { exact: true })).toBeVisible();
    const alpha = picker.getByRole('option', { name: /Alpha Model/ });
    await expect(alpha).toHaveAttribute('aria-disabled', 'true');
    await expect(alpha).toContainText('Stale');
    await expect(alpha).toContainText('Unavailable: Connect to the daemon to use this model.');
    await expect(picker.getByRole('option', { name: /Fake Model One/ })).toBeVisible();
    const search = picker.getByRole('textbox', { name: 'Search models' });
    await search.fill('omp local');
    await expect(picker.getByRole('option', { name: /Fake Model One/ })).toBeVisible();
    await expect(picker.getByRole('option', { name: /Fake Model Two/ })).toBeVisible();
    await expect(picker.getByRole('option', { name: /Alpha Model/ })).toHaveCount(0);
    await search.fill('fake model two');
    await expect(picker.getByRole('option', { name: /Fake Model Two/ })).toBeVisible();
    await expect(picker.getByRole('option', { name: /Fake Model One/ })).toHaveCount(0);
    await search.fill('');
    await coldPage.keyboard.press('Escape');
    await expect(picker).toHaveCount(0);
    const message = coldPage.getByRole('textbox', { name: 'Message' });
    await message.fill('Offline draft');
    await expect(coldPage.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();

    // Cold start with an unreachable daemon performs no automatic refresh or socket connection.
    coldObservation.expectSilent();
    const leaks = [
      daemon.token,
      FAKE_PROVIDER_SECRET,
      fakeOmp.path,
      'raw-provider-body-marker',
      '/home/voiduser/secret-body-marker',
    ];
    await expectNoLeaks(coldPage, coldObservation, leaks);
    await expectNoLeaksInDaemonLog(daemon.dataDir, [
      daemon.token,
      FAKE_PROVIDER_SECRET,
      'raw-provider-body-marker',
      '/home/voiduser/secret-body-marker',
    ]);
  } finally {
    await fakeOmp.dispose();
  }
});

test('switching daemon connections clears the previous catalog view and scopes caches by identity', async ({
  page,
  daemon,
  provider,
}) => {
  const second = await startIsolatedDaemon();
  const observation = observeNetwork(page);
  try {
    await configureHttpProvider(daemon, {
      id: 'provider-a',
      label: 'Daemon A Provider',
      baseUrl: provider.baseUrl,
      model: 'alpha',
    });
    await configureHttpProvider(second, {
      id: 'provider-b',
      label: 'Daemon B Provider',
      baseUrl: provider.baseUrl,
      model: 'beta',
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/settings/models');
    await expect(page.getByRole('heading', { name: 'Model configuration' })).toBeVisible();
    await page.getByRole('textbox', { name: 'Daemon endpoint' }).fill(daemon.endpoint);
    await page.getByLabel('Access token', { exact: true }).fill(daemon.token);
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(page.getByTestId('provider-row-provider-a')).toBeVisible();
    await expect(page.getByTestId('provider-row-provider-b')).toHaveCount(0);
    const identityA = await page.evaluate(() =>
      localStorage.getItem('@ophinion/llm-daemon-identity/v1'),
    );
    expect(identityA).not.toBeNull();

    await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(page.getByTestId('connection-status')).toHaveText('Disconnected');
    await expect(page.getByTestId('provider-row-provider-a')).toHaveCount(0);
    await expect(page.getByText('No model providers are connected yet.')).toBeVisible();

    await page.getByRole('textbox', { name: 'Daemon endpoint' }).fill(second.endpoint);
    await page.getByLabel('Access token', { exact: true }).fill(second.token);
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(page.getByTestId('provider-row-provider-b')).toBeVisible();
    await expect(page.getByTestId('provider-row-provider-a')).toHaveCount(0);
    await expect(page.getByText('Daemon A Provider', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Daemon B Provider', { exact: true }).first()).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('@ophinion/llm-daemon-identity/v1')))
      .not.toBe(identityA);

    await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await page.getByRole('textbox', { name: 'Daemon endpoint' }).fill(daemon.endpoint);
    await page.getByLabel('Access token', { exact: true }).fill(daemon.token);
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(page.getByTestId('provider-row-provider-a')).toBeVisible();
    await expect(page.getByTestId('provider-row-provider-b')).toHaveCount(0);
    await expect(page.getByText('Daemon B Provider', { exact: true })).toHaveCount(0);

    const baseOrigin = new URL('http://localhost:4189').origin;
    const allowedOrigins = new Set([
      baseOrigin,
      new URL(daemon.endpoint.replace(/^ws/, 'http')).origin,
      new URL(second.endpoint.replace(/^ws/, 'http')).origin,
    ]);
    for (const url of observation.serviceRequests) {
      expect(allowedOrigins).toContain(new URL(url).origin);
    }
    for (const url of observation.sockets) {
      expect([daemon.endpoint, second.endpoint]).toContain(url.replace(/\/$/, ''));
    }
    expect(observation.pageErrors).toEqual([]);
    await observation.expectNoCredentialLeak(daemon.token);
    await observation.expectNoCredentialLeak(second.token);
  } finally {
    await second.dispose();
  }
});
