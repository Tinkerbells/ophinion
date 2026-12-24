import { describe, expect, test } from 'vitest';
import {
  PLUGIN_DESCRIPTION_MAX_LENGTH,
  PLUGIN_ERROR_CODES,
  PLUGIN_ERROR_MESSAGE_MAX_LENGTH,
  PLUGIN_ID_MAX_LENGTH,
  PLUGIN_NAME_MAX_LENGTH,
  PLUGIN_VERSION_MAX_LENGTH,
  copyPluginDescriptor,
  copyPluginHostSnapshot,
  type PluginDescriptor,
  type PluginHostSnapshot,
} from './descriptor.js';
import {
  PluginCapabilitySchema,
  PluginDescriptorSchema,
  PluginErrorCodeSchema,
  PluginErrorInfoSchema,
  PluginHostSnapshotSchema,
  PluginIdSchema,
  PluginStatusSchema,
} from './schemas.js';

const descriptor: PluginDescriptor = {
  id: 'notes-plugin',
  name: 'Notes Plugin',
  version: '1.2.3',
  description: 'Adds note-taking support.',
  status: 'ready',
  requestedCapabilities: ['llm.generate'],
  grantedCapabilities: ['llm.generate'],
  error: null,
};

describe('plugin identifiers and catalog', () => {
  test('accepts lowercase hyphenated identifiers up to the bound', () => {
    for (const id of ['a', 'a1', 'plugin-2', 'notes-plugin', 'a'.repeat(PLUGIN_ID_MAX_LENGTH)]) {
      expect(PluginIdSchema.safeParse(id).success, id).toBe(true);
    }
  });

  test('rejects malformed identifiers and overlong values', () => {
    for (const id of [
      '',
      'Upper',
      '1plugin',
      '-plugin',
      'plugin_name',
      'plugin.name',
      'plugin name',
      ' plugin',
      'plugin ',
      'a'.repeat(PLUGIN_ID_MAX_LENGTH + 1),
      42,
      null,
    ]) {
      expect(PluginIdSchema.safeParse(id).success, String(id)).toBe(false);
    }
  });

  test('recognizes core services but not exercise execution or unrestricted network access', () => {
    expect(PluginCapabilitySchema.safeParse('llm.generate').success).toBe(true);
    expect(PluginCapabilitySchema.safeParse('materials.extract').success).toBe(true);
    expect(PluginCapabilitySchema.safeParse('code.execute').success).toBe(false);
    expect(PluginCapabilitySchema.safeParse('network').success).toBe(false);
    expect(PluginStatusSchema.parse('needs_consent')).toBe('needs_consent');
    expect(PluginStatusSchema.safeParse('unknown').success).toBe(false);
  });

  test('validates every published error code and rejects unknown codes', () => {
    for (const code of PLUGIN_ERROR_CODES) {
      expect(PluginErrorCodeSchema.safeParse(code).success, code).toBe(true);
    }
    expect(PluginErrorCodeSchema.safeParse('already_installed').success).toBe(false);
    expect(PluginErrorCodeSchema.safeParse('internal').success).toBe(false);
  });
});

