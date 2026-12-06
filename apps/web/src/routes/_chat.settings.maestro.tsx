import { createFileRoute } from "@tanstack/react-router";
import { MaestroSettingsPanel } from "../components/settings/MaestroSettingsPanel";

export const Route = createFileRoute("/_chat/settings/maestro")({
  component: MaestroSettingsPanel,
});
