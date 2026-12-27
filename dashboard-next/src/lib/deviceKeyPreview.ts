/**
 * Does the server's masked preview (first 5 chars + "…" + last 4, see
 * src/deviceKey.js) describe this key?
 */
export function previewMatchesKey(preview: string | null, key: string): boolean {
  return preview === `${key.slice(0, 5)}…${key.slice(-4)}`;
}
