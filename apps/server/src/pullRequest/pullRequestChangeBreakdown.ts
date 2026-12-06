import type { PullRequestChangeBreakdown } from "@kcode/contracts";
import { summarizeChangedFiles } from "@kcode/shared/changedFileKind";
import type { ProviderFileStats } from "@kcode/source-control-core/server/PullRequestProvider";

export function toChangeBreakdown(stats: ProviderFileStats): PullRequestChangeBreakdown {
  if (stats.truncated) return null;
  return summarizeChangedFiles(stats.files);
}
