import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Example prompts (prompts/list), which clients show as ready-made questions, such as slash
// commands in Claude Code. Each is one user message that names the tools that answer it, so it
// works even where the skills aren't loaded. Prompt arguments are always strings.

const optional = (description: string) => z.string().optional().describe(description);

const runArg = optional("A run's GitHub URL. Leave empty for the latest run.");

const ask = (text: string) => ({
  messages: [{ role: "user" as const, content: { type: "text" as const, text } }],
});

// The run a prompt is about, or the latest one. Tools take a run's ids, which list_runs has.
const whichRun = (run: string | undefined, result = "") =>
  `${run ? `the run at ${run}` : `my latest${result} run`} (find its ids with list_runs)`;

export function registerPrompts(server: McpServer) {
  server.registerPrompt(
    "ci_status",
    {
      title: "Check on my CI",
      description: "Are runners online, what's running now, and does anything need attention?",
    },
    () =>
      ask(
        "Check on my CI. Are my runners online, and what are they running right now (list_runners)? Did anything fail to route or get retried recently (list_activity)? Keep it short, and only call out what needs me.",
      ),
  );

  server.registerPrompt(
    "explain_route",
    {
      title: "Why did a run go where it did?",
      description: "Explains which runner each job of a run used, and why.",
      argsSchema: z.object({ run: runArg }),
    },
    ({ run }) =>
      ask(
        `Explain where each job of ${whichRun(run)} ran and why (get_run_jobs, then list_activity for the Router's reasons). If a job skipped my own runners, say what would have let it use them.`,
      ),
  );

  server.registerPrompt(
    "explain_failure",
    {
      title: "Why did a run fail?",
      description: "Reads the failed jobs' logs and sums up what broke.",
      argsSchema: z.object({ run: runArg }),
    },
    ({ run }) =>
      ask(
        `Why did ${whichRun(run, " failed")} fail? Read the failed jobs with get_run_failures and tell me what broke and whether it looks like a flake, my code or the runner.`,
      ),
  );

  server.registerPrompt(
    "ci_costs",
    {
      title: "Where do my CI minutes go?",
      description: "Minutes and cost by workflow, and what would cut them.",
      argsSchema: z.object({
        days: optional("How many days to look back. Leave empty for the last 30."),
      }),
    },
    ({ days }) =>
      ask(
        `Where did my CI minutes and money go in the last ${days || "30"} days? Use get_usage for the totals and get_breakdown by workflow for the biggest costs, then suggest the two or three changes that would save the most.`,
      ),
  );

  server.registerPrompt(
    "speed_up_ci",
    {
      title: "What's making CI slow?",
      description: "Finds the slowest jobs and what would speed them up.",
    },
    () =>
      ask(
        "What's making my CI slow? Start with get_signals, then compare how long the slowest jobs take on each runner with get_job_times. Suggest fixes, most impact first.",
      ),
  );

  server.registerPrompt(
    "route_workflows",
    {
      title: "Which workflows aren't routed yet?",
      description: "Lists workflows that still run only on GitHub's runners.",
    },
    () =>
      ask(
        "Which of my workflows aren't routed through Kinhin Relay yet (list_workflows)? List them busiest first, and tell me how to route the top ones.",
      ),
  );
}
