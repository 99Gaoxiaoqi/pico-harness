import { Button as AstryxButton } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Selector, type SelectorOptionType } from "@astryxdesign/core/Selector";
import { Switch } from "@astryxdesign/core/Switch";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput, type TextInputProps } from "@astryxdesign/core/TextInput";
import {
  Children,
  isValidElement,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from "react";

/**
 * Design-system primitives: the only place that adapts Astryx controls to the
 * product's prop shape. Pages and product components render these, never the
 * raw `@astryxdesign/core` inputs, so token and size decisions stay in one file.
 */

type AstryxButtonProps = ComponentProps<typeof AstryxButton>;
type TextAreaProps = ComponentProps<typeof TextArea>;
type SelectorProps = {
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly title?: string | undefined;
  readonly "aria-invalid"?: ComponentProps<"input">["aria-invalid"];
  readonly "aria-describedby"?: string | undefined;
};
type SwitchProps = ComponentProps<typeof Switch>;
type CheckboxInputProps = ComponentProps<typeof CheckboxInput>;

/** Astryx props are exact-optional; drop absent native props instead of forwarding undefined. */
const withoutUndefined = <T,>(props: object): T =>
  Object.fromEntries(Object.entries(props).filter(([, value]) => value !== undefined)) as T;

export function IconButton({
  label,
  children,
  disabled,
  className = "icon-button",
  ...props
}: ComponentProps<"button"> & { readonly label: string }) {
  return (
    <AstryxButton
      {...withoutUndefined<AstryxButtonProps>(props)}
      type={props.type ?? "button"}
      label={label}
      className={className}
      variant="ghost"
      isIconOnly
      icon={children}
      isDisabled={disabled ?? false}
      tooltip={label}
    />
  );
}

export function Button({
  variant = "secondary",
  className = "",
  children,
  disabled,
  ...props
}: ComponentProps<"button"> & {
  readonly variant?: "primary" | "secondary" | "quiet" | "danger";
}) {
  return (
    <AstryxButton
      {...withoutUndefined<AstryxButtonProps>(props)}
      type={props.type ?? "button"}
      label={props["aria-label"] ?? nodeLabel(children) ?? props.title ?? "操作"}
      variant={variant === "quiet" ? "ghost" : variant === "danger" ? "destructive" : variant}
      isDisabled={disabled ?? false}
      size="lg"
      className={`button button--${variant} ${className}`.trim()}
    >
      {children}
    </AstryxButton>
  );
}

function nodeLabel(children: ReactNode): string | undefined {
  const text = Children.toArray(children)
    .map((child) => {
      if (typeof child === "string" || typeof child === "number") return String(child);
      return isValidElement<{ children?: ReactNode }>(child)
        ? (nodeLabel(child.props.children) ?? "")
        : "";
    })
    .join("")
    .trim();
  return text || undefined;
}

interface FieldBase {
  readonly label: string;
  readonly className?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly required?: boolean | undefined;
  readonly name?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly "aria-invalid"?: ComponentProps<"input">["aria-invalid"];
  readonly "aria-describedby"?: string | undefined;
}

export type TextFieldProps = Omit<ComponentProps<"input">, "value" | "size" | "children"> &
  FieldBase & {
    readonly value: string;
    readonly onValueChange?: ((value: string) => void) | undefined;
  };

export function TextField({
  label,
  disabled,
  required,
  readOnly,
  name,
  autoFocus,
  className = "",
  onChange,
  onValueChange,
  type = "text",
  ref,
  placeholder,
  width,
  ...props
}: TextFieldProps) {
  const status =
    props["aria-invalid"] === true || props["aria-invalid"] === "true"
      ? ({ type: "error" } as const)
      : undefined;
  return (
    <TextInput
      {...withoutUndefined<TextInputProps>(props)}
      {...(ref ? { ref } : {})}
      {...(placeholder === undefined ? {} : { placeholder })}
      {...(width === undefined ? {} : { width })}
      {...(status ? { status } : {})}
      label={label}
      isLabelHidden
      // TextInput forwards type to its native input; keep URL/search validation.
      type={type as NonNullable<TextInputProps["type"]>}
      size="lg"
      {...(name === undefined ? {} : { htmlName: name })}
      isDisabled={disabled ?? false}
      isRequired={required ?? false}
      isReadOnly={readOnly ?? false}
      hasAutoFocus={autoFocus ?? false}
      className={`pico-text-field ${className}`.trim()}
      onChange={(value, event) => {
        onChange?.(event);
        onValueChange?.(value);
      }}
    />
  );
}

export type TextAreaFieldProps = Omit<ComponentProps<"textarea">, "value" | "children"> &
  FieldBase & {
    readonly value: string;
    readonly onValueChange?: ((value: string) => void) | undefined;
  };

export function TextAreaField({
  label,
  disabled,
  required,
  readOnly,
  name,
  autoFocus,
  className = "",
  onChange,
  onValueChange,
  ref,
  placeholder,
  rows,
  onPaste,
  ...props
}: TextAreaFieldProps) {
  const status =
    props["aria-invalid"] === true || props["aria-invalid"] === "true"
      ? ({ type: "error" } as const)
      : undefined;
  return (
    <TextArea
      {...withoutUndefined<TextAreaProps>(props)}
      {...(ref ? { ref } : {})}
      {...(placeholder === undefined ? {} : { placeholder })}
      {...(rows === undefined ? {} : { rows })}
      {...(onPaste === undefined ? {} : { onPaste })}
      {...(status ? { status } : {})}
      label={label}
      isLabelHidden
      {...(name === undefined ? {} : { htmlName: name })}
      isDisabled={disabled ?? false}
      isRequired={required ?? false}
      isReadOnly={readOnly ?? false}
      hasAutoFocus={autoFocus ?? false}
      className={`pico-textarea-field ${className}`.trim()}
      onChange={(value, event) => {
        onChange?.(event);
        onValueChange?.(value);
      }}
    />
  );
}

export interface SelectFieldProps extends FieldBase {
  readonly value: string;
  readonly options: readonly SelectorOptionType[];
  readonly onValueChange: (value: string) => void;
  readonly title?: string | undefined;
  readonly placeholder?: string | undefined;
}

export function SelectField({
  label,
  disabled,
  required,
  name,
  className = "",
  options,
  onValueChange,
  placeholder,
  value,
  ...props
}: SelectFieldProps) {
  const status =
    props["aria-invalid"] === true || props["aria-invalid"] === "true"
      ? ({ type: "error" } as const)
      : undefined;
  return (
    <Selector
      {...withoutUndefined<SelectorProps>(props)}
      {...(placeholder === undefined ? {} : { placeholder })}
      {...(status ? { status } : {})}
      value={value}
      label={label}
      isLabelHidden
      size="lg"
      {...(name === undefined ? {} : { htmlName: name })}
      isDisabled={disabled ?? false}
      isRequired={required ?? false}
      options={[...options]}
      onChange={onValueChange}
      className={`pico-select-field ${className}`.trim()}
    />
  );
}

interface BooleanFieldProps extends FieldBase {
  readonly labelHidden?: boolean;
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
}

export function SwitchField({
  label,
  labelHidden = true,
  checked,
  disabled,
  required,
  name,
  onCheckedChange,
  className = "",
  ...props
}: BooleanFieldProps) {
  const status =
    props["aria-invalid"] === true || props["aria-invalid"] === "true"
      ? ({ type: "error" } as const)
      : undefined;
  return (
    <Switch
      {...withoutUndefined<SwitchProps>(props)}
      {...(status ? { status } : {})}
      label={label}
      isLabelHidden={labelHidden}
      value={checked}
      {...(name === undefined ? {} : { htmlName: name })}
      isDisabled={disabled ?? false}
      isRequired={required ?? false}
      onChange={onCheckedChange}
      className={`pico-switch-field ${className}`.trim()}
    />
  );
}

export function CheckboxField({
  label,
  labelHidden = true,
  checked,
  disabled,
  required,
  name,
  onCheckedChange,
  className = "",
  ...props
}: BooleanFieldProps) {
  const status =
    props["aria-invalid"] === true || props["aria-invalid"] === "true"
      ? ({ type: "error" } as const)
      : undefined;
  return (
    <CheckboxInput
      {...withoutUndefined<CheckboxInputProps>(props)}
      {...(status ? { status } : {})}
      label={label}
      isLabelHidden={labelHidden}
      value={checked}
      {...(name === undefined ? {} : { htmlName: name })}
      isDisabled={disabled ?? false}
      isRequired={required ?? false}
      onChange={onCheckedChange}
      className={`pico-checkbox-field ${className}`.trim()}
    />
  );
}
