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

export function WikiSettingsSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly enabled: boolean;
  readonly schedule: WikiSchedule;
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
  const [pending, setPending] = useState<"enabled" | "schedule" | null>(null);
  const [enabledValue, setEnabledValue] = useState(props.enabled);
  const [scheduleValue, setScheduleValue] = useState<WikiSchedule>(props.schedule);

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
      input: { projectId: props.projectId, schedule: next ? "daily" : "off" },
    });
    setPending(null);
    if (result._tag === "Success") {
      setScheduleValue(result.value.schedule);
      props.onChanged();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Couldn't change the wiki schedule.`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    );
  };

  return (
    <Sheet title={gt`Wiki settings`} onClose={props.onClose} dismissDisabled={pending !== null}>
      <View className="gap-4 px-4 pt-4">
        <ListSection>
          <ListToggleRow
            icon="brain"
            label={gt`Wiki`}
            description={gt`KCode compiles a cited wiki from this project's memory and Artifacts when you ask, or once a day when Compile daily is on. Nothing changes until you review it.`}
            value={enabledValue}
            disabled={!props.canSetEnabled || pending !== null}
            onValueChange={(next) => void changeEnabled(next)}
          />
          <ListToggleRow
            icon="calendar.badge.clock"
            label={gt`Compile daily`}
            description={gt`Once a day KCode compiles new memory and Artifacts into proposed wiki changes and waits for your review. Uses model calls.`}
            value={scheduleValue === "daily"}
            disabled={!props.canSetSchedule || !enabledValue || pending !== null}
            onValueChange={(next) => void changeSchedule(next)}
          />
        </ListSection>
      </View>
    </Sheet>
  );
}
