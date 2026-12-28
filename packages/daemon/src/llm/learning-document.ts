// Strict literal parser for tutor-authored learning documents. The model-facing notation is a
// closed JSX-like fragment; it is parsed into the normalized public document projection without
// evaluating expressions, markup or client-provided code.

import { createHash } from 'node:crypto';
import {
  LEARNING_BLOCK_LABEL_MAX_LENGTH,
  LEARNING_BLOCK_OPTIONS_MAX,
  LEARNING_BLOCK_OPTIONS_MIN,
  LEARNING_BLOCK_TEXT_MAX_LENGTH,
  LEARNING_DOCUMENT_MAX_BYTES,
  LEARNING_DOCUMENT_MAX_DEPTH,
  LEARNING_DOCUMENT_MAX_NODES,
  LEARNING_DOCUMENT_VERSION,
  LEARNING_OPTION_LABEL_MAX_LENGTH,
  LEARNING_WIDGET_ID_MAX_LENGTH,
  LEARNING_WIDGET_NAME_MAX_LENGTH,
  LEARNING_WIDGET_OWNER_MAX_LENGTH,
  LearningDocumentSchema,
  type LearningBlock,
  type LearningDocument,
  type LearningOption,
  type LearningWidgetRef,
} from '@ophinion/protocol/llm';

const ERROR_PREFIX = 'Invalid learning document: ';
const LOCAL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WIDGET_ID_PATTERN = /^([a-z][a-z0-9-]*)\/([A-Za-z][A-Za-z0-9-]*)@([1-9]\d*)$/;

const DEFAULT_LABELS = {
  choice: 'Choose one',
  multiChoice: 'Choose all that apply',
  ordering: 'Order the items',
  matching: 'Match each item to a target',
  input: 'Short answer',
  answer: 'Your answer',
  codeTrace: 'Code trace',
} as const;

export type LearningDocumentWidgetKind = 'ordering' | 'matching' | 'codeTrace';

const FIRST_PARTY_WIDGET_NAMES: Readonly<Record<LearningDocumentWidgetKind, string>> = {
  ordering: 'Ordering',
  matching: 'Matching',
  codeTrace: 'CodeTrace',
};

interface RawAttribute {
  name: string;
  value: string;
}

interface RawElement {
  kind: 'element';
  name: string;
  attributes: RawAttribute[];
  children: RawNode[];
}

interface RawText {
  kind: 'text';
  value: string;
}

type RawNode = RawElement | RawText;

interface AllowedWidget {
  id: string;
  owner: string;
  name: string;
}

interface WidgetRegistry {
  allowed: ReadonlyMap<string, AllowedWidget>;
  byName: ReadonlyMap<string, readonly AllowedWidget[]>;
  kinds: ReadonlyMap<string, LearningDocumentWidgetKind> | undefined;
}

interface BuildContext {
  messageId: string;
  widgets: WidgetRegistry;
  localIds: Set<string>;
  redact: (text: string) => string;
}

interface ParsedOption {
  localId: string;
  label: string;
}

interface ParsedOptions {
  options: LearningOption[];
  targets: LearningOption[];
}

function invalid(message: string): never {
  throw new Error(`${ERROR_PREFIX}${message}`);
}

