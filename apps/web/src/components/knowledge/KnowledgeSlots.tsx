import type { LucideIcon } from "lucide-react";
import type { ComponentProps } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatFullTimestamp, parseTimestampDate } from "~/timestampFormat";
import { RelativeTime } from "../RelativeTime";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { InlineProse } from "./InlineProse";

function Heading({
  className,
  children,
  count,
  ...props
}: ComponentProps<"h3"> & { readonly count?: number }) {
  return (
    <h3
      className={cn(
        "flex items-center justify-between gap-2 px-3 pt-4 pb-1.5 font-medium text-muted-foreground text-xs",
        className,
      )}
      {...props}
    >
      <span className="min-w-0 truncate">{children}</span>
      {count === undefined ? null : <span className="shrink-0 tabular-nums">{count}</span>}
    </h3>
  );
}

function Row({ className, ...props }: ComponentProps<"button">) {
  return (
    <button
      type="button"
      className={cn(
        "flex w-full min-w-0 cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:bg-accent aria-[current=true]:bg-accent",
        className,
      )}
      {...props}
    />
  );
}

function RowTitle({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      className={cn("min-w-0 truncate font-medium text-foreground text-xs", className)}
      {...props}
    />
  );
}

function Card({ className, ...props }: ComponentProps<"li">) {
  return (
    <li
      className={cn("group/knowledge-card flex min-w-0 flex-col gap-1.5 px-3 py-3", className)}
      {...props}
    />
  );
}

function CardHeader({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("flex min-h-5 min-w-0 items-center gap-1.5", className)} {...props} />;
}

function CardActions({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "-my-1 ms-auto flex shrink-0 items-center opacity-0 transition-opacity group-hover/knowledge-card:opacity-100 group-focus-within/knowledge-card:opacity-100 pointer-coarse:opacity-100",
        className,
      )}
      {...props}
    />
  );
}

function Prose({
  text,
  className,
  ...props
}: Omit<ComponentProps<"p">, "children"> & { readonly text: string }) {
  return (
    <p
      className={cn(
        // oxlint-disable-next-line shadcn/no-arbitrary-values -- the shared prose scale is 13px with 1.55 leading, as specified for the slot
        "whitespace-pre-wrap wrap-anywhere text-[0.8125rem] text-foreground leading-[1.55]",
        className,
      )}
      {...props}
    >
      <InlineProse text={text} />
    </p>
  );
}

function Key({ value, className }: { readonly value: string; readonly className?: string }) {
  return (
    <SharedTooltipTrigger
      render={
        <span
          className={cn("min-w-0 truncate font-mono text-2xs text-muted-foreground", className)}
        />
      }
      label={value}
    >
      {value}
    </SharedTooltipTrigger>
  );
}

function Meta({
  className,
  separated = true,
  ...props
}: ComponentProps<"div"> & { readonly separated?: boolean }) {
  return (
    <div
      className={cn(
        "flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground tabular-nums",
        separated ? "[&>*+*]:before:me-1.5 [&>*+*]:before:content-['·']" : "flex-wrap",
        className,
      )}
      {...props}
    />
  );
}

function Time({
  timestamp,
  className,
}: {
  readonly timestamp: string;
  readonly className?: string;
}) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  if (parseTimestampDate(timestamp) === null) return null;
  /* oxlint-disable kcode/no-native-title-tooltip -- the Time slot exposes the full timestamp through the native title attribute */
  return (
    <time
      dateTime={timestamp}
      title={formatFullTimestamp(timestamp, timestampFormat)}
      className={cn("shrink-0 whitespace-nowrap tabular-nums", className)}
    >
      <RelativeTime timestamp={timestamp} />
    </time>
  );
  /* oxlint-enable kcode/no-native-title-tooltip */
}

function Note({
  icon: Icon,
  children,
  className,
  ...props
}: ComponentProps<"div"> & { readonly icon?: LucideIcon }) {
  return (
    <div
      className={cn(
        "flex flex-col items-center gap-2 px-6 py-8 text-center text-muted-foreground text-xs",
        className,
      )}
      {...props}
    >
      {Icon ? <Icon aria-hidden className="size-5 opacity-60" /> : null}
      <p className="max-w-64 text-pretty">{children}</p>
    </div>
  );
}

export const Knowledge = {
  Heading,
  Row,
  RowTitle,
  Card,
  CardHeader,
  CardActions,
  Prose,
  Key,
  Meta,
  Time,
  Note,
};
