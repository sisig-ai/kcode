import { scopeThreadRef } from "@kcode/client-runtime/environment";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@kcode/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useQuietThreadProjection } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { activeBackgroundCheckRun } from "./suiteBackgroundCheck";

/** The Suite's running background check, with the one action that ends only this check. */
export function SuiteBackgroundCheckControl({
  environmentId,
  suite,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
}) {
  const gt = useGT();
  const m = useMessages();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const interruptTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const [stopping, setStopping] = useState(false);
  const runs = useQuietThreadProjection(scopeThreadRef(environmentId, suite.coordinatorThreadId))
    ?.projection.runs;
  const run = runs === undefined ? null : activeBackgroundCheckRun(runs);
  if (run === null) return null;

  const stop = async () => {
    setStopping(true);
    const result = await interruptTurn({
      environmentId,
      input: { threadId: suite.coordinatorThreadId, runId: run.id, holdQueue: false },
    });
    setStopping(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: gt`Could not stop the background check`,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    });
  };

  return (
    <div
      className="flex shrink-0 items-center gap-1 text-muted-foreground text-xs"
      data-suite-background-check
    >
      <Spinner size="xs" tone="muted" />
      <span className="whitespace-nowrap">
        <T>Checking…</T>
      </span>
      <Button
        variant="ghost"
        size="xs"
        disabled={!canOperate || stopping}
        aria-label={gt`Stop background check`}
        onClick={() => void stop()}
      >
        <T>Stop</T>
      </Button>
    </div>
  );
}