function isAsciiLetter(value: string | undefined): boolean {
  if (value === undefined) return false;
  const code = value.charCodeAt(0);
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isNameChar(value: string | undefined): boolean {
  if (value === undefined) return false;
  if (isAsciiLetter(value)) return true;
  const code = value.charCodeAt(0);
  return (code >= 0x30 && code <= 0x39) || value === '-';
}

function isValidNumericEntityCode(code: number): boolean {
  return (
    Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
  );
}

class LiteralReader {
  private index = 0;
  private nodes = 0;

  constructor(private readonly source: string) {}

  parse(): RawElement {
    this.skipSpace();
    if (this.index >= this.source.length) invalid('the document is empty.');
    if (this.source.charAt(this.index) !== '<') invalid('the root must be an Exercise element.');
    const root = this.readElement(1);
    this.skipSpace();
    if (this.index !== this.source.length) invalid('unexpected content after the root element.');
    return root;
  }

  private skipSpace(): void {
    while (this.index < this.source.length) {
      const value = this.source.charAt(this.index);
      if (value !== ' ' && value !== '\t' && value !== '\n' && value !== '\r') break;
      this.index += 1;
    }
  }

  private readName(): string {
    const start = this.index;
    if (!isAsciiLetter(this.source.charAt(this.index))) invalid('malformed tag or attribute name.');
    this.index += 1;
    while (this.index < this.source.length) {
      const next = this.source.charAt(this.index);
      if (!isNameChar(next)) break;
      this.index += 1;
    }
    return this.source.slice(start, this.index);
  }

  private readElement(depth: number): RawElement {
    if (depth > LEARNING_DOCUMENT_MAX_DEPTH) invalid('the document is too deeply nested.');
    this.nodes += 1;
    if (this.nodes > LEARNING_DOCUMENT_MAX_NODES) invalid('the document has too many nodes.');
    if (this.source.charAt(this.index) !== '<') invalid('expected an element.');
    this.index += 1;
    const marker = this.source.charAt(this.index);
    if (marker === '!' || marker === '?') {
      invalid('comments and processing instructions are not allowed.');
    }
    const name = this.readName();
    const tag = this.readTagBody();
    if (tag.selfClosing) return { kind: 'element', name, attributes: tag.attributes, children: [] };
    return {
      kind: 'element',
      name,
      attributes: tag.attributes,
      children: this.readChildren(name, depth),
    };
  }

  private readTagBody(): { attributes: RawAttribute[]; selfClosing: boolean } {
    const attributes: RawAttribute[] = [];
    const seenAttributes = new Set<string>();
    while (true) {
      this.skipSpace();
      const marker = this.source.charAt(this.index);
      if (marker === '>') {
        this.index += 1;
        return { attributes, selfClosing: false };
      }
      if (marker === '/') {
        if (this.source.charAt(this.index + 1) !== '>') invalid('malformed self-closing tag.');
        this.index += 2;
        return { attributes, selfClosing: true };
      }
      if (!isAsciiLetter(marker)) invalid('malformed attribute.');
      attributes.push(this.readAttribute(seenAttributes));
    }
  }

  private readAttribute(seenAttributes: Set<string>): RawAttribute {
    const attributeName = this.readName();
    if (seenAttributes.has(attributeName)) invalid('duplicate attribute.');
    seenAttributes.add(attributeName);
    this.skipSpace();
    if (this.source.charAt(this.index) !== '=') invalid('attribute values must be quoted.');
    this.index += 1;
    this.skipSpace();
    const quote = this.source.charAt(this.index);
    if (quote !== '"' && quote !== "'") invalid('attribute values must be quoted.');
    return { name: attributeName, value: this.readAttributeValue(quote) };
  }

  private readChildren(name: string, depth: number): RawNode[] {
    const children: RawNode[] = [];
    while (true) {
      if (this.index >= this.source.length) invalid('an element is not closed.');
      if (this.source.charAt(this.index) !== '<') {
        children.push({ kind: 'text', value: this.readTextNode() });
        continue;
      }
      const next = this.source.charAt(this.index + 1);
      if (next === '/') {
        this.readClosingTag(name);
        return children;
      }
      if (next === '!' || next === '?') {
        invalid('comments and processing instructions are not allowed.');
      }
      children.push(this.readElement(depth + 1));
    }
  }

  private readClosingTag(name: string): void {
    this.index += 2;
    const closingName = this.readName();
    if (closingName !== name) invalid('mismatched closing tag.');
    this.skipSpace();
    if (this.source.charAt(this.index) !== '>') invalid('malformed closing tag.');
    this.index += 1;
  }

  private readTextNode(): string {
    const parts: string[] = [];
    while (this.index < this.source.length) {
      const value = this.source.charAt(this.index);
      if (value === '<') break;
      if (value === '{' || value === '}') invalid('expressions are not allowed.');
      if (value === '&' && this.source.charAt(this.index + 1) === '#') {
        const decoded = this.readNumericEntity();
        this.assertCharacter(decoded, true);
        parts.push(decoded);
        continue;
      }
      this.assertCharacter(value, true);
      parts.push(value);
      this.index += 1;
    }
    return parts.join('');
  }

  private readAttributeValue(quote: string): string {
    this.index += 1;
    const parts: string[] = [];
    while (true) {
      if (this.index >= this.source.length) invalid('an attribute value is not closed.');
      const value = this.source.charAt(this.index);
      if (value === quote) {
        this.index += 1;
        return parts.join('');
      }
      if (value === '<' || value === '{' || value === '}') {
        invalid('expressions and markup are not allowed in attributes.');
      }
      if (value === '&' && this.source.charAt(this.index + 1) === '#') {
        const decoded = this.readNumericEntity();
        this.assertCharacter(decoded, false);
        parts.push(decoded);
        continue;
      }
      this.assertCharacter(value, false);
      parts.push(value);
      this.index += 1;
    }
  }

  private readNumericEntity(): string {
    const end = this.source.indexOf(';', this.index + 2);
    if (end < 0 || end - this.index > 12) invalid('invalid character reference.');
    const body = this.source.slice(this.index + 2, end);
    let code: number;
    if (body.startsWith('x') || body.startsWith('X')) {
      const hex = body.slice(1);
      if (!/^[0-9A-Fa-f]{1,6}$/.test(hex)) invalid('invalid character reference.');
      code = Number.parseInt(hex, 16);
    } else {
      if (!/^\d{1,7}$/.test(body)) invalid('invalid character reference.');
      code = Number.parseInt(body, 10);
    }
    if (!isValidNumericEntityCode(code)) invalid('invalid character reference.');
    this.index = end + 1;
    return String.fromCodePoint(code);
  }

  private assertCharacter(value: string, allowLineWhitespace: boolean): void {
    const code = value.codePointAt(0);
    if (code === undefined) return;
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      if (allowLineWhitespace) return;
      invalid('control characters are not allowed.');
    }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      invalid('control characters are not allowed.');
    }
  }
}

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n?/g, '\n');
}

