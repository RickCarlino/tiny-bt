import { downloadTorrent } from "./07-download";
import { parseCliArgs, printHelp } from "./08-cli";
import { readTorrent } from "./03-torrent";

try {
  const options = parseCliArgs(Bun.argv.slice(2));

  if (options.help) {
    printHelp();
    process.exit(0);
  }

  const torrent = await readTorrent(options.torrentPath);
  const path = await downloadTorrent(torrent, {
    outputDir: options.outputDir,
    port: options.port,
    maxPeers: options.peers
  });
  console.log(`saved ${path}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
