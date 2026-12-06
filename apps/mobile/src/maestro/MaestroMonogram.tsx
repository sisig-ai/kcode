import type { ColorValue } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";

/**
 * Maestro monogram: the KCode K carrying a conductor's baton slash.
 *
 * Brand-exact colors on purpose — this is an identity mark, not theme surface,
 * so it must read the same in light, dark, and every custom theme. The badge
 * body is near-black and the baton is KCode lime (#A3E635); the K itself is
 * near-white so the slash stays legible at FAB size.
 *
 * maestro: keep in sync with the web mark when the shared asset lands
 * (spec's scripts/generate-maestro-icon.py + apps/web/src/assets/maestro-monogram.svg).
 */
export const MAESTRO_BADGE_COLOR = "#0A0A0A";
export const MAESTRO_MONOGRAM_COLOR = "#FAFAFA";
export const MAESTRO_BATON_COLOR = "#A3E635";

export function MaestroMonogram(props: {
  readonly size: number;
  readonly badge?: boolean;
  readonly kColor?: ColorValue;
  readonly batonColor?: ColorValue;
  readonly badgeColor?: ColorValue;
}) {
  const size = props.size;
  return (
    <Svg
      accessibilityLabel="Maestro"
      width={size}
      height={size}
      viewBox="0 0 44 44"
      // Round-tripped through the viewBox so the FAB and the sheet header can
      // share one geometry at different sizes.
      fill="none"
    >
      {props.badge === false ? null : (
        <Rect
          x={0}
          y={0}
          width={44}
          height={44}
          rx={14}
          fill={props.badgeColor ?? MAESTRO_BADGE_COLOR}
        />
      )}
      {/* K stem + the two arms, matching KCodeWordmark's geometry. */}
      <Rect x={12} y={10.5} width={5.4} height={23} fill={props.kColor ?? MAESTRO_MONOGRAM_COLOR} />
      <Path
        d="M17.4 19.6L29.5 10.5V17.4L17.4 26.5Z"
        fill={props.kColor ?? MAESTRO_MONOGRAM_COLOR}
      />
      <Path
        d="M17.4 24.4L29.5 33.5V26.6L17.4 17.5Z"
        fill={props.kColor ?? MAESTRO_MONOGRAM_COLOR}
      />
      {/* The baton: one diagonal stroke across the mark, angled like a baton. */}
      <Path
        d="M8.6 35.4L35.4 8.6"
        stroke={props.batonColor ?? MAESTRO_BATON_COLOR}
        strokeWidth={2.6}
        strokeLinecap="round"
      />
    </Svg>
  );
}
