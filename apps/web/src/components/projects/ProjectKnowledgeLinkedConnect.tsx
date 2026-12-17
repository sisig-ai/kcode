import { T, useGT } from "gt-react";

import { cn } from "~/lib/utils";
import type {
  AddEnvironmentPrefill,
  LinkedEnvironmentConnectState,
} from "../../state/linkedThreadView";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

export function LinkedEnvironmentConnectNotice({
  label,
  state,
  onEnterCode,
  className,
}: {
  readonly label: string;
  readonly state: LinkedEnvironmentConnectState;
  readonly onEnterCode: (prefill: AddEnvironmentPrefill) => void;
  readonly className?: string;
}) {
  const gt = useGT();
  if (state.phase === "idle") return null;
  if (state.phase === "connecting") {
    return (
      <p className={cn("flex items-center gap-2 text-muted-foreground text-xs", className)}>
        <Spinner size="sm" />
        <span>{gt`Connecting to ${{ label }}…`}</span>
      </p>
    );
  }
  if (state.phase === "unreachable") {
    return (
      <p role="alert" className={cn("text-muted-foreground text-xs", className)}>
        {gt`${{ label: state.label }} is not reachable from this device. Join a network it is on, such as its Tailscale network, and try again.`}
      </p>
    );
  }
  if (state.phase !== "manual") return null;
  const prefill = state.prefill;
  return (
    <div className={cn("flex flex-col items-start gap-1 text-xs text-muted-foreground", className)}>
      <p>
        {gt`${{ label: prefill.label }} needs a pairing code. Create one on it, then add it to this device as an environment.`}
      </p>
      <Button size="micro" variant="outline" onClick={() => onEnterCode(prefill)}>
        <T>Enter code</T>
      </Button>
    </div>
  );
}
