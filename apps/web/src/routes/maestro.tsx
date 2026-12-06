import { createFileRoute } from "@tanstack/react-router";
import { T } from "gt-react";
import { useEffect, useState } from "react";

import { MaestroPanel } from "../components/maestro/MaestroPanel";
import { postMaestroWindowMessage } from "../components/maestro/maestroWindow";
import { useMaestroEnvironment } from "../components/maestro/useMaestroEnvironment";

export const Route = createFileRoute("/maestro")({
  component: MaestroWindowPage,
});

/**
 * The popped-out Maestro: the same panel, without a shell. It borrows the
 * main window's connection and store, and tells the dock when it comes and goes.
 */
function MaestroWindowPage() {
  const { environmentId, environmentOptions, setActiveEnvironmentId } = useMaestroEnvironment();
  const [viewport] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- tells the dock this window is open, and that it closed when the page goes away
  useEffect(() => {
    document.title = "Maestro";
    postMaestroWindowMessage({ type: "opened" });
    const handlePageHide = () => postMaestroWindowMessage({ type: "closed" });
    window.addEventListener("pagehide", handlePageHide);
    return () => {
      window.removeEventListener("pagehide", handlePageHide);
      postMaestroWindowMessage({ type: "closed" });
    };
  }, []);

  if (environmentId === null) {
    return (
      <main className="flex h-dvh w-full items-center justify-center bg-background p-6">
        <p className="text-muted-foreground text-xs">
          <T>Getting ready…</T>
        </p>
      </main>
    );
  }

  return (
    <MaestroPanel
      environmentId={environmentId}
      environments={environmentOptions}
      viewportWidth={viewport.width}
      viewportHeight={viewport.height}
      presentation="window"
      onEnvironmentChange={setActiveEnvironmentId}
    />
  );
}
