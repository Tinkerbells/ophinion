// Playwright-only shell model: the production ShellModel with a deterministic fixture source and
// model catalog. Metro aliases context.tsx's './model' import to this file only in the fixture
// bundle; production routes and defaults stay untouched.

import { ShellModel as ProductionShellModel } from '../src/shell/model';
import type { WorkspaceSource } from '../src/shell/workspace-source';
import { FIXTURE_MODELS, FixtureWorkspaceSource } from './workspace-fixture';

export class ShellModel extends ProductionShellModel {
  constructor(source?: WorkspaceSource) {
    super(source ?? new FixtureWorkspaceSource());
    this.updateModelCatalog(FIXTURE_MODELS);
  }
}
