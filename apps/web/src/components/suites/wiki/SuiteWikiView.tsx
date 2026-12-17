import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { EnvironmentId, SuiteId } from "@kcode/contracts";
import { T } from "gt-react";
import { useNavigate } from "@tanstack/react-router";

import {
  useSuite,
  useSuiteEnvironmentUnreachable,
  useSuiteSnapshotReceived,
} from "../../../state/suites";
import { WikiView } from "../../knowledge/wiki/WikiView";
import { Button } from "../../ui/button";
import { SidebarInset } from "../../ui/sidebar";
import { Skeleton } from "../../ui/skeleton";
import { SuiteHeader } from "../SuiteHeader";
import { useSuiteWikiSource } from "./useSuiteWikiSource";

export function SuiteWikiView({
  environmentId,
  suiteId,
  slug,
  runId,
}: {
  readonly environmentId: EnvironmentId;
  readonly suiteId: SuiteId;
  readonly slug: string | null;
  readonly runId: string | null;
}) {
  const suite = useSuite(environmentId, suiteId);
  const snapshotReceived = useSuiteSnapshotReceived(environmentId);
  const environmentUnreachable = useSuiteEnvironmentUnreachable(environmentId);

  if (suite === null) {
    const missing = snapshotReceived || environmentUnreachable;
    return (
      <SidebarInset className="h-dvh min-h-0 overflow-hidden">
        {missing ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-foreground text-sm">
              <T>This Suite does not exist.</T>
            </p>
            <BackToChats />
          </div>
        ) : (
          <div className="flex flex-col gap-3 p-6" aria-busy>
            <Skeleton className="h-5 w-48" />
            <Skeleton className="h-3 w-72" />
          </div>
        )}
      </SidebarInset>
    );
  }

  return <SuiteWikiContent environmentId={environmentId} suite={suite} slug={slug} runId={runId} />;
}

function BackToChats() {
  const navigate = useNavigate();
  return (
    <Button variant="outline" onClick={() => void navigate({ to: "/" })}>
      <T>Back to chats</T>
    </Button>
  );
}

function SuiteWikiContent({
  environmentId,
  suite,
  slug,
  runId,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
  readonly slug: string | null;
  readonly runId: string | null;
}) {
  const source = useSuiteWikiSource(environmentId, suite);
  return (
    <WikiView
      source={source}
      slug={slug}
      runId={runId}
      header={<SuiteHeader environmentId={environmentId} suite={suite} detailsOpen={false} />}
    />
  );
}
