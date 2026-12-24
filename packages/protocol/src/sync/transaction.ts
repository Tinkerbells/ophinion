export type {
  SyncTransactionRequest,
  SyncTransactionResponse,
  SyncTransactionStatus,
} from './descriptor.js';

/** Type-only record of what a transaction carries on the wire. Never present at runtime. */
export interface SyncTransactionWireTypes<TArgs, TIntent> {
  args: TArgs;
  intent: TIntent;
}

/** A keyed transaction target: its message names, partition key and type-only wire payload. */
export interface SyncTransactionDescriptor<
  TPrefix extends string = string,
  TArgs = unknown,
  TIntent = unknown,
> {
  readonly prefix: TPrefix;
  readonly requestType: `${TPrefix}.transaction.request`;
  readonly responseType: `${TPrefix}.transaction.response`;
  /** Identifies the target partition for `args`. */
  key(args: TArgs): string;
  __wire?(wire: SyncTransactionWireTypes<TArgs, TIntent>): void;
}

type TransactionWireOf<TDescriptor> = TDescriptor extends { __wire?(wire: infer TWire): void }
  ? TWire
  : never;
export type SyncTransactionArgsOf<TDescriptor> =
  TransactionWireOf<TDescriptor> extends { args: infer T } ? T : never;
export type SyncTransactionIntentOf<TDescriptor> =
  TransactionWireOf<TDescriptor> extends { intent: infer T } ? T : never;

export function defineSyncTransaction<const TPrefix extends string, TArgs, TIntent>(options: {
  prefix: TPrefix;
  key: (args: TArgs) => string;
}): SyncTransactionDescriptor<TPrefix, TArgs, TIntent> {
  return {
    prefix: options.prefix,
    requestType: `${options.prefix}.transaction.request` as const,
    responseType: `${options.prefix}.transaction.response` as const,
    key: options.key,
  };
}
