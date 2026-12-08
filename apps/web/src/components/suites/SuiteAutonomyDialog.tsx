import { scopeThreadRef } from "@kcode/client-runtime/environment";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import { squashAtomCommandFailure } from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import {
  SUITE_BACKGROUND_DAILY_LIMIT_MAX,
  type EnvironmentId,
  type SuiteAttentionPatch,
  type SuiteAutonomyPatch,
} from "@kcode/contracts";
import { pickModelSelection } from "@kcode/shared/model";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, XIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { useQuietThreadShell } from "../../state/entities";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { useMaestroProviderCatalog } from "../maestro/useMaestroProviderCatalog";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";

const DEFAULT_QUIET_HOURS_START = "22:00";
const DEFAULT_QUIET_HOURS_END = "07:00";
const CLOCK_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

function isClockTime(value: string): boolean {
  return CLOCK_TIME_PATTERN.test(value);
}

function clientTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function Section({ title, children }: { readonly title: ReactNode; readonly children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3 border-border/60 border-t pt-4 first:border-t-0 first:pt-0">
      <h3 className="font-medium text-foreground text-sm">{title}</h3>
      {children}
    </section>
  );
}

function SwitchRow({
  label,
  description,
  checked,
  disabled,
  onCheckedChange,
}: {
  readonly label: ReactNode;
  readonly description?: ReactNode;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
}) {
  const labelId = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span id={labelId} className="text-foreground text-sm">
          {label}
        </span>
        {description === undefined ? null : (
          <span className="text-muted-foreground text-xs">{description}</span>
        )}
      </div>
      <Switch
        checked={checked}
        disabled={disabled}
        aria-labelledby={labelId}
        onCheckedChange={(next) => onCheckedChange(Boolean(next))}
      />
    </div>
  );
}

