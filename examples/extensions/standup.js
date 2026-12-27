// Adds a /standup command: summarises what you did in this repo recently.
// Usage: /standup          (last 24 hours)
//        /standup 3 days   (any git time range)
// Install: copy this file to ~/.diy-agent/extensions/

export default function (api) {
  api.registerCommand({
    name: "standup",
    description: "Summarise your recent git work for a standup: /standup [time range]",
    run(args, ctx) {
      const since = args.trim() || "24 hours";
      ctx.print(`Preparing your standup for the last ${since}…`);
      ctx.send(
        `Write my standup update. Run \`git log --since="${since} ago" --author="$(git config user.name)" --stat\` ` +
          `and \`git status --short\`. Then give three short sections: Yesterday (what I finished), ` +
          `Today (what's in progress, based on uncommitted changes), and Blockers (only if something looks stuck). ` +
          `Keep it under 10 bullets, in plain words, no commit hashes.`,
      );
    },
  });
}
