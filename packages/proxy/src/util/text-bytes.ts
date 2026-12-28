/**
 * What a string costs in memory. V8 stores one byte per character, or two for
 * all of them as soon as one is outside Latin-1.
 */
export function textBytes(text: string): number {
  // eslint-disable-next-line no-control-regex -- the range is Latin-1, controls included
  return /[^\u0000-\u00ff]/.test(text) ? 2 * text.length : text.length
}
