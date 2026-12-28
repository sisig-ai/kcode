import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, WikiSchedule } from "@kcode/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Sheet } from "../../components/ui/Sheet";
import { projectKnowledgeCommands } from "../../state/projectKnowledge";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  autoApplyToggleState,
  wikiAutoApplyAfterChange,
  wikiScheduleAfterChange,
  wikiScheduleInput,
} from "./projectWiki";

export function WikiSettingsSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly enabled: boolean;
  readonly schedule: WikiSchedule;
  readonly autoApply: boolean;
  readonly canSetEnabled: boolean;
  readonly canSetSchedule: boolean;
  readonly onClose: () => void;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const setEnabled = useAtomCommand(projectKnowledgeCommands.wikiSetEnabled, {
    reportFailure: false,
  });
  const setSchedule = useAtomCommand(projectKnowledgeCommands.wikiSetSchedule, {
    reportFailure: false,
  });
  const [pending, setPending] = useState<"enabled" | "schedule" | "autoApply" | null>(null);
  const [enabledValue, setEnabledValue] = useState(props.enabled);
  const [scheduleValue, setScheduleValue] = useState<WikiSchedule>(props.schedule);
  const [autoApplyValue, setAutoApplyValue] = useState(props.autoApply);

  const changeEnabled = async (next: boolean) => {
    if (pending !== null) return;
    setPending("enabled");
    const result = await setEnabled({
      environmentId: props.environmentId,
      input: { projectId: props.projectId, enabled: next },
    });
    setPending(null);
    if (result._tag === "Success") {
      setEnabledValue(result.value.enabled);
      props.onChanged();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      next ? gt`Couldn't turn on the wiki.` : gt`Couldn't turn off the wiki.`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    );
  };

  const changeSchedule = async (next: boolean) => {
    if (pending !== null) return;
    setPending("schedule");
    const result = await setSchedule({
      environmentId: props.environmentId,
      input: wikiScheduleInput(props.projectId, next ? "daily" : "off"),
    });
    setPending(null);
    if (result._tag === "Success") {
      const state = wikiScheduleAfterChange(result.value);
      setScheduleValue(state.schedule);
      setAutoApplyValue(state.autoApply);
      props.onChanged();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Couldn't change the wiki schedule.`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    );
  };

  const changeAutoApply = async (next: boolean) => {
    if (pending !== null) return;
    setPending("autoApply");
    const result = await setSchedule({
      environmentId: props.environmentId,
      input: wikiScheduleInput(props.projectId, scheduleValue, next),
    });
    setPending(null);
    if (result._tag === "Success") {
      const state = wikiAutoApplyAfterChange(result.value);
      setScheduleValue(state.schedule);
      setAutoApplyValue(state.autoApply);
      props.onChanged();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Couldn't change the wiki schedule.`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    );
  };

  const autoApply = autoApplyToggleState({
    schedule: scheduleValue,
    autoApply: autoApplyValue,
    canSetSchedule: props.canSetSchedule,
    enabled: enabledValue,
    pending: pending !== null,
  });

  return (
    <Sheet title={gt`Wiki settings`} onClose={props.onClose} dismissDisabled={pending !== null}>
      <View className="gap-4 px-4 pt-4">
        <ListSection>
          <ListToggleRow
            icon="brain"
            label={gt`Wiki`}
            description={gt`KCode compiles a cited wiki from this project's memory and Artifacts when you ask, or once a day when Compile daily is on. Apply automatically is independent of Compile daily: it applies verified pages on every build, including Synthesize now, and skips what cannot apply safely instead of queueing it for review.`}
            value={enabledValue}
            disabled={!props.canSetEnabled || pending !== null}
            onValueChange={(next) => void changeEnabled(next)}
          />
          <ListToggleRow
            icon="calendar.badge.clock"
            label={gt`Compile daily`}
            description={
              autoApply.value
                ? gt`Once a day KCode compiles new memory and Artifacts into wiki changes and applies the pages that pass every check. Uses model calls.`
                : gt`Once a day KCode compiles new memory and Artifacts into proposed wiki changes and waits for your review. Uses model calls.`
            }
            value={scheduleValue === "daily"}
            disabled={!props.canSetSchedule || !enabledValue || pending !== null}
            onValueChange={(next) => void changeSchedule(next)}
          />
          <ListToggleRow
            icon="bolt.circle"
            label={gt`Apply automatically`}
            description={gt`Every build applies verified pages automatically, including Synthesize now. Secrets are stripped, quotes checked, and your decisions and conflict blocks kept. A page that cannot apply safely is skipped, not queued for review. You can undo a run until a later change touches its pages.`}
            value={autoApply.value}
            disabled={autoApply.disabled}
            onValueChange={(next) => void changeAutoApply(next)}
          />
        </ListSection>
      </View>
    </Sheet>
  );
}
