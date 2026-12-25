// Playwright-only shell model: the production ShellModel with a deterministic fixture source and
// model catalog. Metro aliases context.tsx's './model' import to this file only in the fixture
// bundle; production routes and defaults stay untouched.

import { DaemonChatWorkspaceSource } from '../src/llm/chat-source';
import { ShellModel as ProductionShellModel } from '../src/shell/model';
import type { WorkspaceSource } from '../src/shell/workspace-source';
import { FIXTURE_MODELS, FixtureWorkspaceSource } from './workspace-fixture';

export class ShellModel extends ProductionShellModel {
  constructor(source?: WorkspaceSource) {
    // The production ShellProvider injects the daemon chat source; this fixture bundle keeps
    // deterministic fixture behavior and owns its own model catalog.
    const workspaceSource =
      source === undefined || source instanceof DaemonChatWorkspaceSource
        ? new FixtureWorkspaceSource()
        : source;
    super(workspaceSource);
    this.useExternalModelCatalog(FIXTURE_MODELS);
  }
}