function assertTextControls(value: string, allowLineWhitespace: boolean): void {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code === undefined) continue;
    if (code === 0x09 || code === 0x0a) {
      if (allowLineWhitespace) continue;
      invalid('control characters are not allowed.');
    }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      invalid('control characters are not allowed.');
    }
  }
}

function hashId(messageId: string, prefix: string, ...parts: string[]): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([LEARNING_DOCUMENT_VERSION, messageId, ...parts]), 'utf8')
    .digest('hex')
    .slice(0, 32);
  return `${prefix}${digest}`;
}

function applyRedactor(redact: (text: string) => string, text: string): string {
  const redacted = redact(text);
  if (typeof redacted !== 'string') invalid('text redaction failed.');
  return redacted;
}

function prepareText(raw: string, redact: (text: string) => string, markdown: boolean): string {
  const text = normalizeNewlines(raw).trim();
  assertTextControls(text, true);
  if (text.length === 0) invalid('text content must not be blank.');
  if (text.length > LEARNING_BLOCK_TEXT_MAX_LENGTH) invalid('text content is too long.');
  if (markdown) validateMarkdown(text);
  const redacted = normalizeNewlines(applyRedactor(redact, text)).trim();
  assertTextControls(redacted, true);
  if (redacted.length === 0) invalid('text content must not be blank.');
  if (redacted.length > LEARNING_BLOCK_TEXT_MAX_LENGTH) invalid('text content is too long.');
  if (markdown) validateMarkdown(redacted);
  return redacted;
}

function prepareLabel(raw: string, maxLength: number, redact: (text: string) => string): string {
  return prepareLabelValue(normalizeNewlines(raw).trim(), maxLength, redact);
}

function prepareLabelValue(
  text: string,
  maxLength: number,
  redact: (text: string) => string,
): string {
  assertTextControls(text, false);
  if (text.length === 0) invalid('labels must not be blank.');
  if (text.length > maxLength) invalid('a label is too long.');
  validateMarkdown(text);
  const redacted = normalizeNewlines(applyRedactor(redact, text)).trim();
  assertTextControls(redacted, false);
  if (redacted.length === 0) invalid('labels must not be blank.');
  if (redacted.length > maxLength) invalid('a label is too long.');
  if (redacted !== text) validateMarkdown(redacted);
  return redacted;
}

function validateMarkdown(text: string): void {
  const masked = markdownCodeMask(text);
  for (let index = 0; index < text.length; index += 1) {
    if (masked[index] === 1 || text.charAt(index) !== '<') continue;
    const next = text.charAt(index + 1);
    if (next === '!' || next === '?' || next === '/' || isAsciiLetter(next)) {
      invalid('raw markup is not allowed in Markdown.');
    }
  }
  scanInlineLinks(text, masked);
  scanReferenceLinks(text, masked);
}

function markdownCodeMask(text: string): Uint8Array {
  const mask = new Uint8Array(text.length);
  let offset = 0;
  let fence: { marker: string; length: number } | undefined;
  while (offset < text.length) {
    const newline = text.indexOf('\n', offset);
    const lineEnd = newline < 0 ? text.length : newline;
    const line = text.slice(offset, lineEnd);
    if (fence !== undefined) {
      mask.fill(1, offset, lineEnd);
      const run = fenceRun(line);
      if (
        run !== undefined &&
        run.marker === fence.marker &&
        run.length >= fence.length &&
        isBlankFenceRest(run.rest)
      ) {
        fence = undefined;
      }
    } else {
      const run = fenceRun(line);
      if (run !== undefined && (run.marker === '~' || !run.rest.includes('`'))) {
        fence = { marker: run.marker, length: run.length };
        mask.fill(1, offset, lineEnd);
      } else {
        maskInlineCode(line, offset, mask);
      }
    }
    offset = lineEnd + 1;
  }
  return mask;
}

