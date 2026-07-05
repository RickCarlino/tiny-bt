export type CliOptions = {
  torrentPath: string;
  outputDir: string;
  peers: number;
  port: number;
  help: boolean;
};

/** Returns the next argument as the value for a CLI option. */
function optionValue(args: string[], index: number, option: string): string {
  const value = args[index];

  if (!value) {
    throw new Error(`missing value for ${option}`);
  }

  return value;
}

/** Parses a positive integer CLI option. */
function positiveIntegerOption(value: string): number {
  const number = Number(value);

  if (!Number.isInteger(number) || number <= 0) {
    throw new Error(`expected a positive integer, got ${value}`);
  }

  return number;
}

/** Parses CLI arguments into download options. */
export function parseCliArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    torrentPath: "ubuntu.torrent",
    outputDir: "downloads",
    peers: 8,
    port: 6881,
    help: false
  };
  let torrentPathSet = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    switch (arg) {
      case "--help":
      case "-h":
        options.help = true;
        break;
      case "--out":
        options.outputDir = optionValue(args, ++index, "--out");
        break;
      case "--peers":
        options.peers = positiveIntegerOption(optionValue(args, ++index, "--peers"));
        break;
      case "--port":
        options.port = positiveIntegerOption(optionValue(args, ++index, "--port"));
        break;
      default:
        if (arg.startsWith("-")) {
          throw new Error(`unknown argument ${arg}`);
        }

        if (torrentPathSet) {
          throw new Error(`unknown argument ${arg}`);
        }

        options.torrentPath = arg;
        torrentPathSet = true;
        break;
    }
  }

  return options;
}

/** Prints CLI usage information. */
export function printHelp(): void {
  console.log(`tiny-bt

Usage:
  bun run src/09-main.ts [torrent] [--out downloads] [--peers 8] [--port 6881]

Defaults:
  torrent  ubuntu.torrent
  out      downloads
  peers    8
  port     6881`);
}
