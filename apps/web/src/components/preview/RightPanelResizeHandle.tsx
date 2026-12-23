import type { ComponentProps, KeyboardEvent } from "react";
import type { ResizableWidthHandlers } from "~/hooks/useResizableWidth";
import { cn } from "~/lib/utils";

const KEYBOARD_RESIZE_STEP = 16;

interface ResizeKeyboardOptions {
  readonly width: number;
  readonly minWidth: number;
  readonly maxWidth: number;
  readonly onWidthChange: (width: number) => void;
  readonly onReset?: () => void;
}

interface Props extends Pick<
  ComponentProps<"div">,
  "tabIndex" | "onKeyDown" | "onDoubleClick" | "aria-valuenow" | "aria-valuemin" | "aria-valuemax"
> {
  handlers: ResizableWidthHandlers;
  className?: string;
  label?: string;
  grip?: boolean;
  resize?: ResizeKeyboardOptions;
}

function keyboardProps(resize: ResizeKeyboardOptions | undefined) {
  if (resize === undefined) return {};
  return {
    tabIndex: 0,
    "aria-valuenow": resize.width,
    "aria-valuemin": resize.minWidth,
    "aria-valuemax": resize.maxWidth,
    onDoubleClick: resize.onReset,
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      let nextWidth: number;
      switch (event.key) {
        case "ArrowLeft":
          nextWidth = resize.width + KEYBOARD_RESIZE_STEP;
          break;
        case "ArrowRight":
          nextWidth = resize.width - KEYBOARD_RESIZE_STEP;
          break;
        case "Home":
          nextWidth = resize.minWidth;
          break;
        case "End":
          nextWidth = resize.maxWidth;
          break;
        default:
          return;
      }
      event.preventDefault();
      event.stopPropagation();
      resize.onWidthChange(nextWidth);
    },
  };
}

export function RightPanelResizeHandle({
  handlers,
  className,
  label,
  grip = false,
  resize,
  ...separatorProps
}: Props) {
  const keyboard = keyboardProps(resize);
  return (
    <div
      role="separator"
      aria-label={label}
      aria-orientation="vertical"
      {...keyboard}
      {...separatorProps}
      className={cn(
        "group absolute inset-y-0 left-0 z-40 cursor-col-resize touch-none select-none",
        grip ? "w-2 any-pointer-coarse:w-3" : "w-1 any-pointer-coarse:w-2",
        className,
      )}
      {...handlers}
    >
      {grip ? (
        <span
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-0 h-8 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-muted-foreground/50 transition-colors duration-150 group-hover:bg-muted-foreground group-focus-visible:bg-primary group-active:bg-primary"
        />
      ) : (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-y-0 left-0 w-px -translate-x-1/2 bg-transparent transition-colors duration-150 group-hover:bg-border group-focus-visible:bg-primary/60 group-active:bg-primary/60"
        />
      )}
    </div>
  );
}
