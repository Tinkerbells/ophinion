import { expectTypeOf, test } from 'vitest';
import type { PluginClientContext, PluginClientEntry } from './client.js';
import type { PluginCleanup, PluginServerContext, PluginServerEntry } from './server.js';
import { defineExtensionPoint } from './index.js';

const point = defineExtensionPoint<{ title: string }>('lesson.sections');

test('client contributions need neither a data directory nor daemon service access', () => {
  expectTypeOf<PluginClientContext>().not.toHaveProperty('dataDir');
  expectTypeOf<PluginClientContext>().not.toHaveProperty('requireService');
  expectTypeOf<PluginClientContext>().not.toHaveProperty('signal');
  const client = ((ctx) =>
    ctx.contribute(point, 'summary', { title: 'Review' })) satisfies PluginClientEntry;
  expectTypeOf(client).returns.toEqualTypeOf<PluginCleanup>();
});

test('server entries can return a registration disposer after async setup', () => {
  const server = (async (ctx) => {
    const title = await ctx.requireService<() => Promise<string>>('llm.generate')();
    return ctx.contribute(point, 'summary', { title });
  }) satisfies PluginServerEntry;
  expectTypeOf(server).returns.toEqualTypeOf<Promise<PluginCleanup>>();
});

test('server activations receive an AbortSignal while legacy entries stay valid', () => {
  expectTypeOf<PluginServerContext['signal']>().toEqualTypeOf<AbortSignal>();
  const cooperative = ((ctx) => {
    ctx.signal.addEventListener('abort', () => undefined, { once: true });
    return ctx.contribute(point, 'summary', { title: 'Review' });
  }) satisfies PluginServerEntry;
  const legacy = (() => undefined) satisfies PluginServerEntry;
  expectTypeOf(cooperative).returns.toEqualTypeOf<PluginCleanup>();
  expectTypeOf(legacy).returns.toEqualTypeOf<undefined>();
});
