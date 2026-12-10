import { T, useGT } from "gt-react";
import { HomeIcon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "../../env";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { HomeMaestro } from "./HomeMaestro";
import { HomeRecentThreads } from "./HomeRecentThreads";
import { HomeWiki } from "./HomeWiki";

export function HomePage() {
  const gt = useGT();
  const [focused, setFocused] = useState(false);
  const [hour] = useState(() => new Date().getHours());

  const greeting = hour < 12 ? gt`Good morning` : hour < 18 ? gt`Good afternoon` : gt`Good evening`;

  const toggleFocus = () => setFocused((current) => !current);

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt({ context: "the home screen" })`Home`)}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <WorkspacePageHeader electron={isElectron}>
        <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <HomeIcon aria-hidden className="size-4 text-muted-foreground" />
          <T>Home</T>
        </span>
      </WorkspacePageHeader>
      {focused ? (
        <div className="flex min-h-0 flex-1 flex-col px-4 pb-4 sm:px-6">
          <div className="mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col">
            <HomeMaestro focused={focused} onToggleFocus={toggleFocus} />
          </div>
        </div>
      ) : (
        <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-10 px-4 pb-16 sm:px-6">
            <h1 className="mt-10 mb-6 text-center text-2xl font-semibold tracking-tight">
              {greeting}
            </h1>
            <HomeMaestro focused={focused} onToggleFocus={toggleFocus} />
            <HomeRecentThreads />
            <HomeWiki />
          </div>
        </div>
      )}
    </SidebarInset>
  );
}
