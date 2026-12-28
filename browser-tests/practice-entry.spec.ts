import { expect, readAttempts, test } from './practice-fixtures';
import {
  answerField,
  beginStep,
  connectSettingsDaemon,
  createFirstConcept,
  latestStudyCard,
  openHome,
  placementRow,
  studyActionButton,
} from './practice-helpers';
import { sendMessage } from './llm-helpers';

const concept = 'Coordinate axes';

test('legacy links wait for explicit connection and enter the requested activity once', async ({
  page,
  daemon,
}) => {
  await openHome(page);
  await connectSettingsDaemon(page, daemon.endpoint, daemon.token);
  await createFirstConcept(page, concept);
  await expect(studyActionButton(page, 'Start')).toBeVisible();
  for (const route of ['/placement', '/practice']) {
    await page.goto(route);
    await expect(page.getByRole('button', { name: 'Connect to daemon' })).toBeVisible();
    const draft = page.getByRole('textbox', { name: 'Message' });
    await draft.fill('An unsent question');
    await connectSettingsDaemon(page, daemon.endpoint, daemon.token);
    if (route === '/placement') {
      await expect(placementRow(page, concept)).toBeVisible();
      await expect(draft).toHaveValue('An unsent question');
      await expect(page.getByRole('article')).toHaveCount(0);
    } else {
      await expect(latestStudyCard(page).getByRole('heading', { name: concept })).toBeVisible();
      await expect(page.getByRole('article')).toHaveCount(1);
      await expect(draft).toHaveValue('An unsent question');
    }
  }
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
});

test('forking an unanswered study card freezes the question without sharing controls or drafts', async ({
  page,
  daemon,
}) => {
  await openHome(page);
  await connectSettingsDaemon(page, daemon.endpoint, daemon.token);
  await createFirstConcept(page, concept);
  await studyActionButton(page, 'Start').click();
  await latestStudyCard(page).getByRole('button', { name: 'Begin' }).click();
  await answerField(page).fill('My private answer');
  await page.getByRole('button', { name: 'Fork chat from here' }).click();
  const card = latestStudyCard(page);
  await expect(card.getByText('Read-only snapshot')).toBeVisible();
  await expect(card.getByText(`Explain ${concept} from memory.`)).toBeVisible();
  await expect(card.getByRole('button')).toHaveCount(0);
  await expect(answerField(page)).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('');
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
});

test('no-model slash commands select the right queue and never send a draft as evidence', async ({
  page,
  daemon,
}) => {
  await openHome(page);
  await connectSettingsDaemon(page, daemon.endpoint, daemon.token);
  await createFirstConcept(page, concept);
  await expect(studyActionButton(page, 'Start')).toBeVisible();
  const message = page.getByRole('textbox', { name: 'Message' });
  await message.fill('/unknown');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  await sendMessage(page, '/review ');
  await expect(page.getByRole('heading', { name: 'No reviews due' })).toBeVisible();
  await sendMessage(page, '/placement ');
  await expect(placementRow(page, concept)).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Hide sidebar' }).click();
  await sendMessage(page, '/learn ');
  const card = latestStudyCard(page);
  await expect(card.getByRole('button', { name: 'Begin' })).toBeVisible();
  await sendMessage(page, '/next ');
  await expect(message).toHaveValue('');
  await expect(page.getByRole('article')).toHaveCount(1);
  await beginStep(page);
  const answer = answerField(page);
  await answer.fill('Horizontal and vertical');
  await answer.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true });
  await page.setViewportSize({ width: 390, height: 700 });
  await expect(page.getByRole('button', { name: 'Show sidebar' })).toBeVisible();
  await expect(answer).toHaveValue('Horizontal and vertical');
  await expect(answer).toBeFocused();
  await expect(card.getByRole('button', { name: 'Confirm outcome' })).toHaveCount(0);
  expect(await readAttempts(daemon.dataDir)).toEqual([]);
});
