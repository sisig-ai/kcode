import { T } from "gt-react";
import { useEffect } from "react";

import { useMaestroStore } from "../../maestroStore";
import { MaestroPanel } from "../maestro/MaestroPanel";
import { useMaestroEnvironment } from "../maestro/useMaestroEnvironment";
import { cn } from "../../lib/utils";

export function HomeMaestro({
  focused,
  onToggleFocus,
}: {
  readonly focused: boolean;
  readonly onToggleFocus: () => void;
}) {
  const { environmentId, environmentOptions, setActiveEnvironmentId } = useMaestroEnvironment();
  const setHomeEmbedded = useMaestroStore((state) => state.setHomeEmbedded);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- marks Home as embedding Maestro for the dock while the panel is mounted
  useEffect(() => {
    if (environmentId === null) return;
    setHomeEmbedded(true);
    return () => setHomeEmbedded(false);
  }, [environmentId, setHomeEmbedded]);

  const cardClassName = cn(
    "overflow-hidden rounded-xl border border-border bg-card",
    focused ? "flex min-h-0 flex-1 flex-col" : "h-[min(60dvh,36rem)]",
  );

  if (environmentId === null) {
    return (
      <div className={cn(cardClassName, "flex items-center justify-center p-6")}>
        <p className="text-sm text-muted-foreground">
          <T>Connect an environment to talk to Maestro.</T>
        </p>
      </div>
    );
  }

  return (
    <div className={cardClassName}>
      <MaestroPanel
        presentation="embedded"
        environmentId={environmentId}
        environments={environmentOptions}
        onEnvironmentChange={setActiveEnvironmentId}
        focused={focused}
        onToggleFocus={onToggleFocus}
      />
    </div>
  );
}