function fenceRun(line: string): { marker: string; length: number; rest: string } | undefined {
  let indent = 0;
  while (indent < line.length && line.charAt(indent) === ' ') indent += 1;
  if (indent > 3) return undefined;
  const marker = line.charAt(indent);
  if (marker !== '`' && marker !== '~') return undefined;
  const length = countRun(line, indent, marker);
  if (length < 3) return undefined;
  return { marker, length, rest: line.slice(indent + length) };
}

function isBlankFenceRest(rest: string): boolean {
  for (const character of rest) {
    if (character !== ' ' && character !== '\t') return false;
  }
  return true;
}

function maskInlineCode(line: string, offset: number, mask: Uint8Array): void {
  let index = 0;
  while (index < line.length) {
    if (line.charAt(index) !== '`') {
      index += 1;
      continue;
    }
    const run = countRun(line, index, '`');
    let search = index + run;
    let closing = -1;
    while (search < line.length) {
      if (line.charAt(search) !== '`') {
        search += 1;
        continue;
      }
      const closingRun = countRun(line, search, '`');
      if (closingRun === run) {
        closing = search;
        break;
      }
      search += closingRun;
    }
    if (closing >= 0) {
      mask.fill(1, offset + index, offset + closing + run);
      index = closing + run;
    } else {
      index += run;
    }
  }
}

function countRun(value: string, start: number, marker: string): number {
  let length = 0;
  while (value.charAt(start + length) === marker) length += 1;
  return length;
}

function scanInlineLinks(text: string, masked: Uint8Array): void {
  for (let index = 0; index + 1 < text.length; index += 1) {
    if (masked[index] === 1) continue;
    if (text.charAt(index) !== ']' || text.charAt(index + 1) !== '(') continue;
    const destination = readLinkDestination(text, index + 2);
    validateDestination(destination);
  }
}

function scanReferenceLinks(text: string, masked: Uint8Array): void {
  let offset = 0;
  while (offset < text.length) {
    const newline = text.indexOf('\n', offset);
    const lineEnd = newline < 0 ? text.length : newline;
    if (masked[offset] !== 1) {
      const line = text.slice(offset, lineEnd);
      const rest = referenceDefinitionRest(line);
      if (rest !== undefined) {
        validateDestination(readReferenceDestination(rest));
      }
    }
    offset = lineEnd + 1;
  }
}

function referenceDefinitionRest(line: string): string | undefined {
  let indent = 0;
  while (indent < line.length && line.charAt(indent) === ' ') indent += 1;
  if (indent > 3 || line.charAt(indent) !== '[') return undefined;
  const close = line.indexOf(']', indent + 1);
  if (close <= indent + 1 || line.charAt(close + 1) !== ':') return undefined;
  return line.slice(close + 2);
}

function readLinkDestination(text: string, start: number): string {
  let index = skipLinkSpace(text, start);
  if (index >= text.length) invalid('malformed Markdown link.');
  const parsed =
    text.charAt(index) === '<'
      ? readAngleDestination(text, index)
      : readBareDestination(text, index);
  index = skipLinkSpace(text, parsed.next);
  if (text.charAt(index) === ')') return parsed.destination;
  index = skipLinkTitle(text, index);
  if (text.charAt(index) !== ')') invalid('malformed Markdown link.');
  return parsed.destination;
}

function readAngleDestination(text: string, start: number): { destination: string; next: number } {
  const end = text.indexOf('>', start + 1);
  if (end < 0 || text.slice(start + 1, end).includes('\n')) invalid('malformed Markdown link.');
  return { destination: text.slice(start + 1, end), next: end + 1 };
}

function readBareDestination(text: string, start: number): { destination: string; next: number } {
  let index = start;
  let depth = 0;
  while (index < text.length) {
    const value = text.charAt(index);
    if (value === '\\' && index + 1 < text.length) {
      index += 2;
      continue;
    }
    if (value === '(') {
      depth += 1;
      index += 1;
      continue;
    }
    if (value === ')') {
      if (depth === 0) break;
      depth -= 1;
      index += 1;
      continue;
    }
    if (depth === 0 && (value === ' ' || value === '\t' || value === '\n' || value === '\r')) {
      break;
    }
    index += 1;
  }
  if (depth !== 0) invalid('malformed Markdown link.');
  return { destination: text.slice(start, index), next: index };
}

function skipLinkTitle(text: string, start: number): number {
  const opener = text.charAt(start);
  if (opener !== '"' && opener !== "'" && opener !== '(') {
    invalid('malformed Markdown link.');
  }
  const closer = opener === '(' ? ')' : opener;
  let index = start + 1;
  while (index < text.length && text.charAt(index) !== closer) {
    if (text.charAt(index) === '\\') index += 1;
    index += 1;
  }
  if (text.charAt(index) !== closer) invalid('malformed Markdown link.');
  return skipLinkSpace(text, index + 1);
}

