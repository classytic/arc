/**
 * SSE field encoding. A line break ends a field and an empty line ends the event, so text written
 * after `data: ` as is could end its own event and start another one (`event: forged`).
 */

const LINE_BREAK = /\r\n|\r|\n/;

/** `text` as `data:` lines, one per line; the client joins them with `\n`, so it reads the same text. */
export function sseData(text: string): string {
  if (!LINE_BREAK.test(text)) return `data: ${text}\n`;
  return text
    .split(LINE_BREAK)
    .map((line) => `data: ${line}\n`)
    .join("");
}

/** An `event:` or `id:` value, which SSE has no way to spread over lines: each break becomes a space. */
export function sseFieldValue(value: string): string {
  return LINE_BREAK.test(value) ? value.split(LINE_BREAK).join(" ") : value;
}
