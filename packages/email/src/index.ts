export {
  code,
  escapeHtml,
  link,
  renderEmailCard,
  strong,
  type EmailCardInput,
  type RenderedEmail,
} from "./card.ts";

export { renderFeedbackEmail } from "./feedback.ts";

export { renderDeadLetterAlertEmail } from "./dead-letter-alert.ts";

export { renderHealthAlertEmail } from "./health-alert.ts";

export {
  githubMinutesFix,
  isUnreadReason,
  renderWorkspaceProblemEmail,
  UNREAD_REASONS,
  type UnhealthyMachineProblem,
  type UnreadGitHubMinutes,
  type WorkspaceProblem,
  type WorkspaceProblemEmailInput,
} from "./workspace-problem.ts";

export { renderMachineConnectedEmail } from "./machine-connected.ts";

export { renderMachineTakenOverEmail, type ConnectionPlace } from "./machine-taken-over.ts";

export { renderPriceCheckEmail } from "./price-check.ts";

export { renderWelcomeEmail } from "./welcome.ts";

export {
  renderWeeklyDigestEmail,
  type DigestAllowance,
  type DigestChange,
  type DigestLimit,
  type DigestProvider,
  type WeeklyDigestInput,
} from "./weekly-digest.ts";
