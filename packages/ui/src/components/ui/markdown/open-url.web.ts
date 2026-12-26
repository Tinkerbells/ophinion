// Web behavior: open validated external URLs in a new tab without an opener.
export async function openExternalUrl(url: string): Promise<void> {
  window.open(url, '_blank', 'noopener,noreferrer');
}
