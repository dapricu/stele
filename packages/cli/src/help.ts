import type { Style } from './ui.js';

export interface OptionDef {
  flag: string; // e.g. "--receipt <path>"
  name: string; // parseArgs key
  type: 'string' | 'boolean';
  multiple?: boolean;
  short?: string;
  help: string;
  env?: string;
}

export interface CommandDef {
  name: 'sign' | 'verify' | 'pdf' | 'keygen' | 'revoke' | 'link' | 'unlink' | 'identity';
  args: string;
  /** How many positional arguments the command takes. */
  files: 'one' | 'many' | 'none' | 'optional';
  /** What the positional argument is, for error messages. */
  noun?: string;
  summary: string;
  description: string[];
  options: OptionDef[];
  examples: string[];
}

const NETWORK_SELECT: OptionDef = {
  flag: '--network <name>',
  name: 'network',
  type: 'string',
  env: 'STELE_NETWORK',
  help: 'testnet (default) or mainnet. On Mainnet each transaction costs real ALGO and asks you to type "mainnet" first.',
};

const NETWORK_OPTIONS: OptionDef[] = [
  NETWORK_SELECT,
  {
    flag: '--algod <url>',
    name: 'algod',
    type: 'string',
    multiple: true,
    env: 'STELE_ALGOD_URL',
    help: 'algod node. Repeat to make verification compare several nodes. Default: AlgoNode. The API token is sent only to the first.',
  },
  { flag: '--algod-token <token>', name: 'algod-token', type: 'string', env: 'STELE_ALGOD_TOKEN', help: 'API token for the algod node, if it needs one.' },
  {
    flag: '--indexer <url>',
    name: 'indexer',
    type: 'string',
    multiple: true,
    env: 'STELE_INDEXER_URL',
    help: 'Indexer: finds rounds, revocations and identity declarations (each re-checked in its block). Repeat to add fallbacks.',
  },
];

const KEY_OPTION: OptionDef = {
  flag: '--key <path>',
  name: 'key',
  type: 'string',
  env: 'STELE_KEY_FILE',
  help: 'Encrypted key file. Default: .stele/<network>-key.json.',
};
const ACCOUNT_OPTION: OptionDef = {
  flag: '--account <address>',
  name: 'account',
  type: 'string',
  env: 'STELE_ACCOUNT',
  help: 'Act as this account. It must be rekeyed to your Falcon key.',
};

const MAX_FEE_OPTION: OptionDef = {
  flag: '--max-fee <ALGO>',
  name: 'max-fee',
  type: 'string',
  env: 'STELE_MAX_FEE',
  help: 'Refuse to pay a higher fee than this per transaction. Default 0.003, the normal fee; raise it if the network is congested.',
};

const YES_OPTION: OptionDef = { flag: '--yes', name: 'yes', type: 'boolean', help: 'Skip the confirmation (for scripts). Be sure.' };

const RECEIPT_OPTION: OptionDef = {
  flag: '--receipt <path>',
  name: 'receipt',
  type: 'string',
  help: 'Receipt to check against: a .stele.json, or a Stele PDF certificate. Default: <file>.stele.json.',
};

