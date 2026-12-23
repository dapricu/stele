import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pdfCommand } from './certificate.js';
import { CliError } from './chain.js';
import { parseExpected } from './check.js';
import { resolveConfig } from './config.js';
import { COMMANDS, commandHelp, findCommand, GLOBAL_OPTIONS, mainHelp, parseConfig } from './help.js';
import { identityCommand, linkCommand, unlinkCommand } from './identity.js';
import { keygenCommand } from './keygen.js';
import { logCommand } from './log.js';
import { parseEvery } from './logfile.js';
import { reportCommand } from './report.js';
import { revokeCommand } from './revoke.js';
import { signCommand } from './sign.js';
import { clean, type Style } from './ui.js';
import { verifyCommand } from './verify.js';

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Style for stdout. */
  style: Style;
  /** Style for stderr (may differ when only one stream is a terminal). */
  errStyle: Style;
  env: NodeJS.ProcessEnv;
}

export const VERSION: string = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return 'unknown';
  }
})();

/** Run the CLI. Never throws; returns the process exit code. */
export async function run(argv: string[], io: Io): Promise<number> {
  try {
    return await dispatch(argv, io);
  } catch (e) {
    const s = io.errStyle;
    const msg = e instanceof Error ? e.message : String(e);
    // Messages can quote untrusted text: neutralise control characters, keeping our own line breaks.
    io.err(`${s.red(s.bold('error:'))} ${msg.split('\n').map(clean).join('\n')}`);
    return e instanceof CliError ? e.exitCode : 2;
  }
}

async function dispatch(argv: string[], io: Io): Promise<number> {
  const s = io.style;
  const [first, ...rest] = argv;

  if (first === undefined) {
    io.out(mainHelp(s, VERSION));
    return 0;
  }
  if (first === 'help') {
    const topic = rest[0];
    if (topic === undefined) {
      io.out(mainHelp(s, VERSION));
      return 0;
    }
    const cmd = findCommand(topic);
    if (!cmd) throw unknownCommand(topic);
    io.out(commandHelp(s, cmd));
    return 0;
  }
  if (first.startsWith('-')) {
    const { values } = parse(argv, undefined);
    if (values.version) {
      io.out(VERSION);
      return 0;
    }
    io.out(mainHelp(s, VERSION));
    return 0;
  }

  const cmd = findCommand(first);
  if (!cmd) throw unknownCommand(first);
  const { values, positionals } = parse(rest, cmd);
  if (values.help) {
    io.out(commandHelp(s, cmd));
    return 0;
  }
  if (values.version) {
    io.out(VERSION);
    return 0;
  }
  const noun = cmd.noun ?? 'a file';
  if (cmd.files === 'none' && positionals.length > 0) {
    throw new CliError(`stele ${cmd.name} takes no file arguments (got "${positionals[0]}"). Run "stele help ${cmd.name}".`);
  }
  if ((cmd.files === 'one' || cmd.files === 'many') && positionals.length === 0) {
    throw new CliError(`stele ${cmd.name} needs ${noun}. Run "stele help ${cmd.name}" for usage.`);
  }
  if ((cmd.files === 'one' || cmd.files === 'optional') && positionals.length > 1) {
    throw new CliError(
      cmd.noun
        ? `stele ${cmd.name} takes one argument, ${noun} (got ${positionals.length}).`
        : `stele ${cmd.name} checks one ${cmd.name === 'verify' || cmd.name === 'report' ? 'file or folder' : 'file'} at a time (got ${positionals.length}). Each has its own receipt; run it once for each.`,
    );
  }
  const file = positionals[0]!;
  const v = values as Record<string, string | string[] | boolean | undefined>;
  const cfg = resolveConfig(
    {
      algod: v.algod as string[] | undefined,
      'algod-token': v['algod-token'] as string | undefined,
      indexer: v.indexer as string[] | undefined,
      key: v.key as string | undefined,
      account: v.account as string | undefined,
      'max-fee': v['max-fee'] as string | undefined,
      network: v.network as string | undefined,
    },
    io.env,
  );
  const common = { log: io.out, style: s };
  switch (cmd.name) {
    case 'sign':
      return signCommand(positionals, cfg, { ...common, tag: v.tag as string | undefined, exclude: v.exclude as string[] | undefined, pdf: Boolean(v.pdf), yes: Boolean(v.yes), version: VERSION });
    case 'verify':
      return verifyCommand(file, cfg, {
        ...common,
        receipt: v.receipt as string | undefined,
        manifest: v.manifest as string | undefined,
        every: v.every === undefined ? undefined : parseEvery(v.every as string),
        expected: parseExpected(v.signer as string[] | undefined, v['log-id'] as string | undefined),
        json: Boolean(v.json),
        skipRevocationCheck: Boolean(v['skip-revocation-check']),
        skipIdentityCheck: Boolean(v['skip-identity-check']),
      });
    case 'log':
      return logCommand(file, cfg, { ...common, always: Boolean(v.always), yes: Boolean(v.yes) });
    case 'report':
      return reportCommand(file, cfg, {
        ...common,
        receipt: v.receipt as string | undefined,
        manifest: v.manifest as string | undefined,
        every: v.every === undefined ? undefined : parseEvery(v.every as string),
        expected: parseExpected(v.signer as string[] | undefined, v['log-id'] as string | undefined),
        skipRevocationCheck: Boolean(v['skip-revocation-check']),
        skipIdentityCheck: Boolean(v['skip-identity-check']),
        out: v.out as string | undefined,
        force: Boolean(v.force),
        version: VERSION,
      });
    case 'keygen':
      return keygenCommand(cfg, common);
    case 'revoke':
      return revokeCommand(cfg, { ...common, after: v.after as string | undefined, yes: Boolean(v.yes) });
    case 'link':
      return linkCommand(file, cfg, { ...common, yes: Boolean(v.yes) });
    case 'unlink':
      return unlinkCommand(file, cfg, { ...common, yes: Boolean(v.yes) });
    case 'identity':
      return identityCommand(positionals[0], cfg, common);
    case 'pdf':
      return pdfCommand(file, cfg, {
        ...common,
        receipt: v.receipt as string | undefined,
        out: v.out as string | undefined,
        force: Boolean(v.force),
        version: VERSION,
      });
  }
}

function parse(args: string[], cmd: (typeof COMMANDS)[number] | undefined) {
  try {
    return parseArgs({ args, options: parseConfig(cmd), allowPositionals: Boolean(cmd), strict: true });
  } catch (e) {
    const where = cmd ? `stele help ${cmd.name}` : 'stele help';
    const msg = (e as Error).message.replace(/\. To specify a positional argument.*$/s, '.');
    throw new CliError(`${msg} Run "${where}" to see the options.`);
  }
}

function unknownCommand(name: string): CliError {
  const names = COMMANDS.map((c) => c.name);
  const guess = names.find((n) => n.startsWith(name.slice(0, 2)) || distance(n, name) <= 2);
  return new CliError(`unknown command "${name}".${guess ? ` Did you mean "${guess}"?` : ''} Run "stele help" to see the commands.`);
}

/** Levenshtein distance, for "did you mean". */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length]![b.length]!;
}

export { GLOBAL_OPTIONS };
