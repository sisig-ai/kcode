import { useGT } from "gt-react-native";
import { View } from "react-native";

import { KCodeWordmark } from "../components/KCodeWordmark";

export const MAESTRO_BADGE_COLOR = "#0A0A0A";
export const MAESTRO_MONOGRAM_COLOR = "#FAFAFA";
export const MAESTRO_BATON_COLOR = "#A3E635";

/** Maestro's mark: the KCode logo on a near-black badge, the same in both themes. */
export function MaestroMonogram(props: { readonly size: number }) {
  const gt = useGT();
  const size = props.size;
  return (
    <View
      accessible
      accessibilityLabel={gt`Maestro`}
      style={{
        width: size,
        height: size,
        borderRadius: (size * 14) / 44,
        backgroundColor: MAESTRO_BADGE_COLOR,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <KCodeWordmark height={size / 2} color={MAESTRO_MONOGRAM_COLOR} />
    </View>
  );
}
