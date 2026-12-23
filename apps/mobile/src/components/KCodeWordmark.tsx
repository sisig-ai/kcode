import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function KCodeWordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Svg
      accessibilityLabel="KCode"
      height={props.height}
      width={(props.height * 54) / 64}
      viewBox="0 0 54 64"
    >
      <ThemedPath
        d="M0 0H20V64H0ZM24 0H54A30 30 0 0 1 24 30ZM24 64H54A30 30 0 0 0 24 34Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