function readReferenceDestination(rest: string): string {
  const text = rest.trim();
  if (text.length === 0) invalid('malformed Markdown link.');
  if (text.charAt(0) === '<') {
    const end = text.indexOf('>');
    if (end < 0) invalid('malformed Markdown link.');
    const tail = text.slice(end + 1).trim();
    if (tail.length > 0 && !isLinkTitle(tail)) invalid('malformed Markdown link.');
    return text.slice(1, end);
  }
  const end = firstLinkSpace(text);
  const destination = end < 0 ? text : text.slice(0, end);
  const tail = end < 0 ? '' : text.slice(end).trim();
  if (tail.length > 0 && !isLinkTitle(tail)) invalid('malformed Markdown link.');
  return destination;
}

function isLinkTitle(value: string): boolean {
  if (value.length < 2) return false;
  const opener = value.charAt(0);
  const closer = opener === '(' ? ')' : opener;
  return (opener === '"' || opener === "'" || opener === '(') && value.endsWith(closer);
}

function firstLinkSpace(value: string): number {
  for (let index = 0; index < value.length; index += 1) {
    const character = value.charAt(index);
    if (character === ' ' || character === '\t' || character === '\n' || character === '\r') {
      return index;
    }
  }
  return -1;
}

function skipLinkSpace(text: string, start: number): number {
  let index = start;
  while (index < text.length) {
    const value = text.charAt(index);
    if (value !== ' ' && value !== '\t' && value !== '\n' && value !== '\r') break;
    index += 1;
  }
  return index;
}

function containsControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code !== undefined && (code < 0x20 || (code >= 0x7f && code <= 0x9f))) return true;
  }
  return false;
}

function validateDestination(destination: string): void {
  if (
    destination.length === 0 ||
    destination.length > LEARNING_BLOCK_TEXT_MAX_LENGTH ||
    /\s/.test(destination) ||
    containsControlCharacter(destination)
  ) {
    invalid('unsafe or malformed link destination.');
  }
  let url: URL;
  try {
    url = new URL(destination);
  } catch {
    invalid('unsafe or malformed link destination.');
  }
  if (url.protocol !== 'https:' || url.hostname.length === 0) {
    invalid('only absolute HTTPS link destinations are allowed.');
  }
}

function isElement(node: RawNode): node is RawElement {
  return node.kind === 'element';
}

function elementAttributes(
  element: RawElement,
  allowed: readonly string[],
): ReadonlyMap<string, string> {
  const attributes = new Map<string, string>();
  for (const attribute of element.attributes) {
    if (!allowed.includes(attribute.name)) invalid('unknown attribute.');
    attributes.set(attribute.name, attribute.value);
  }
  return attributes;
}

function textBody(element: RawElement): string {
  const parts: string[] = [];
  for (const child of element.children) {
    if (isElement(child)) invalid('text elements cannot contain child elements.');
    parts.push(child.value);
  }
  return parts.join('');
}

function emptyBody(element: RawElement): void {
  for (const child of element.children) {
    if (isElement(child)) invalid('this element cannot contain child elements.');
    if (child.value.trim().length > 0) invalid('this element must be empty.');
  }
}

function childElements(element: RawElement): RawElement[] {
  const elements: RawElement[] = [];
  for (const child of element.children) {
    if (!isElement(child)) {
      if (child.value.trim().length > 0) invalid('unexpected text inside a group.');
      continue;
    }
    elements.push(child);
  }
  return elements;
}

function parseWidgetList(
  widgets: readonly string[],
  widgetKinds: ReadonlyMap<string, LearningDocumentWidgetKind> | undefined,
): WidgetRegistry {
  if (!Array.isArray(widgets)) invalid('widgets must be a list.');
  if (
    widgetKinds !== undefined &&
    (typeof widgetKinds !== 'object' ||
      widgetKinds === null ||
      typeof widgetKinds.get !== 'function')
  ) {
    invalid('widget kinds are unavailable.');
  }
  const allowed = new Map<string, AllowedWidget>();
  const byName = new Map<string, AllowedWidget[]>();
  for (const raw of widgets) {
    if (typeof raw !== 'string' || raw.length > LEARNING_WIDGET_ID_MAX_LENGTH) continue;
    const match = WIDGET_ID_PATTERN.exec(raw);
    if (match === null) continue;
    const owner = match[1] ?? '';
    const name = match[2] ?? '';
    const version = match[3] ?? '';
    if (
      owner.length > LEARNING_WIDGET_OWNER_MAX_LENGTH ||
      name.length > LEARNING_WIDGET_NAME_MAX_LENGTH ||
      version !== String(LEARNING_DOCUMENT_VERSION)
    ) {
      continue;
    }
    const id = `${owner}/${name}@${LEARNING_DOCUMENT_VERSION}`;
    if (allowed.has(id)) continue;
    const entry: AllowedWidget = { id, owner, name };
    allowed.set(id, entry);
    let named = byName.get(name);
    if (named === undefined) {
      named = [];
      byName.set(name, named);
    }
    named.push(entry);
  }
  return { allowed, byName, kinds: widgetKinds };
}

