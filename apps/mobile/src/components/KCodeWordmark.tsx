import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

/**
 * The KCode brand mark, matching the desktop sidebar's KCodeWordmark SVG
 * (apps/web Sidebar.tsx). Width derives from the viewBox aspect ratio.
 */
export function KCodeWordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 43 / 58;
  return (
    <Svg
      accessibilityLabel="KCode"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="42.5 35 43 58"
    >
      <ThemedPath
        d="M42.5 35H58.5V93H42.5Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
      <ThemedPath
        d="M58.5 50L85.5 35V50L58.5 65Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
      <ThemedPath
        d="M58.5 63L85.5 78V93L58.5 78Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
