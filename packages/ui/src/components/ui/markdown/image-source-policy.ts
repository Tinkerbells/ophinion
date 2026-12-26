/** Image destinations the renderer may load without a host resolver. */
export function isDirectImageUri(source: string): boolean {
  return /^(?:https?:\/\/|data:image\/|blob:)/i.test(source);
}
