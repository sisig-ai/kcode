import { createFileRoute } from "@tanstack/react-router";
import { WikiSettingsPanel } from "../components/settings/WikiSettingsPanel";

export const Route = createFileRoute("/_chat/settings/wiki")({
  component: WikiSettingsPanel,
});
