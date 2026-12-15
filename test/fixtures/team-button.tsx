// Stands in for components/ui/button in the Your move render: the same
// <button>, and it keeps each click handler by the button's text so a test
// can press it without a DOM.
import { isValidElement, type ButtonHTMLAttributes, type ReactNode } from "react";

export const pressable = new Map<string, (() => void)[]>();
const text = (node: ReactNode): string =>
  Array.isArray(node)
    ? node.map(text).join("")
    : typeof node === "string" || typeof node === "number"
      ? String(node)
      : isValidElement<{ children?: ReactNode }>(node)
        ? text(node.props.children)
        : "";
export function Button({
  children,
  onClick,
  variant: _variant,
  size: _size,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: string;
  size?: string;
}) {
  const label = text(children);
  if (onClick && !props.disabled)
    pressable.set(label, [
      ...(pressable.get(label) ?? []),
      () => onClick({} as never),
    ]);
  return (
    <button {...props} onClick={onClick}>
      {children}
    </button>
  );
}