describe('plugin descriptor schema', () => {
  test('round-trips a descriptor and strips unknown keys', () => {
    expect(PluginDescriptorSchema.parse(descriptor)).toEqual(descriptor);
    expect(PluginDescriptorSchema.parse({ ...descriptor, extra: 'ignored' })).toEqual(descriptor);

    const withError = {
      ...descriptor,
      status: 'failed',
      grantedCapabilities: [],
      error: {
        code: 'activation_failed',
        message: 'Activation failed.',
        retryable: false,
        stack: 'not part of the contract',
      },
    };
    expect(PluginDescriptorSchema.parse(withError)).toEqual({
      ...descriptor,
      status: 'failed',
      grantedCapabilities: [],
      error: {
        code: 'activation_failed',
        message: 'Activation failed.',
        retryable: false,
      },
    });
  });

  test('requires unique catalog capabilities and granted subset of requested', () => {
    expect(
      PluginDescriptorSchema.safeParse({
        ...descriptor,
        requestedCapabilities: ['llm.generate', 'llm.generate'],
        grantedCapabilities: ['llm.generate'],
      }).success,
    ).toBe(false);
    expect(
      PluginDescriptorSchema.safeParse({
        ...descriptor,
        requestedCapabilities: ['llm.generate', 'materials.extract'],
        grantedCapabilities: ['materials.extract', 'materials.extract'],
      }).success,
    ).toBe(false);
    expect(
      PluginDescriptorSchema.safeParse({
        ...descriptor,
        requestedCapabilities: ['llm.generate'],
        grantedCapabilities: ['materials.extract'],
      }).success,
    ).toBe(false);
    expect(
      PluginDescriptorSchema.safeParse({
        ...descriptor,
        requestedCapabilities: ['llm.generate'],
        grantedCapabilities: ['unknown.capability'],
      }).success,
    ).toBe(false);
    expect(
      PluginDescriptorSchema.safeParse({
        ...descriptor,
        requestedCapabilities: ['llm.generate', 'materials.extract'],
        grantedCapabilities: ['llm.generate'],
      }).success,
    ).toBe(true);
  });

  test('rejects malformed shapes and unknown variants', () => {
    expect(PluginDescriptorSchema.safeParse({ ...descriptor, error: undefined }).success).toBe(
      false,
    );
    expect(PluginDescriptorSchema.safeParse({ ...descriptor, status: 'active' }).success).toBe(
      false,
    );
    expect(
      PluginDescriptorSchema.safeParse({
        ...descriptor,
        error: { code: 'unknown', message: 'x', retryable: false },
      }).success,
    ).toBe(false);
    expect(
      PluginDescriptorSchema.safeParse({ ...descriptor, error: { code: 'invalid_manifest' } })
        .success,
    ).toBe(false);
    expect(PluginDescriptorSchema.safeParse({ ...descriptor, error: 'plain string' }).success).toBe(
      false,
    );
    expect(
      PluginDescriptorSchema.safeParse({ ...descriptor, requestedCapabilities: 'llm.generate' })
        .success,
    ).toBe(false);
    expect(PluginDescriptorSchema.safeParse({ ...descriptor, id: null }).success).toBe(false);
  });

  test('enforces bounds on names, versions, descriptions and error messages', () => {
    expect(
      PluginDescriptorSchema.safeParse({
        ...descriptor,
        name: 'n'.repeat(PLUGIN_NAME_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      PluginDescriptorSchema.safeParse({
        ...descriptor,
        version: 'v'.repeat(PLUGIN_VERSION_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      PluginDescriptorSchema.safeParse({
        ...descriptor,
        description: 'd'.repeat(PLUGIN_DESCRIPTION_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(PluginDescriptorSchema.safeParse({ ...descriptor, name: '' }).success).toBe(false);
    expect(PluginDescriptorSchema.safeParse({ ...descriptor, version: '' }).success).toBe(false);
    expect(
      PluginErrorInfoSchema.safeParse({ code: 'invalid_entry', message: '', retryable: false })
        .success,
    ).toBe(false);
    expect(
      PluginErrorInfoSchema.safeParse({
        code: 'invalid_entry',
        message: 'm'.repeat(PLUGIN_ERROR_MESSAGE_MAX_LENGTH + 1),
        retryable: false,
      }).success,
    ).toBe(false);
    expect(
      PluginErrorInfoSchema.safeParse({
        code: 'invalid_entry',
        message: 'm'.repeat(PLUGIN_ERROR_MESSAGE_MAX_LENGTH),
        retryable: false,
      }).success,
    ).toBe(true);
  });
});

describe('plugin host snapshot schema and copies', () => {
  test('round-trips snapshots and rejects malformed entries', () => {
    const snapshot: PluginHostSnapshot = { plugins: [descriptor] };
    expect(PluginHostSnapshotSchema.parse(snapshot)).toEqual(snapshot);
    expect(PluginHostSnapshotSchema.parse({ plugins: [] })).toEqual({ plugins: [] });
    expect(PluginHostSnapshotSchema.parse({ ...snapshot, extra: true })).toEqual(snapshot);
    expect(
      PluginHostSnapshotSchema.safeParse({ plugins: [descriptor, { id: 'broken' }] }).success,
    ).toBe(false);
    expect(PluginHostSnapshotSchema.safeParse({ plugins: null }).success).toBe(false);
    expect(PluginHostSnapshotSchema.safeParse({}).success).toBe(false);
  });

  test('copy helpers isolate nested arrays and error objects', () => {
    const original: PluginHostSnapshot = {
      plugins: [
        {
          ...descriptor,
          requestedCapabilities: ['llm.generate', 'materials.extract'],
          grantedCapabilities: ['llm.generate'],
          error: { code: 'activation_failed', message: 'failed', retryable: false },
        },
      ],
    };
    const copied = copyPluginHostSnapshot(original);
    expect(copied).toEqual(original);
    expect(copied).not.toBe(original);
    expect(copied.plugins).not.toBe(original.plugins);
    expect(copied.plugins[0]).not.toBe(original.plugins[0]);

    const copiedDescriptor = copied.plugins[0]!;
    copiedDescriptor.requestedCapabilities.pop();
    copiedDescriptor.grantedCapabilities.push('materials.extract');
    if (copiedDescriptor.error !== null) copiedDescriptor.error.message = 'changed';
    expect(original.plugins[0]?.requestedCapabilities).toEqual([
      'llm.generate',
      'materials.extract',
    ]);
    expect(original.plugins[0]?.grantedCapabilities).toEqual(['llm.generate']);
    expect(original.plugins[0]?.error?.message).toBe('failed');

    const singleCopy = copyPluginDescriptor(original.plugins[0]!);
    expect(singleCopy).toEqual(original.plugins[0]);
    expect(singleCopy).not.toBe(original.plugins[0]);
  });
});
