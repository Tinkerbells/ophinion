import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  configureHttpProvider,
  daemonSettingsRequest,
  expect,
  expectNoLeaks,
  expectNoLeaksInDaemonLog,
  FAKE_PROVIDER_RAW_BODY,
  FAKE_PROVIDER_SECRET,
  FakeProviderServer,
  grantLocalChat,
  holdFirstProviderSync,
  openDaemonSettingsClient,
  test,
} from './llm-fixtures';
import {
  chooseModel,
  newChatSession,
  openDestination,
  openSidebar,
  reconnectChat,
  sendMessage,
  sessionRow,
  transcriptMessage,
  waitForSessionRoute,
} from './llm-helpers';
import { observeNetwork } from './practice-fixtures';

test('Models connection states, provider CRUD, secret presence, test/refresh and default routing', async ({
  page,
  daemon,
  provider,
}) => {
  provider.requiredAuthorization = `Bearer ${FAKE_PROVIDER_SECRET}`;
  const observation = observeNetwork(page);
  const wrongToken = 'wrong-token-value-999';
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  const baseOrigin = new URL('http://localhost:4189').origin;
  const providerRoute = await holdFirstProviderSync(page);

  await page.goto('/settings/models');
  await expect(page.getByRole('heading', { name: 'Model configuration' })).toBeVisible();
  await expect(page.getByTestId('connection-status')).toHaveText('Disconnected');
  await expect(page.getByRole('textbox', { name: 'Daemon endpoint' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Daemon endpoint' })).toHaveValue('');
  await expect(page.getByText('No model providers are connected yet.')).toBeVisible();

  // Bad credentials fail safely and leave the form editable with the token cleared.
  await page.getByRole('textbox', { name: 'Daemon endpoint' }).fill(daemon.endpoint);
  await page.getByLabel('Access token', { exact: true }).fill(wrongToken);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const failed = page.getByRole('alert').filter({ hasText: 'Connection failed' });
  await expect(failed).toContainText('Authentication failed');
  await expect(page.getByLabel('Access token', { exact: true })).toHaveValue('');
  await expect(page.getByTestId('connection-status')).not.toHaveText('Connected');
  await observation.expectNoCredentialLeak(wrongToken);

  // Valid connection shows the loading state while provider sync is held, then the empty state.
  await page.getByRole('textbox', { name: 'Daemon endpoint' }).fill(daemon.endpoint);
  await page.getByLabel('Access token', { exact: true }).fill(daemon.token);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await providerRoute.waitForHold();
  await expect(page.getByRole('progressbar', { name: 'Loading providers' })).toBeVisible();
  await expect(page.getByLabel('Access token', { exact: true })).toHaveCount(0);
  providerRoute.release();
  await expect(page.getByTestId('connection-status')).toHaveText('Connected');
  await expect(page.getByText('No providers configured', { exact: true })).toBeVisible();
  await expect(page.getByText('Add a provider to make models available in chat.')).toBeVisible();
  await observation.expectNoCredentialLeak(daemon.token);

  // Add an OpenAI-compatible provider with a write-only secret through the metadata-driven form.
  await page.getByRole('button', { name: 'Add provider', exact: true }).click();
  const createDialog = page.getByRole('dialog', { name: 'Add provider' });
  await expect(createDialog).toBeVisible();
  await createDialog.getByRole('button', { name: /^Provider type:/ }).click();
  await page
    .getByRole('listbox', { name: 'Provider type' })
    .getByRole('option', { name: 'OpenAI-compatible API', exact: true })
    .click();
  await createDialog.getByRole('textbox', { name: 'Configuration id' }).fill('http-main');
  await createDialog.getByRole('textbox', { name: 'Provider name' }).fill('Fake Main');
  await createDialog.getByRole('textbox', { name: 'Base URL' }).fill(provider.baseUrl);
  await createDialog.getByRole('textbox', { name: 'Default model' }).fill('alpha');
  await createDialog.getByRole('textbox', { name: 'Request timeout (ms)' }).fill('5000');
  await createDialog.getByLabel('API key', { exact: true }).fill(FAKE_PROVIDER_SECRET);
  await expect(page.getByText(FAKE_PROVIDER_SECRET)).toHaveCount(0);
  await createDialog.getByRole('button', { name: 'Create provider', exact: true }).click();
  await expect(createDialog).toHaveCount(0);

  const row = page.getByTestId('provider-row-http-main');
  await expect(row).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Fake Main', exact: true })).toBeVisible();
  await expect
    .poll(() =>
      provider.modelsRequests.some(
        (request) => request.authorization === `Bearer ${FAKE_PROVIDER_SECRET}`,
      ),
    )
    .toBe(true);

  // Refresh discovers the provider catalog through the real adapter.
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByText('Alpha Model', { exact: true })).toBeVisible();
  await expect(page.getByText('Beta Model', { exact: true })).toBeVisible();
  await expect(row).toContainText('OpenAI-compatible API · 2 models');
  await expect(row).toContainText('Ready');
  await expect
    .poll(() => provider.modelsRequests.at(-1)?.authorization === `Bearer ${FAKE_PROVIDER_SECRET}`)
    .toBe(true);

  // Secret values stay write-only: edit shows presence only and never the stored value.
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const editDialog = page.getByRole('dialog', { name: 'Edit provider' });
  await expect(editDialog).toBeVisible();
  await expect(editDialog.getByText('Saved', { exact: true })).toBeVisible();
  const secretField = editDialog.getByLabel('API key', { exact: true });
  await expect(secretField).toHaveValue('');
  await expect(secretField).toHaveAttribute(
    'placeholder',
    'Enter a new value to replace the saved secret',
  );
  await expect(editDialog).not.toContainText(FAKE_PROVIDER_SECRET);
  await editDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(editDialog).toHaveCount(0);

  // Failed test preserves the catalog and reports a safe status/diagnostic.
  provider.modelsMode = 'fail';
  await page.getByRole('button', { name: 'Test', exact: true }).click();
  await expect(row).toContainText('Unreachable');
  await expect(page.getByText('Alpha Model', { exact: true })).toBeVisible();
  await expect(page.getByText('Beta Model', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('alert').filter({ hasText: 'OpenAI-compatible returned HTTP 500' }),
  ).toBeVisible();

  // Explicit refresh recovers the catalog and clears stale state.
  provider.modelsMode = 'ok';
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(row).toContainText('Ready');
  await expect(row).toContainText('2 models');
  await expect(page.getByText('Alpha Model', { exact: true })).toBeVisible();

  // Invalid edit shows a field-specific error and preserves the previous valid configuration.
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const invalidDialog = page.getByRole('dialog', { name: 'Edit provider' });
  const timeoutField = invalidDialog.getByRole('textbox', { name: 'Request timeout (ms)' });
  await timeoutField.fill('10');
  await invalidDialog.getByRole('button', { name: 'Save provider', exact: true }).click();
  await expect(invalidDialog.getByText('Enter a number within the allowed range.')).toBeVisible();
  await expect(invalidDialog.getByText('Provider not saved', { exact: true })).toBeVisible();
  await expect(timeoutField).toBeFocused();
  await invalidDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(
    page
      .getByRole('dialog', { name: 'Edit provider' })
      .getByRole('textbox', { name: 'Request timeout (ms)' }),
  ).toHaveValue('5000');
  await page
    .getByRole('dialog', { name: 'Edit provider' })
    .getByRole('button', { name: 'Cancel', exact: true })
    .click();

  // Daemon-side invalid update is rejected and leaves the stored configuration untouched.
  const invalidServer = await daemonSettingsRequest(daemon, 'setProviderConfig', {
    config: {
      id: 'http-main',
      type: 'openai-compatible',
      label: 'Should Not Save',
      enabled: true,
      settings: { baseUrl: provider.baseUrl, model: 'alpha', timeoutMs: 1 },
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
  const storedProvider = configDocument.providers.find((entry) => entry.id === 'http-main');
  expect(storedProvider).toMatchObject({
    label: 'Fake Main',
    settings: { baseUrl: provider.baseUrl, model: 'alpha', timeoutMs: 5000 },
  });

  // Default route form validates, saves and is used by un-routed daemon tasks.
  await expect(page.getByRole('heading', { name: 'Default route', exact: true })).toBeVisible();
  const providerSelect = page.getByRole('button', { name: /^Default provider:/ });
  const saveRoute = page.getByRole('button', { name: 'Save default route', exact: true });
  await saveRoute.click();
  await expect(page.getByText('Choose an enabled provider.', { exact: true })).toBeVisible();
  await expect(providerSelect).toBeFocused();
  await providerSelect.click();
  await page
    .getByRole('listbox', { name: 'Default provider' })
    .getByRole('option', { name: 'Fake Main', exact: true })
    .click();
  await expect(page.getByRole('button', { name: /^Default model:/ })).toContainText('Alpha Model');
  await saveRoute.click();
  await expect(page.getByText('Current default: Fake Main · alpha')).toBeVisible();

  await grantLocalChat(daemon);
  const client = await openDaemonSettingsClient(daemon);
  try {
    const deadlineAt = new Date(Date.now() + 15_000).toISOString();
    const submitted = await client.request('submitTask', {
      idempotencyKey: 'default-route-acceptance',
      purpose: 'chat',
      messages: [{ role: 'user', content: 'Default route task' }],
      budget: { maxWallMs: 15_000 },
      deadlineAt,
    });
    expect(submitted.error ?? null).toBeNull();
    const submittedResult = submitted.result as { taskId: string };
    await expect
      .poll(
        async () => {
          const queried = await client.request('getTask', { taskId: submittedResult.taskId });
          const result = queried.result as { task: { status: string } };
          return result.task.status;
        },
        { timeout: 20_000 },
      )
      .toBe('succeeded');
    const queried = await client.request('getTask', { taskId: submittedResult.taskId });
    const finalTask = (queried.result as { task: { routeSnapshot: unknown } }).task;
    expect(finalTask.routeSnapshot).toMatchObject({ configId: 'http-main', model: 'alpha' });
  } finally {
    client.close();
  }

  // Chat shows the configured provider catalog to the session workspace.
  await openDestination(page, 'Session workspace');
  await expect(page.getByRole('button', { name: 'Model: Alpha Model', exact: true })).toBeVisible();

  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
  await observation.expectNoCredentialLeak(daemon.token);
  const sensitive = [
    FAKE_PROVIDER_SECRET,
    ...FAKE_PROVIDER_RAW_BODY.split(' ').filter((part) => part.length > 8),
  ];
  await expectNoLeaks(page, observation, sensitive);
  await expectNoLeaksInDaemonLog(daemon.dataDir, [daemon.token, ...sensitive]);
});

test('chat sends multi-turn replies per session with picker states, explicit chat grant and no-provider handling', async ({
  page,
  daemon,
  provider,
}) => {
  provider.requiredAuthorization = `Bearer ${FAKE_PROVIDER_SECRET}`;
  const broken = await new FakeProviderServer({ modelsMode: 'auth' }).start();
  const observation = observeNetwork(page);
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ colorScheme: 'light' });
    const baseOrigin = new URL('http://localhost:4189').origin;

    // Connect with no providers, then confirm chat blocks sending and routes to Models.
    await page.goto('/settings/models');
    await expect(page.getByRole('heading', { name: 'Model configuration' })).toBeVisible();
    await page.getByRole('textbox', { name: 'Daemon endpoint' }).fill(daemon.endpoint);
    await page.getByLabel('Access token', { exact: true }).fill(daemon.token);
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(page.getByTestId('connection-status')).toHaveText('Connected');
    await expect(page.getByText('No providers configured', { exact: true })).toBeVisible();

    await openDestination(page, 'Session workspace');
    await expect(
      page.getByRole('heading', { name: 'Session workspace', exact: true }),
    ).toBeVisible();
    await expect(page.getByText('No models are configured for this session.')).toBeVisible();
    const message = page.getByRole('textbox', { name: 'Message' });
    await message.fill('Should not dispatch without a model');
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'Configure', exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/models$/);

    // Configure a ready provider, an unauthenticated provider and a disabled provider.
    await configureHttpProvider(daemon, {
      id: 'http-main',
      label: 'Fake Main',
      baseUrl: provider.baseUrl,
      model: 'alpha',
      apiKey: FAKE_PROVIDER_SECRET,
      timeoutMs: 5_000,
    });
    await configureHttpProvider(daemon, {
      id: 'broken-api',
      label: 'Broken API',
      baseUrl: broken.baseUrl,
      model: 'gamma',
    });
    await configureHttpProvider(daemon, {
      id: 'off-api',
      label: 'Off API',
      baseUrl: provider.baseUrl,
      model: 'delta',
      enabled: false,
      refresh: false,
    });

    await expect(page.getByTestId('provider-row-http-main')).toContainText('2 models');
    await expect(page.getByTestId('provider-row-broken-api')).toContainText('Not authenticated');
    await expect(page.getByTestId('provider-row-off-api')).toContainText('Disabled');

    // Chat selectors reflect real provider status/catalog states and grouped search.
    await openDestination(page, 'Session workspace');
    await expect(
      page.getByRole('button', { name: 'Model: Alpha Model', exact: true }),
    ).toBeVisible();
    const trigger = page.getByRole('button', { name: 'Model: Alpha Model', exact: true });
    await trigger.click();
    const list = page.getByRole('listbox', { name: 'Model' });
    await expect(list).toBeVisible();
    await expect(list.getByText('Fake Main', { exact: true })).toBeVisible();
    await expect(list.getByText('Broken API', { exact: true })).toBeVisible();
    await expect(list.getByText('Off API', { exact: true })).toBeVisible();
    await expect(list.getByRole('option', { name: /^Alpha Model/ })).toBeEnabled();
    await expect(list.getByRole('option', { name: /^Beta Model/ })).toBeEnabled();
    const unavailable = list.getByRole('option', { name: /gamma/ });
    await expect(unavailable).toHaveAttribute('aria-disabled', 'true');
    await expect(unavailable).toContainText('Unavailable: The provider is not authenticated.');
    await expect(unavailable).toContainText('Stale');
    const disabled = list.getByRole('option', { name: /delta/ });
    await expect(disabled).toHaveAttribute('aria-disabled', 'true');
    await expect(disabled).toContainText('Unavailable: This model is disabled.');

    const search = list.getByRole('textbox', { name: 'Search models' });
    await search.fill('broken');
    await expect(list.getByRole('option', { name: /gamma/ })).toBeVisible();
    await expect(list.getByRole('option', { name: /^Alpha Model/ })).toHaveCount(0);
    await search.fill('fake main');
    await expect(list.getByRole('option', { name: /^Alpha Model/ })).toBeVisible();
    await expect(list.getByRole('option', { name: /^Beta Model/ })).toBeVisible();
    await expect(list.getByRole('option', { name: /gamma/ })).toHaveCount(0);
    await search.fill('beta');
    await expect(list.getByRole('option', { name: /^Beta Model/ })).toBeVisible();
    await expect(list.getByRole('option', { name: /^Alpha Model/ })).toHaveCount(0);
    await search.fill('');
    await page.keyboard.press('Escape');
    await expect(list).toHaveCount(0);
    await expect(trigger).toBeFocused();

    // Missing chat grant fails safely, restores the draft and offers explicit Allow chat in Models.
    await message.fill('First question');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    const firstSessionId = await waitForSessionRoute(page);
    const grantAlert = page.getByRole('alert').filter({ hasText: 'Message not sent' });
    await expect(grantAlert).toContainText(
      'Chat access is not granted yet. Open Models and choose Allow chat, then try again.',
    );
    await expect(message).toHaveValue('First question');
    await expect(transcriptMessage(page, 'You', 'First question')).toHaveCount(0);
    await expect(provider.chatRequests).toHaveLength(0);

    await openDestination(page, 'Models');
    await expect(page.getByText('Chat access needed', { exact: true })).toBeVisible();
    await expect(
      page
        .getByRole('dialog', { name: 'Settings / Models' })
        .getByRole('alert')
        .filter({ hasText: 'Chat access is not granted' }),
    ).toContainText(
      'Chat stays blocked until this local client receives explicit generation access.',
    );
    await page.getByRole('button', { name: 'Allow chat', exact: true }).click();
    await expect(page.getByText('Chat allowed', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Allow chat', exact: true })).toHaveCount(0);

    // Retry the same draft; send/reply and multi-turn context are preserved in order.
    await openDestination(page, 'Session workspace');
    await expect(page.getByRole('heading', { name: 'New session', exact: true })).toBeVisible();
    await expect(message).toHaveValue('First question');
    await page.getByRole('button', { name: 'Send edited draft', exact: true }).click();
    await expect(message).toHaveValue('');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(transcriptMessage(page, 'You', 'First question')).toBeVisible();
    await expect(transcriptMessage(page, 'Assistant', 'Reply to: First question')).toBeVisible();
    await provider.waitForChatRequests(1);
    expect(provider.chatRequests[0]).toMatchObject({
      model: 'alpha',
      authorization: `Bearer ${FAKE_PROVIDER_SECRET}`,
      messages: [{ role: 'user', content: 'First question' }],
    });

    await sendMessage(page, 'Second question');
    await expect(transcriptMessage(page, 'You', 'Second question')).toBeVisible();
    await expect(transcriptMessage(page, 'Assistant', 'Reply to: Second question')).toBeVisible();
    await provider.waitForChatRequests(2);
    expect(provider.chatRequests[1]?.model).toBe('alpha');
    expect(provider.chatRequests[1]?.messages).toEqual([
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'Reply to: First question' },
      { role: 'user', content: 'Second question' },
    ]);

    // Per-session model selection routes to that session's provider/model and keeps transcripts.
    const secondSessionId = await newChatSession(page);
    await expect(page.getByRole('heading', { name: 'New session', exact: true })).toBeVisible();
    await chooseModel(page, 'Beta Model');
    await sendMessage(page, 'Other session question');
    await expect(transcriptMessage(page, 'You', 'Other session question')).toBeVisible();
    await expect(
      transcriptMessage(page, 'Assistant', 'Reply to: Other session question'),
    ).toBeVisible();
    await provider.waitForChatRequests(3);
    expect(provider.chatRequests[2]).toMatchObject({
      model: 'beta',
      messages: [{ role: 'user', content: 'Other session question' }],
    });
    await message.fill('Draft kept in session two');

    await sessionRow(page, firstSessionId).click();
    await expect(page.getByRole('heading', { name: 'First question', exact: true })).toBeVisible();
    await expect(transcriptMessage(page, 'You', 'First question')).toBeVisible();
    await expect(transcriptMessage(page, 'Assistant', 'Reply to: Second question')).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Model: Alpha Model', exact: true }),
    ).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('');

    await sessionRow(page, secondSessionId).click();
    await expect(transcriptMessage(page, 'You', 'Other session question')).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue(
      'Draft kept in session two',
    );
    await expect(
      page.getByRole('button', { name: 'Model: Beta Model', exact: true }),
    ).toBeVisible();

    const emptyId = await newChatSession(page);
    await sessionRow(page, secondSessionId).click();
    await expect(message).toHaveValue('Draft kept in session two');
    await page.reload();
    await expect(page.getByRole('alert').first()).toBeVisible();
    await expect(transcriptMessage(page, 'You', 'Other session question')).toHaveCount(0);
    await openSidebar(page);
    await expect(page.getByText('Session history unavailable', { exact: true })).toBeVisible();
    await expect(page.getByText('No sessions yet', { exact: true })).toHaveCount(0);
    await reconnectChat(page, daemon);
    await expect(transcriptMessage(page, 'You', 'Other session question')).toBeVisible();
    await expect(sessionRow(page, emptyId)).toHaveCount(0);
    await expect(sessionRow(page, firstSessionId)).toContainText('First question');
    await expect(sessionRow(page, secondSessionId)).toContainText('Other session question');
    await sessionRow(page, firstSessionId).click();
    await expect(transcriptMessage(page, 'You', 'First question')).toBeVisible();
    await expect(transcriptMessage(page, 'Assistant', 'Reply to: Second question')).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Model: Alpha Model', exact: true }),
    ).toBeVisible();
    await sessionRow(page, secondSessionId).click();
    await expect(transcriptMessage(page, 'You', 'Other session question')).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('');
    await expect(
      page.getByRole('button', { name: 'Model: Beta Model', exact: true }),
    ).toBeVisible();
    const sensitive = [
      FAKE_PROVIDER_SECRET,
      ...FAKE_PROVIDER_RAW_BODY.split(' ').filter((part) => part.length > 8),
    ];
    observation.expectNoExternal([baseOrigin], daemon.endpoint);
    await observation.expectNoCredentialLeak(daemon.token);
    await expectNoLeaks(page, observation, sensitive);
    await expectNoLeaksInDaemonLog(daemon.dataDir, [daemon.token, ...sensitive]);
  } finally {
    await broken.close();
  }
});

test('chat stops and cancels in-flight work, retries without duplicate messages, and bounds timeout and provider failures', async ({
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
    timeoutMs: 1_000,
  });
  await grantLocalChat(daemon);

  await page.goto('/settings/models');
  await expect(page.getByRole('heading', { name: 'Model configuration' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Daemon endpoint' }).fill(daemon.endpoint);
  await page.getByLabel('Access token', { exact: true }).fill(daemon.token);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.getByTestId('connection-status')).toHaveText('Connected');
  await expect(page.getByTestId('provider-row-http-main')).toContainText('Ready');

  await openDestination(page, 'Session workspace');
  const message = page.getByRole('textbox', { name: 'Message' });
  await openSidebar(page);
  await sendMessage(page, 'Hold: stopped reply');
  const stoppedSessionId = await waitForSessionRoute(page);
  await provider.waitForChatRequests(1);
  const stop = page.getByRole('button', { name: 'Stop', exact: true });
  const send = page.getByRole('button', { name: 'Send', exact: true });
  await expect(stop).toBeVisible();
  await expect(send).toHaveCount(0);
  await expect(sessionRow(page, stoppedSessionId)).toContainText('Busy');

  // Busy sessions accept drafts while Stop replaces Send and no second turn is dispatched.
  await message.fill('Next draft while waiting');
  await expect.poll(() => provider.chatRequests.length).toBe(1);
  await stop.click();
  await expect(stop).toHaveCount(0);
  await expect(send).toBeVisible();
  await expect(message).toHaveValue('Next draft while waiting');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(transcriptMessage(page, 'You', 'Hold: stopped reply')).toHaveCount(0);
  await expect(transcriptMessage(page, 'Assistant', 'Reply to: Hold: stopped reply')).toHaveCount(
    0,
  );
  await provider.waitForAbortedChat(1);

  // Retry a failed turn: one learner message and one reply, never a duplicate learner message.
  await message.fill('FailOnce: retry question');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const failureAlert = page.getByRole('alert').filter({ hasText: 'Message not sent' });
  await expect(failureAlert).toContainText(
    'The provider could not complete the reply. Check it in Models and try again.',
  );
  await expect(message).toHaveValue('FailOnce: retry question');
  await expect(transcriptMessage(page, 'You', 'FailOnce: retry question')).toHaveCount(0);
  await page.getByRole('button', { name: 'Send edited draft', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(transcriptMessage(page, 'You', 'FailOnce: retry question')).toHaveCount(1);
  await expect(
    transcriptMessage(page, 'Assistant', 'Reply to: FailOnce: retry question'),
  ).toHaveCount(1);
  await expect.poll(() => provider.chatRequestsFor('FailOnce: retry question').length).toBe(2);
  const retries = provider.chatRequestsFor('FailOnce: retry question');
  expect(retries[0]?.messages).toEqual([{ role: 'user', content: 'FailOnce: retry question' }]);
  expect(retries[1]?.messages).toEqual([{ role: 'user', content: 'FailOnce: retry question' }]);

  // Provider timeout maps to the bounded timeout reason and does not append a fabricated turn.
  await sendMessage(page, 'Slow: wait');
  const timeoutAlert = page.getByRole('alert').filter({ hasText: 'Message not sent' });
  await expect(timeoutAlert).toContainText('The reply took too long. Try again.', {
    timeout: 20_000,
  });
  await expect(message).toHaveValue('Slow: wait');
  await expect(transcriptMessage(page, 'You', 'Slow: wait')).toHaveCount(0);
  await expect(transcriptMessage(page, 'Assistant', 'Reply to: Slow: wait')).toHaveCount(0);

  // Authentication failures stay bounded and never expose the raw provider body.
  await message.fill('AuthFail: provider failure');
  await page.getByRole('button', { name: 'Send edited draft', exact: true }).click();
  const authAlert = page.getByRole('alert').filter({ hasText: 'Message not sent' });
  await expect(authAlert).toContainText(
    'The provider could not complete the reply. Check it in Models and try again.',
  );
  await expect(message).toHaveValue('AuthFail: provider failure');
  await expect(transcriptMessage(page, 'You', 'AuthFail: provider failure')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('raw-provider-body-marker');
  await expect(page.locator('body')).not.toContainText('/home/voiduser/secret-body-marker');

  // Disabling the provider while a session holds its model makes the route unavailable safely.
  await openDestination(page, 'Models');
  await page.getByTestId('provider-row-http-main').click();
  const enabledSwitch = page.getByRole('switch', { name: 'Enabled', exact: true });
  await expect(enabledSwitch).toHaveAttribute('aria-checked', 'true');
  await enabledSwitch.click();
  await expect(page.getByTestId('provider-row-http-main')).toContainText('Disabled');

  await openDestination(page, 'Session workspace');
  await expect(
    page.getByRole('button', { name: 'Model: Alpha Model, unavailable', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('This model is disabled.', { exact: true }).first()).toBeVisible();
  const requestsBeforeBlocked = provider.chatRequests.length;
  await message.fill('Draft blocked by disabled provider');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  await expect.poll(() => provider.chatRequests.length).toBe(requestsBeforeBlocked);

  // Removing the provider deletes it from the Models list.
  await openDestination(page, 'Models');
  await page.getByTestId('provider-row-http-main').click();
  await page.getByRole('button', { name: 'Remove provider', exact: true }).click();
  const removeDialog = page.getByRole('dialog', { name: 'Remove provider' });
  await expect(removeDialog).toBeVisible();
  await expect(removeDialog).toContainText('Remove Fake Main?');
  await expect(removeDialog).toContainText('Saved chat transcripts remain in history.');
  await removeDialog.getByRole('button', { name: 'Remove provider', exact: true }).click();
  await expect(page.getByTestId('provider-row-http-main')).toHaveCount(0);
  await expect(page.getByText('Add a provider to make models available in chat.')).toBeVisible();

  // The missing selection must survive a cold read, even with no provider left in the catalog.
  await openDestination(page, 'Session workspace');
  await page.reload();
  await reconnectChat(page, daemon);
  await expect(sessionRow(page, stoppedSessionId)).toContainText('FailOnce: retry question');
  await expect(page.getByRole('article')).toHaveCount(2);
  await expect(
    transcriptMessage(page, 'Assistant', 'Reply to: FailOnce: retry question'),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Model: http-main/alpha, unavailable', exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByText('The selected model is no longer configured. Choose another model.', {
        exact: true,
      })
      .first(),
  ).toBeVisible();
  await expect(message).toHaveValue('');
  await message.fill('No dispatch after removal');
  await expect(send).toBeDisabled();
  expect(provider.chatRequests).toHaveLength(requestsBeforeBlocked);

  const sensitive = [
    FAKE_PROVIDER_SECRET,
    ...FAKE_PROVIDER_RAW_BODY.split(' ').filter((part) => part.length > 8),
  ];
  await observation.expectNoExternal([baseOrigin], daemon.endpoint);
  await observation.expectNoCredentialLeak(daemon.token);
  await expectNoLeaks(page, observation, sensitive);
  await expectNoLeaksInDaemonLog(daemon.dataDir, [daemon.token, ...sensitive]);
});
