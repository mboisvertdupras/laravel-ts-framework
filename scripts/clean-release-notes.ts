// Cleans the output of GitHub's generate-notes API the way laravel/framework's release workflow does:
// drops the "What's Changed" line and everything from "New Contributors" or "Full Changelog" onward,
// and strips a leading "#" from bullets so PR numbers in titles do not render as headings.
// Usage: bun run scripts/clean-release-notes.ts < notes.md > cleaned.md
const lines = (await Bun.stdin.text()).split("\n");

const cut = lines.findIndex((line) => /New Contributors|Full Changelog/.test(line));
const kept = cut === -1 ? lines : lines.slice(0, cut);

const cleaned = kept
  .filter((line) => !line.includes("What's Changed"))
  .map((line) => line.replace(/^(\* )#+\s*/, "$1"))
  .join("\n")
  .trim();

console.log(cleaned);