function isWidgetKind(value: unknown): value is LearningDocumentWidgetKind {
  return value === 'ordering' || value === 'matching' || value === 'codeTrace';
}

function resolveWidget(
  registry: WidgetRegistry,
  tagName: string,
  expectedKind: LearningDocumentWidgetKind,
  explicitId: string | undefined,
): LearningWidgetRef {
  const entry =
    explicitId === undefined
      ? resolveBareWidget(registry, tagName, expectedKind)
      : resolveExplicitWidget(registry, explicitId, expectedKind);
  return { owner: entry.owner, name: entry.name, version: LEARNING_DOCUMENT_VERSION };
}

function bareCandidateKind(
  registry: WidgetRegistry,
  candidate: AllowedWidget,
  expectedKind: LearningDocumentWidgetKind,
): 'eligible' | 'missing' | 'invalid' | 'mismatch' {
  if (registry.kinds === undefined) return 'eligible';
  const raw: unknown = registry.kinds.get(candidate.id);
  if (raw === undefined) return 'missing';
  if (!isWidgetKind(raw)) return 'invalid';
  return raw === expectedKind ? 'eligible' : 'mismatch';
}

function resolveBareWidget(
  registry: WidgetRegistry,
  tagName: string,
  expectedKind: LearningDocumentWidgetKind,
): AllowedWidget {
  const named = registry.byName.get(tagName) ?? [];
  if (named.length === 0) invalid(`the ${tagName} widget is not available.`);
  const eligible: AllowedWidget[] = [];
  let rejected: 'missing' | 'invalid' | 'mismatch' | undefined;
  for (const candidate of named) {
    const kind = bareCandidateKind(registry, candidate, expectedKind);
    if (kind === 'eligible') {
      eligible.push(candidate);
      continue;
    }
    if (kind === 'invalid' || rejected === undefined) rejected = kind;
  }
  if (eligible.length === 1) {
    const entry = eligible[0];
    if (entry !== undefined) return entry;
  }
  if (eligible.length > 1) {
    invalid('the widget is ambiguous; specify an exact widget reference.');
  }
  if (rejected === 'invalid') invalid('the widget kind is invalid.');
  if (rejected === 'missing') invalid('the widget kind is unknown.');
  if (rejected === 'mismatch') invalid('the widget kind does not match the element.');
  invalid(`the ${tagName} widget is not available.`);
}

function resolveExplicitWidget(
  registry: WidgetRegistry,
  explicitId: string,
  expectedKind: LearningDocumentWidgetKind,
): AllowedWidget {
  if (explicitId.length > LEARNING_WIDGET_ID_MAX_LENGTH || !WIDGET_ID_PATTERN.test(explicitId)) {
    invalid('the widget attribute is not a valid widget reference.');
  }
  const entry = registry.allowed.get(explicitId);
  if (entry === undefined) invalid('the requested widget is not available.');
  if (registry.kinds !== undefined) {
    const raw: unknown = registry.kinds.get(entry.id);
    if (raw === undefined) invalid('the widget kind is unknown.');
    if (!isWidgetKind(raw)) invalid('the widget kind is invalid.');
    if (raw !== expectedKind) invalid('the widget kind does not match the element.');
    return entry;
  }
  if (entry.name !== FIRST_PARTY_WIDGET_NAMES[expectedKind]) {
    invalid('the widget kind cannot be verified.');
  }
  return entry;
}

function parseOption(element: RawElement, context: BuildContext): ParsedOption {
  const attributes = elementAttributes(element, ['id']);
  const localId = attributes.get('id');
  if (localId === undefined) invalid('Option and Target elements require an id attribute.');
  if (!LOCAL_ID_PATTERN.test(localId)) invalid('option and target ids are invalid.');
  if (context.localIds.has(localId)) invalid('option and target ids must be unique.');
  context.localIds.add(localId);
  const label = prepareLabel(textBody(element), LEARNING_OPTION_LABEL_MAX_LENGTH, context.redact);
  return { localId, label };
}

function distinctLabels(options: readonly ParsedOption[]): void {
  const labels = new Set(options.map((option) => option.label));
  if (labels.size !== options.length) invalid('option labels must be distinct.');
}

