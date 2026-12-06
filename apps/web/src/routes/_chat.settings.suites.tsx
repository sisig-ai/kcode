import { createFileRoute } from "@tanstack/react-router";
import { SuitesSettingsPanel } from "../components/settings/SuitesSettingsPanel";

export const Route = createFileRoute("/_chat/settings/suites")({
  component: SuitesSettingsPanel,
});
