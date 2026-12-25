/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/hooks/use-file-picker.ts, packages/app/src/hooks/image-attachment-picker.ts,
 * packages/app/src/attachments/file-types.ts, packages/app/src/attachments/selected-file.ts,
 * packages/app/src/attachments/upload-limit.ts and packages/app/src/composer/index.tsx.
 * Modifications: local-only picker using expo-document-picker for both image/* and arbitrary
 * files, with base64 disabled and object URLs kept local; Ophinion attachment metadata and
 * error helpers. No upload or daemon request happens here.
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import * as DocumentPicker from 'expo-document-picker';

/** A file or image chosen locally for a draft. `uri` never leaves the client. */
export interface ComposerAttachment {
  readonly id: string;
  readonly name: string;
  readonly uri: string;
  readonly mimeType?: string;
  readonly size?: number;
}

export type AttachmentPickerKind = 'image' | 'file';

export const ATTACHMENT_PICK_ERROR = 'Could not add attachments. Try again.';

const GENERIC_MIME_TYPE = 'application/octet-stream';

const IMAGE_MIME_TYPE_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.avif': 'image/avif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};

let attachmentSequence = 0;

function nextAttachmentId(): string {
  attachmentSequence += 1;
  return `attachment-${Date.now().toString(36)}-${attachmentSequence.toString(36)}`;
}

function getFileExtension(path: string): string {
  const normalized = path.split('#', 1)[0]?.split('?', 1)[0] ?? path;
  const extensionIndex = normalized.lastIndexOf('.');
  if (extensionIndex < 0) return '';
  return normalized.slice(extensionIndex).toLowerCase();
}

/** Resolves a useful MIME type from the picker value first, then the file extension. */
export function resolveAttachmentMimeType(
  name: string,
  supplied: string | null | undefined,
): string {
  const trimmed = supplied?.split(';', 1)[0]?.trim().toLowerCase();
  const normalized = trimmed === 'image/jpg' ? 'image/jpeg' : trimmed;
  if (normalized && normalized !== GENERIC_MIME_TYPE && !normalized.endsWith('/*')) {
    return normalized;
  }
  return IMAGE_MIME_TYPE_BY_EXTENSION[getFileExtension(name)] ?? normalized ?? GENERIC_MIME_TYPE;
}

/** True for a previewable image attachment. */
export function isImageAttachment(
  attachment: Pick<ComposerAttachment, 'name' | 'mimeType'>,
): boolean {
  return resolveAttachmentMimeType(attachment.name, attachment.mimeType).startsWith('image/');
}

/** Display name for picker results, falling back only for an empty filename. */
export function attachmentDisplayName(attachment: Pick<ComposerAttachment, 'name'>): string {
  const name = attachment.name.trim();
  return name.length > 0 ? name : 'Attachment';
}

/** File type label, matching Paseo's compact file chips. */
export function attachmentTypeLabel(name: string): string {
  return getFileExtension(name).slice(1).toUpperCase();
}

/** Human-readable byte size, or null when the picker did not report one. */
export function formatAttachmentSize(size: number | undefined): string | null {
  if (size === undefined || !Number.isFinite(size) || size < 0) return null;
  if (size < 1024) return `${Math.round(size)} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = size / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value >= 10 ? Math.round(value).toString() : value.toFixed(1)} ${units[unitIndex]}`;
}

export { releaseAttachmentUri } from './composer-attachment-uri';

function attachmentFromAsset(
  asset: DocumentPicker.DocumentPickerAsset,
  index: number,
  kind: AttachmentPickerKind,
): ComposerAttachment | null {
  const uri = typeof asset.uri === 'string' ? asset.uri.trim() : '';
  if (!uri) return null;
  const suppliedName = typeof asset.name === 'string' ? asset.name.trim() : '';
  const name = suppliedName || (kind === 'image' ? `Image ${index + 1}` : `File ${index + 1}`);
  const mimeType = resolveAttachmentMimeType(name, asset.mimeType);
  const size =
    typeof asset.size === 'number' && Number.isFinite(asset.size) ? asset.size : undefined;
  return {
    id: nextAttachmentId(),
    name,
    uri,
    mimeType,
    ...(size !== undefined ? { size } : {}),
  };
}

/**
 * Opens the native document chooser for one image or arbitrary-file batch. `base64: false` keeps
 * large files out of the JS heap on web (the picker returns a local object URL instead).
 */
export async function pickComposerAttachments(
  kind: AttachmentPickerKind,
): Promise<readonly ComposerAttachment[]> {
  const result = await DocumentPicker.getDocumentAsync({
    type: kind === 'image' ? 'image/*' : '*/*',
    multiple: true,
    copyToCacheDirectory: true,
    base64: false,
  });
  if (result.canceled || result.assets.length === 0) return [];
  const attachments = result.assets.flatMap((asset, index) => {
    const attachment = attachmentFromAsset(asset, index, kind);
    return attachment ? [attachment] : [];
  });
  if (attachments.length === 0) throw new Error(ATTACHMENT_PICK_ERROR);
  return attachments;
}