function parseOptions(
  element: RawElement,
  ordinal: number,
  context: BuildContext,
  allowTargets: boolean,
): ParsedOptions {
  const parsedOptions: ParsedOption[] = [];
  const parsedTargets: ParsedOption[] = [];
  for (const child of childElements(element)) {
    if (child.name === 'Option') {
      parsedOptions.push(parseOption(child, context));
    } else if (allowTargets && child.name === 'Target') {
      parsedTargets.push(parseOption(child, context));
    } else {
      invalid('invalid child element inside a response group.');
    }
  }
  assertOptionCount(parsedOptions.length);
  distinctLabels(parsedOptions);
  if (allowTargets) {
    assertOptionCount(parsedTargets.length);
    distinctLabels(parsedTargets);
    if (parsedTargets.length !== parsedOptions.length) {
      invalid('Matching requires the same number of options and targets.');
    }
  }
  return {
    options: parsedOptions.map((option, index) => ({
      id: hashId(context.messageId, 'opt-', 'block', String(ordinal), 'option', String(index)),
      label: option.label,
    })),
    targets: parsedTargets.map((target, index) => ({
      id: hashId(context.messageId, 'tgt-', 'block', String(ordinal), 'target', String(index)),
      label: target.label,
    })),
  };
}

function assertOptionCount(count: number): void {
  if (count < LEARNING_BLOCK_OPTIONS_MIN || count > LEARNING_BLOCK_OPTIONS_MAX) {
    invalid('response groups require between two and eight distinct options or targets.');
  }
}

function blockLabel(element: RawElement, fallback: string, context: BuildContext): string {
  const attributes = elementAttributes(element, ['label']);
  const raw = attributes.get('label');
  if (raw === undefined) return fallback;
  return prepareLabel(raw, LEARNING_BLOCK_LABEL_MAX_LENGTH, context.redact);
}

function specialistHeader(
  element: RawElement,
  fallback: string,
  context: BuildContext,
): { label: string; widgetId: string | undefined } {
  const attributes = elementAttributes(element, ['label', 'widget']);
  const rawLabel = attributes.get('label');
  return {
    label:
      rawLabel === undefined
        ? fallback
        : prepareLabel(rawLabel, LEARNING_BLOCK_LABEL_MAX_LENGTH, context.redact),
    widgetId: attributes.get('widget'),
  };
}

function buildBlock(element: RawElement, ordinal: number, context: BuildContext): LearningBlock {
  const id = hashId(context.messageId, 'blk-', 'block', String(ordinal));
  switch (element.name) {
    case 'Markdown': {
      elementAttributes(element, []);
      const text = prepareText(textBody(element), context.redact, true);
      return { id, kind: 'markdown', text };
    }
    case 'Example': {
      elementAttributes(element, []);
      const text = prepareText(textBody(element), context.redact, true);
      return { id, kind: 'example', text };
    }
    case 'Hint':
      elementAttributes(element, []);
      emptyBody(element);
      return { id, kind: 'hint' };
    case 'Reveal':
      elementAttributes(element, []);
      emptyBody(element);
      return { id, kind: 'reveal' };
    case 'Submit':
      elementAttributes(element, []);
      emptyBody(element);
      return { id, kind: 'submit' };
    case 'Continue':
      elementAttributes(element, []);
      emptyBody(element);
      return { id, kind: 'continue' };
    case 'Input': {
      const label = blockLabel(element, DEFAULT_LABELS.input, context);
      emptyBody(element);
      return { id, kind: 'input', label };
    }
    case 'Answer': {
      const label = blockLabel(element, DEFAULT_LABELS.answer, context);
      emptyBody(element);
      return { id, kind: 'answer', label };
    }
    case 'Choice': {
      const label = blockLabel(element, DEFAULT_LABELS.choice, context);
      const { options } = parseOptions(element, ordinal, context, false);
      return { id, kind: 'choice', label, options };
    }
    case 'MultiChoice': {
      const label = blockLabel(element, DEFAULT_LABELS.multiChoice, context);
      const { options } = parseOptions(element, ordinal, context, false);
      return { id, kind: 'multiChoice', label, options };
    }
    case 'Ordering': {
      const { label, widgetId } = specialistHeader(element, DEFAULT_LABELS.ordering, context);
      const { options } = parseOptions(element, ordinal, context, false);
      const widget = resolveWidget(context.widgets, 'Ordering', 'ordering', widgetId);
      return { id, kind: 'ordering', label, options, widget };
    }
    case 'Matching': {
      const { label, widgetId } = specialistHeader(element, DEFAULT_LABELS.matching, context);
      const { options, targets } = parseOptions(element, ordinal, context, true);
      const widget = resolveWidget(context.widgets, 'Matching', 'matching', widgetId);
      return { id, kind: 'matching', label, options, targets, widget };
    }
    case 'CodeTrace': {
      const { label, widgetId } = specialistHeader(element, DEFAULT_LABELS.codeTrace, context);
      const text = prepareText(textBody(element), context.redact, false);
      const widget = resolveWidget(context.widgets, 'CodeTrace', 'codeTrace', widgetId);
      return { id, kind: 'codeTrace', label, text, widget };
    }
    default:
      invalid('unknown or misplaced element.');
  }
}