export const COMMANDS: CommandDef[] = [
  {
    name: 'sign',
    args: '<files or folders…>',
    files: 'many',
    summary: 'Sign and timestamp files or whole folders on Algorand',
    description: [
      'Fingerprints each file (files never leave this computer) and records them all',
      'in ONE 0-ALGO self-payment signed with your Falcon-1024 key: same cost for 1',
      'or 1,000 files. Writes <file>.stele.json next to every file.',
      'Wildcards like *.pdf are expanded by Stele itself, in any shell.',
      'For a folder, writes <folder>.stele-manifest.json next to it (a list of all its',
      'files and their fingerprints) and signs that list.',
      'Needs a key: create one with "stele keygen".',
    ],
    options: [
      { flag: '--tag <label>', name: 'tag', type: 'string', help: 'PUBLIC label stored on-chain, at most 32 UTF-8 bytes.' },
      {
        flag: '--exclude <pattern>',
        name: 'exclude',
        type: 'string',
        multiple: true,
        help: 'Leave these out of a folder: a name (node_modules, *.tmp) or a path inside it (build/cache). Repeatable. Always left out: .git, .stele, .DS_Store, Thumbs.db.',
      },
      { flag: '--pdf', name: 'pdf', type: 'boolean', help: 'Also write a PDF certificate per file (<file>.stele.pdf).' },
      { flag: '--yes', name: 'yes', type: 'boolean', help: 'On Mainnet, skip typing "mainnet" to confirm (for scripts).' },
      KEY_OPTION,
      ACCOUNT_OPTION,
      MAX_FEE_OPTION,
      ...NETWORK_OPTIONS,
    ],
    examples: [
      'stele sign thesis.pdf',
      'stele sign chapter1.docx chapter2.docx data.csv',
      'stele sign "results/*.csv" --tag "dataset v2" --pdf',
      'stele sign my-dataset --exclude "*.tmp"',
      'stele sign report.docx --account ABCD…XYZ',
    ],
  },
  {
    name: 'verify',
    args: '<file or folder>',
    files: 'one',
    summary: 'Check a file or folder against its receipt and the chain',
    description: [
      'Recomputes the fingerprint, reads the transaction from the raw Algorand block,',
      'verifies the Falcon-1024 signature locally and reports who signed and when.',
      'Also checks whether the signer has revoked it (exit code 4 if so), and shows',
      'the identities the signer declared, confirmed only when both sides agree.',
      'For a folder, also lists every file changed, missing or added since it was signed.',
      'Follows the network named in the receipt. Needs no key and no passphrase.',
    ],
    options: [
      RECEIPT_OPTION,
      { flag: '--manifest <path>', name: 'manifest', type: 'string', help: 'For a folder: its manifest. Default: <folder>.stele-manifest.json.' },
      { flag: '--json', name: 'json', type: 'boolean', help: 'Machine-readable output.' },
      {
        flag: '--skip-revocation-check',
        name: 'skip-revocation-check',
        type: 'boolean',
        help: 'Do not look for revocations (e.g. no indexer available). The output says so.',
      },
      { flag: '--skip-identity-check', name: 'skip-identity-check', type: 'boolean', help: 'Do not look up the signer’s declared identities.' },
      ...NETWORK_OPTIONS,
    ],
    examples: [
      'stele verify thesis.pdf',
      'stele verify thesis.pdf --receipt thesis.pdf.stele.pdf',
      'stele verify my-dataset',
      'stele verify thesis.pdf --algod https://node-a.example --algod https://node-b.example',
    ],
  },
  {
    name: 'pdf',
    args: '<file>',
    files: 'one',
    summary: 'Verify, then write a printable PDF certificate',
    description: [
      'Verifies the file first and only writes the certificate if it is valid',
      'and not revoked.',
      'The PDF shows signer, time and fingerprint, links to the transaction with a',
      'QR code, and carries the .stele.json receipt as an attachment, so the PDF',
      'alone is enough to verify later.',
    ],
    options: [
      RECEIPT_OPTION,
      { flag: '--out <path>', name: 'out', type: 'string', help: 'Where to write the PDF. Default: <file>.stele.pdf.' },
      {
        flag: '--force',
        name: 'force',
        type: 'boolean',
        help: 'Overwrite an existing file at --out even if it is not a Stele certificate. Never the checked file or its receipt.',
      },
      ...NETWORK_OPTIONS,
    ],
    examples: ['stele pdf thesis.pdf', 'stele pdf thesis.pdf --out certificate.pdf'],
  },
  {
    name: 'keygen',
    args: '',
    files: 'none',
    summary: 'Create a new encrypted Falcon-1024 key',
    description: [
      'Creates a Falcon-1024 (post-quantum) key, encrypts it with a passphrase you',
      'choose, and shows its address. Never overwrites an existing key file.',
      'Then fund the address, or rekey an existing account to it.',
    ],
    options: [KEY_OPTION, NETWORK_SELECT],
    examples: ['stele keygen', 'stele keygen --key .stele/lab-key.json'],
  },
  {
    name: 'revoke',
    args: '',
    files: 'none',
    summary: 'Publicly revoke your signatures after a given round',
    description: [
      'Publishes, permanently, that signatures by your account confirmed after the',
      'given round must be treated as revoked, e.g. if your key may have leaked.',
      'Verifiers then report them as REVOKED. Earlier signatures stay valid.',
      'Asks you to type "revoke" to confirm. Cannot be undone.',
    ],
    options: [
      { flag: '--after <round|now>', name: 'after', type: 'string', help: 'Revoke signatures confirmed after this round ("now" = the current round).' },
      YES_OPTION,
      KEY_OPTION,
      ACCOUNT_OPTION,
      MAX_FEE_OPTION,
      ...NETWORK_OPTIONS.slice(0, 3),
    ],
    examples: ['stele revoke --after now', 'stele revoke --after 69831000'],
  },
  {
    name: 'link',
    args: '<identity>',
    files: 'one',
    noun: 'an identity (orcid:…, dns:… or web:…)',
    summary: 'Declare that your account belongs to an ORCID iD or domain',
    description: [
      'Publishes, permanently, an on-chain declaration signed with your Falcon key that',
      'this account belongs to the identity. Then shows what to add on the other side',
      '(your ORCID record, a DNS TXT record, or a /.well-known/stele.json file).',
      'Verifiers show the identity as confirmed only when BOTH sides agree, so nobody',
      'can attach your signatures to their ORCID, or claim an ORCID that is not theirs.',
    ],
    options: [YES_OPTION, KEY_OPTION, ACCOUNT_OPTION, MAX_FEE_OPTION, ...NETWORK_OPTIONS.slice(0, 3)],
    examples: ['stele link orcid:0000-0002-1825-0097', 'stele link dns:lab.example.org', 'stele link web:example.org'],
  },
  {
    name: 'unlink',
    args: '<identity>',
    files: 'one',
    noun: 'an identity (orcid:…, dns:… or web:…)',
    summary: 'Withdraw a declared identity',
    description: [
      'Publishes an on-chain declaration that this account no longer claims the',
      'identity. Verifiers stop showing it. Earlier signatures are not affected.',
    ],
    options: [YES_OPTION, KEY_OPTION, ACCOUNT_OPTION, MAX_FEE_OPTION, ...NETWORK_OPTIONS.slice(0, 3)],
    examples: ['stele unlink dns:old-lab.example.org'],
  },
  {
    name: 'identity',
    args: '[address]',
    files: 'optional',
    noun: 'an address',
    summary: 'Show the identities an account declares, and whether they are confirmed',
    description: [
      'Looks up the identity declarations of an address (default: your key’s address',
      'or --account) and checks each one against its source. Read-only.',
    ],
    options: [KEY_OPTION, ACCOUNT_OPTION, ...NETWORK_OPTIONS],
    examples: ['stele identity', 'stele identity ABCD…XYZ --network mainnet'],
  },
];

