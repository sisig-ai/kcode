import type { SVGProps } from "react";

export function KCodeWordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 54 64" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M0 0H20V64H0ZM24 0H54A30 30 0 0 1 24 30ZM24 64H54A30 30 0 0 0 24 34Z"
        fill="currentColor"
      />
    </svg>
  );
}
