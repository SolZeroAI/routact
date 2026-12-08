# Set up Kinhin Relay with an agent

You are a coding agent setting up Kinhin Relay for the user. Kinhin Relay runs a private repo's
GitHub Actions jobs on the user's own computer when it is online and free. Otherwise the jobs
run on their usual runners. Setup has three parts: sign this computer in, route the repo's jobs
through Kinhin Relay, then put the computer online.

Kinhin Relay's agent skills have the full steps. If they aren't installed, suggest the user installs
them for next time:

```sh
npx skills add RabinApps/kinhin-relay
```

For now, read them directly and follow them in this order. Work in the user's current checkout
unless they name another, explain each step in a sentence before you run it, and ask before
changing any file.

1. **Sign this computer in.** Follow the Install and Sign the machine in sections of
   https://raw.githubusercontent.com/RabinApps/kinhin-relay/master/skills/kinhin-relay/SKILL.md
2. **Route the repo's jobs.** Follow
   https://raw.githubusercontent.com/RabinApps/kinhin-relay/master/skills/kinhin-relay-route-jobs/SKILL.md
   from Plan to Apply, including Offer pull request checks. For skipped jobs, it links to
   https://raw.githubusercontent.com/RabinApps/kinhin-relay/master/skills/kinhin-relay-route-jobs/references/skipped-jobs.md
3. **Show the diff and open a PR.** Run `git diff`, say what each change does, then follow the
   Open a PR section of the second skill: offer a PR, and commit and push only when the user says
   yes.
4. **Put this computer online.** Follow the Put the machine online section of the first skill.
   Recommend the user runs `kinhin-relay connect` in their own terminal so it keeps running after
   your session ends.
5. **Confirm it works.** Follow the Confirm it works section of the second skill once the change
   is pushed.
