/**
 * Terminal styling. Colour only when writing to a terminal, and never when
 * NO_COLOR is set (https://no-color.org); FORCE_COLOR=1 forces it on.
 * Piped or redirected output stays plain text.
 */
export interface Style {
  bold: (s: string) => string;
  dim: (s: string) => string;
  green: (s: string) => string;
  red: (s: string) => string;
  yellow: (s: string) => string;
  cyan: (s: string) => string;
  ok: string;
  bad: string;
  warn: string;
}

export function colourEnabled(stream: { isTTY?: boolean } = process.stdout, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '0') return true;
  return Boolean(stream.isTTY) && env.TERM !== 'dumb';
}

export function makeStyle(enabled: boolean): Style {
  const wrap = (open: number, close: number) => (s: string) => (enabled ? `\x1b[${open}m${s}\x1b[${close}m` : s);
  const green = wrap(32, 39);
  const red = wrap(31, 39);
  const yellow = wrap(33, 39);
  return {
    bold: wrap(1, 22),
    dim: wrap(2, 22),
    green,
    red,
    yellow,
    cyan: wrap(36, 39),
    ok: enabled ? green('✓') : '',
    bad: enabled ? red('✗') : '',
    warn: enabled ? yellow('!') : '',
  };
}

/** "  label      value" rows with aligned, dimmed labels. */
export function row(style: Style, label: string, value: string, width = 13): string {
  return `  ${style.dim(label.padEnd(width))}${value}`;
}

/** Collapse the leading text of a status line: "✓ VALID" with colour, "VALID" without. */
export function status(style: Style, good: boolean, word: string): string {
  const mark = good ? style.ok : style.bad;
  const text = style.bold(good ? style.green(word) : style.red(word));
  return mark ? `${mark} ${text}` : text;
}

/**
 * Make untrusted text safe to print: C0/C1 control characters (ESC, CR,
 * backspace, …) and Unicode bidi/format controls are shown as visible
 * escapes instead of being sent to the terminal, so text from receipts,
 * notes, file names or servers cannot move the cursor or repaint lines.
 */
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

export function clean(text: string): string {
  return text.replace(UNSAFE_CHARS, (c) => {
    const code = c.charCodeAt(0);
    return code <= 0xff ? '\\x' + code.toString(16).padStart(2, '0') : '\\u' + code.toString(16).padStart(4, '0');
  });
}

export function plural(n: number, noun: string): string {
  return `${n.toLocaleString('en-US')} ${noun}${n === 1 ? '' : 's'}`;
}

/** The first few names, safe to print, and how many more there are. */
export function listShort(names: readonly string[], max = 5): string {
  const shown = names.slice(0, max).map(clean).join(', ');
  return names.length > max ? `${shown} and ${names.length - max} more` : shown;
}
