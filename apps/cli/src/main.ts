import { keep, KEEP_COMMANDS, KEEP_USAGE } from "./keep.js";

const HELP = `\
twincut brings a lost Virtax machine back from an old point, up to the last byte, behind the
connections its clients keep open.

${KEEP_USAGE}
To begin, build the gate and keep a machine that listens on port 6379. Clients then connect to the
address that keep prints:

  pnpm gate
  pnpm twincut keep redis --port 6379
`;

async function main([command, ...rest]: string[]): Promise<number> {
  if (!command || command === "help" || [command, ...rest].some((word) => word === "--help" || word === "-h")) {
    console.log(HELP);
    return 0;
  }
  if (!KEEP_COMMANDS.has(command)) {
    console.error(`twincut has no command ${command}\n\n${KEEP_USAGE}`);
    return 2;
  }
  return keep(command, rest);
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(3);
  },
);