export const GLOBAL_OPTIONS: OptionDef[] = [
  { flag: '-h, --help', name: 'help', short: 'h', type: 'boolean', help: 'Show help.' },
  { flag: '-v, --version', name: 'version', short: 'v', type: 'boolean', help: 'Show the version.' },
];

export function findCommand(name: string | undefined): CommandDef | undefined {
  return COMMANDS.find((c) => c.name === name);
}

/** parseArgs option config for a command (plus global options). */
export function parseConfig(cmd: CommandDef | undefined): Record<string, { type: 'string' | 'boolean'; multiple?: boolean; short?: string }> {
  const out: Record<string, { type: 'string' | 'boolean'; multiple?: boolean; short?: string }> = {};
  for (const o of [...(cmd?.options ?? []), ...GLOBAL_OPTIONS]) {
    out[o.name] = { type: o.type, ...(o.multiple ? { multiple: true } : {}), ...(o.short ? { short: o.short } : {}) };
  }
  return out;
}

const LINE = 80;

/** Wrap `text` to fit after a `indent`-wide first column. */
function wrapText(text: string, indent: number): string[] {
  const width = Math.max(30, LINE - indent);
  const out: string[] = [];
  let cur = '';
  for (const w of text.split(' ')) {
    if (cur && cur.length + 1 + w.length > width) {
      out.push(cur);
      cur = w;
    } else cur = cur ? `${cur} ${w}` : w;
  }
  if (cur) out.push(cur);
  return out;
}

function optionLines(s: Style, opts: OptionDef[]): string[] {
  const width = Math.max(...opts.map((o) => o.flag.length)) + 2;
  const pad = ' '.repeat(width + 2);
  return opts.flatMap((o) => {
    const [first = '', ...more] = wrapText(o.help, width + 2);
    const lines = [`  ${s.cyan(o.flag.padEnd(width))}${first}`, ...more.map((l) => pad + l)];
    if (o.env) lines.push(pad + s.dim(`env ${o.env}`));
    return lines;
  });
}

export function mainHelp(s: Style, version: string): string {
  const label = (c: CommandDef) => `${c.name} ${c.args}`.trim();
  const width = Math.max('help [command]'.length, ...COMMANDS.map((c) => label(c).length)) + 2;
  return [
    `${s.bold('stele')} ${s.dim(version)} — post-quantum signing and timestamping of files on Algorand`,
    s.dim('Works on Algorand Mainnet and Testnet (default: Testnet; choose with --network).'),
    '',
    s.bold('Usage'),
    `  stele ${s.cyan('<command>')} [options]`,
    '',
    s.bold('Commands'),
    ...COMMANDS.map((c) => `  ${s.cyan(label(c).padEnd(width))}${c.summary}`),
    `  ${s.cyan('help [command]'.padEnd(width))}Show help for a command`,
    '',
    s.bold('Options'),
    ...optionLines(s, GLOBAL_OPTIONS),
    '',
    `Run ${s.cyan('stele help <command>')} for the options of each command.`,
    s.dim('Exit codes: 0 ok/valid · 1 invalid · 2 error · 3 needs a key, funding or setup · 4 revoked.'),
  ].join('\n');
}

export function commandHelp(s: Style, cmd: CommandDef): string {
  const lines = [
    `${s.bold(`stele ${cmd.name}`)} — ${cmd.summary}`,
    '',
    s.bold('Usage'),
    `  stele ${`${cmd.name} ${cmd.args}`.trim()} [options]`,
    '',
    ...cmd.description.map((l) => `  ${l}`),
    '',
    s.bold('Options'),
    ...optionLines(s, [...cmd.options, GLOBAL_OPTIONS[0]!]),
    '',
    s.bold('Examples'),
    ...cmd.examples.map((e) => `  ${s.dim('$')} ${e}`),
  ];
  if (cmd.name === 'sign') {
    lines.push(
      '',
      s.dim('The key file is encrypted; its passphrase is asked for without echo.'),
      s.dim('For scripts, STELE_PASSPHRASE can supply it (less safe: environments can leak).'),
    );
  }
  return lines.join('\n');
}