export function SuiteAutonomyDialog({
  environmentId,
  suite,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const updateSuite = useAtomCommand(suiteCommands.updateSuite, { reportFailure: false });
  const canUpdate = useAtomValue(suiteCommands.updateSuite.permissionAtom(environmentId));
  // A Suite from an older server may not carry autonomy or attention yet.
  const autonomy = suite.autonomy;
  const attention = suite.attention;
  const quietHours = autonomy.quietHours;

  // Time inputs keep what the user is typing until it is a complete clock time, then commit.
  const [draftStart, setDraftStart] = useState<string | null>(null);
  const [draftEnd, setDraftEnd] = useState<string | null>(null);
  // Steps write straight through, so the field only holds a value that is not saved yet.
  const [draftLimit, setDraftLimit] = useState<number | null>(null);

  const save = async (
    patch: { readonly autonomy?: SuiteAutonomyPatch; readonly attention?: SuiteAttentionPatch },
    failureTitle: string,
  ) => {
    const result = await updateSuite({
      environmentId,
      input: { suiteId: suite.id, ...patch },
    });
    if (result._tag === "Success") return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: failureTitle,
      description: thrownErrorMessage(error, m) ?? gt`Try again in a moment.`,
    });
  };

  const saveAutonomy = (patch: SuiteAutonomyPatch) =>
    void save({ autonomy: patch }, gt`Couldn't save this Suite's autonomy.`);

  const saveAttention = (patch: SuiteAttentionPatch) =>
    void save({ attention: patch }, gt`Couldn't save what this Suite tells you about.`);

  const quietHoursTimeZone = clientTimeZone();

  // Both edges save together and the drafts stay, so a second edit before the snapshot catches up
  // never sends the other edge's old value.
  const commitQuietHours = () => {
    if (quietHours === null) return;
    const start = draftStart !== null && isClockTime(draftStart) ? draftStart : quietHours.start;
    const end = draftEnd !== null && isClockTime(draftEnd) ? draftEnd : quietHours.end;
    if (start === quietHours.start && end === quietHours.end) return;
    saveAutonomy({ quietHours: { ...quietHours, start, end } });
  };

  const dailyLimit = draftLimit ?? autonomy.dailyLimit;

  const backgroundSelection = autonomy.backgroundModelSelection;
  const catalog = useMaestroProviderCatalog(environmentId);
  // The server ignores a background model from another provider, so only the chat's own is offered.
  const chatShell = useQuietThreadShell(scopeThreadRef(environmentId, suite.coordinatorThreadId));
  const chatInstanceId = chatShell?.providerInstanceId ?? null;
  const chatEntry =
    chatInstanceId === null
      ? null
      : (catalog.entries.find((entry) => entry.instanceId === chatInstanceId) ?? null);
  const instanceEntries = chatEntry === null ? catalog.entries : [chatEntry];
  const shownSelection =
    chatEntry === null
      ? (backgroundSelection ?? catalog.defaultSelection)
      : backgroundSelection?.instanceId === chatEntry.instanceId
        ? backgroundSelection
        : (chatShell?.modelSelection ?? null);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Autonomy</T>
          </DialogTitle>
          <DialogDescription>
            <T>What this Suite does on its own, and what it tells you about.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <Section title={<T>Background work</T>}>
            <SwitchRow
              label={<T>Work in the background</T>}
              description={<T>The Suite starts its own turns between your messages.</T>}
              checked={autonomy.enabled}
              disabled={!canUpdate}
              onCheckedChange={(enabled) => saveAutonomy({ enabled })}
            />
            <SwitchRow
              label={<T>Paused</T>}
              description={<T>Stops new background turns. A running turn finishes.</T>}
              checked={autonomy.paused}
              disabled={!canUpdate || !autonomy.enabled}
              onCheckedChange={(paused) => saveAutonomy({ paused })}
            />
            <SwitchRow
              label={<T>Quiet hours</T>}
              description={<T>Background turns do not start inside these hours.</T>}
              checked={quietHours !== null}
              disabled={!canUpdate || !autonomy.enabled}
              onCheckedChange={(on) =>
                saveAutonomy({
                  quietHours: on
                    ? {
                        start: quietHours?.start ?? DEFAULT_QUIET_HOURS_START,
                        end: quietHours?.end ?? DEFAULT_QUIET_HOURS_END,
                        timeZone: quietHours?.timeZone ?? quietHoursTimeZone,
                      }
                    : null,
                })
              }
            />
            {quietHours === null ? null : (
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-2">
                  <Input
                    type="time"
                    className="w-28"
                    value={draftStart ?? quietHours.start}
                    disabled={!canUpdate || !autonomy.enabled}
                    aria-label={gt`Quiet hours start`}
                    onChange={(event) => setDraftStart(event.currentTarget.value)}
                    onBlur={commitQuietHours}
                  />
                  <span className="text-muted-foreground text-sm">
                    <T>to</T>
                  </span>
                  <Input
                    type="time"
                    className="w-28"
                    value={draftEnd ?? quietHours.end}
                    disabled={!canUpdate || !autonomy.enabled}
                    aria-label={gt`Quiet hours end`}
                    onChange={(event) => setDraftEnd(event.currentTarget.value)}
                    onBlur={commitQuietHours}
                  />
                </div>
                <p className="text-muted-foreground text-xs">{quietHours.timeZone}</p>
              </div>
            )}
            <div className="flex items-center justify-between gap-4">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-foreground text-sm">
                  <T>Background turns per day</T>
                </span>
                <span className="text-muted-foreground text-xs">
                  <T>Between 1 and 48. One turn is one wake-up, not one message.</T>
                </span>
              </div>
              <NumberField
                size="sm"
                className="w-32 shrink-0"
                min={1}
                max={SUITE_BACKGROUND_DAILY_LIMIT_MAX}
                step={1}
                value={dailyLimit}
                disabled={!canUpdate || !autonomy.enabled}
                onValueChange={(value) => setDraftLimit(value)}
                onValueCommitted={(value) => {
                  setDraftLimit(null);
                  if (value === null) return;
                  const next = Math.min(
                    SUITE_BACKGROUND_DAILY_LIMIT_MAX,
                    Math.max(1, Math.round(value)),
                  );
                  if (next !== autonomy.dailyLimit) saveAutonomy({ dailyLimit: next });
                }}
              >
                <NumberFieldGroup>
                  <NumberFieldDecrement aria-label={gt`Decrease background turns per day`} />
                  <NumberFieldInput aria-label={gt`Background turns per day`} />
                  <NumberFieldIncrement aria-label={gt`Increase background turns per day`} />
                </NumberFieldGroup>
              </NumberField>
            </div>
            <div className="flex items-start justify-between gap-4">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-foreground text-sm">
                  <T>Background model</T>
                </span>
                <span className="text-muted-foreground text-xs">
                  <T>Turns the Suite starts on its own use this model.</T>
                </span>
              </div>
              {shownSelection === null ? (
                <span className="text-muted-foreground text-xs">
                  <T>No providers available</T>
                </span>
              ) : (
                <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
                  <ProviderModelPicker
                    environmentId={environmentId}
                    disabled={!canUpdate || !autonomy.enabled}
                    activeInstanceId={shownSelection.instanceId}
                    model={shownSelection.model}
                    lockedProvider={chatEntry?.driverKind ?? null}
                    instanceEntries={instanceEntries}
                    modelOptionsByInstance={catalog.modelOptionsByInstance}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    triggerAriaLabel={gt`Background model`}
                    {...(backgroundSelection === null
                      ? {
                          triggerLabel: gt({
                            context: "inherit the Suite chat's model",
                          })`The Suite chat's model`,
                        }
                      : {})}
                    onInstanceModelChange={(instanceId, model) =>
                      saveAutonomy({
                        backgroundModelSelection: pickModelSelection(
                          backgroundSelection,
                          instanceId,
                          model,
                        ),
                      })
                    }
                  />
                  {backgroundSelection === null ? null : (
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={!canUpdate || !autonomy.enabled}
                      onClick={() => saveAutonomy({ backgroundModelSelection: null })}
                    >
                      <T>Use the Suite chat's model</T>
                    </Button>
                  )}
                </div>
              )}
            </div>
          </Section>

          <Section title={<T>What this Suite may do</T>}>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <span className="text-muted-foreground text-xs">
                  <T>Allowed</T>
                </span>
                <ul className="flex flex-col gap-1 text-sm" data-suite-authority="allowed">
                  <li className="flex items-start gap-1.5">
                    <CheckIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-icon-muted" />
                    <span>
                      <T>Launch threads</T>
                    </span>
                  </li>
                  <li className="flex items-start gap-1.5">
                    <CheckIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-icon-muted" />
                    <span>
                      <T>Steer threads</T>
                    </span>
                  </li>
                  <li className="flex items-start gap-1.5">
                    <CheckIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-icon-muted" />
                    <span>
                      <T>Answer a member thread's question inside the goal</T>
                    </span>
                  </li>
                </ul>
              </div>
              <div className="flex flex-col gap-1">
                <span className="text-muted-foreground text-xs">
                  <T>Never in a background check</T>
                </span>
                <ul className="flex flex-col gap-1 text-sm" data-suite-authority="never">
                  <li className="flex items-start gap-1.5">
                    <XIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-icon-muted" />
                    <span>
                      <T>Approve a request</T>
                    </span>
                  </li>
                  <li className="flex items-start gap-1.5">
                    <XIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-icon-muted" />
                    <span>
                      <T>Merge</T>
                    </span>
                  </li>
                  <li className="flex items-start gap-1.5">
                    <XIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-icon-muted" />
                    <span>
                      <T>Push</T>
                    </span>
                  </li>
                </ul>
              </div>
            </div>
            <p className="text-muted-foreground text-xs">
              <T>
                The server enforces this for background checks. Memory cannot change it. When you
                ask in the Suite chat, the Suite can merge or push for you.
              </T>
            </p>
          </Section>

          <Section title={<T>What it tells you about</T>}>
            <SwitchRow
              label={<T>Notify me about approvals (also in quiet hours)</T>}
              checked={attention.notifyApprovals}
              disabled={!canUpdate}
              onCheckedChange={(notifyApprovals) => saveAttention({ notifyApprovals })}
            />
            <SwitchRow
              label={<T>Notify me about failures (outside quiet hours)</T>}
              checked={attention.notifyFailures}
              disabled={!canUpdate}
              onCheckedChange={(notifyFailures) => saveAttention({ notifyFailures })}
            />
            <p className="text-muted-foreground text-xs">
              <T>Everything else waits in Needs you.</T>
            </p>
          </Section>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
