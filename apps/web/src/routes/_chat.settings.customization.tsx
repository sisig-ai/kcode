import { createFileRoute } from "@tanstack/react-router";

import { CustomizationSettings } from "../components/settings/CustomizationSettings";

export const Route = createFileRoute("/_chat/settings/customization")({
  component: CustomizationSettings,
});