function isResponseGroup(kind: LearningBlock['kind']): boolean {
  return (
    kind === 'input' ||
    kind === 'answer' ||
    kind === 'choice' ||
    kind === 'multiChoice' ||
    kind === 'ordering' ||
    kind === 'matching'
  );
}

function isHostAction(kind: LearningBlock['kind']): boolean {
  return kind === 'hint' || kind === 'reveal' || kind === 'submit' || kind === 'continue';
}

function buildDocument(root: RawElement, context: BuildContext): LearningDocument {
  if (root.name !== 'Exercise') invalid('the root element must be Exercise.');
  elementAttributes(root, []);
  const blocks = buildBlocks(root, context);
  assertDocumentShape(blocks);
  return {
    version: LEARNING_DOCUMENT_VERSION,
    occurrenceId: hashId(context.messageId, 'occ-', 'occurrence'),
    blocks,
  };
}

function buildBlocks(root: RawElement, context: BuildContext): LearningBlock[] {
  const blocks: LearningBlock[] = [];
  const actions = new Set<string>();
  for (const child of root.children) {
    if (!isElement(child)) {
      if (child.value.trim().length > 0) invalid('Exercise accepts only block elements.');
      continue;
    }
    const block = buildBlock(child, blocks.length, context);
    if (isHostAction(block.kind)) {
      if (actions.has(block.kind)) invalid('host action elements must be unique.');
      actions.add(block.kind);
    }
    blocks.push(block);
  }
  return blocks;
}

function assertDocumentShape(blocks: readonly LearningBlock[]): void {
  const groupIndex = blocks.findIndex((block) => isResponseGroup(block.kind));
  const submitIndex = blocks.findIndex((block) => block.kind === 'submit');
  if (!blocks.some((block) => block.kind === 'markdown')) {
    invalid('Exercise requires a Markdown block.');
  }
  if (groupIndex < 0) invalid('Exercise requires a response group.');
  let groups = 0;
  for (const block of blocks) {
    if (isResponseGroup(block.kind)) groups += 1;
  }
  if (groups > 1) invalid('Exercise allows only one response group.');
  if (submitIndex < 0) invalid('Exercise requires a Submit element.');
  if (submitIndex <= groupIndex) invalid('Submit must follow the response group.');
}

function documentSource(input: unknown): string {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    invalid('expected a versioned document object.');
  }
  const record = input as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== 2 ||
    !Object.prototype.hasOwnProperty.call(record, 'version') ||
    !Object.prototype.hasOwnProperty.call(record, 'source') ||
    record.version !== LEARNING_DOCUMENT_VERSION ||
    typeof record.source !== 'string'
  ) {
    invalid('expected document version 1 with source text.');
  }
  return record.source;
}

function assertMessageId(messageId: string): void {
  if (
    typeof messageId !== 'string' ||
    messageId.trim().length === 0 ||
    messageId.length > 128 ||
    containsControlCharacter(messageId)
  ) {
    invalid('the message identity is invalid.');
  }
}

/**
 * Parses a strict literal `<Exercise>` fragment into the versioned public learning document.
 * Invalid input throws a bounded static `Error`; no authoring markup, local option ids or widget
 * ownership internals are exposed in the returned projection.
 */
export function parseLearningDocument(
  input: unknown,
  messageId: string,
  widgets: readonly string[],
  redact: (text: string) => string,
  widgetKinds?: ReadonlyMap<string, LearningDocumentWidgetKind>,
): LearningDocument {
  assertMessageId(messageId);
  if (typeof redact !== 'function') invalid('text redaction is unavailable.');
  const source = documentSource(input);
  if (Buffer.byteLength(source, 'utf8') > LEARNING_DOCUMENT_MAX_BYTES) {
    invalid('the document is too large.');
  }
  const root = new LiteralReader(source).parse();
  const document = buildDocument(root, {
    messageId,
    widgets: parseWidgetList(widgets, widgetKinds),
    localIds: new Set<string>(),
    redact,
  });
  if (Buffer.byteLength(JSON.stringify(document), 'utf8') > LEARNING_DOCUMENT_MAX_BYTES) {
    invalid('the document is too large.');
  }
  const parsed = LearningDocumentSchema.safeParse(document);
  if (!parsed.success) invalid('the document failed schema validation.');
  return parsed.data;
}
