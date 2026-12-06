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
      width={(props.height * 80) / 64}
      viewBox="24 32 80 64"
    >
      <ThemedPath
        d="M24 32H32V40H24ZM56 32H64V40H56ZM24 40H32V48H24ZM48 40H56V48H48ZM24 48H32V56H24ZM40 48H48V56H40ZM24 56H32V64H24ZM32 56H40V64H32ZM24 64H32V72H24ZM32 64H40V72H32ZM24 72H32V80H24ZM40 72H48V80H40ZM24 80H32V88H24ZM48 80H56V88H48ZM24 88H32V96H24ZM56 88H64V96H56ZM72 32H104V96H72Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
