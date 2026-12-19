import { useCallback, useEffect, useRef, useState } from "react";

interface TaskRenameInputProps {
  initialValue: string;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
  onConfirm: (newTitle: string) => void | Promise<void>;
  onCancel: () => void;
}

export function TaskRenameInput({
  initialValue,
  disabled = false,
  className,
  ariaLabel,
  onConfirm,
  onCancel,
}: TaskRenameInputProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const submittedRef = useRef(false);
  const [value, setValue] = useState(initialValue);

  useEffect(() => {
    submittedRef.current = false;
    if (inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, []);

  const handleSubmit = useCallback(() => {
    if (disabled || submittedRef.current) return;
    submittedRef.current = true;
    const trimmedValue = value.trim();
    if (trimmedValue && trimmedValue !== initialValue) {
      Promise.resolve(onConfirm(trimmedValue)).catch(() => {
        submittedRef.current = false;
      });
      return;
    }
    onCancel();
  }, [disabled, initialValue, onCancel, onConfirm, value]);

  const handleCancel = useCallback(() => {
    if (disabled || submittedRef.current) return;
    submittedRef.current = true;
    onCancel();
  }, [disabled, onCancel]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Enter") {
        event.preventDefault();
        handleSubmit();
      } else if (event.key === "Escape") {
        event.preventDefault();
        handleCancel();
      }
    },
    [handleCancel, handleSubmit],
  );

  return (
    <input
      ref={inputRef}
      type="text"
      value={value}
      disabled={disabled}
      maxLength={200}
      aria-label={ariaLabel}
      className={className}
      onChange={(event) => setValue(event.target.value)}
      onBlur={handleSubmit}
      onKeyDown={handleKeyDown}
      onClick={(event) => event.stopPropagation()}
      style={
        className
          ? undefined
          : {
              width: "100%",
              height: "20px",
              padding: 0,
              margin: 0,
              border: "none",
              outline: "none",
              background: "transparent",
              fontFamily: "inherit",
              fontSize: "var(--font-size-base)",
              fontWeight: 500,
              lineHeight: "20px",
              color: "var(--gray-12)",
              boxSizing: "border-box",
            }
      }
    />
  );
}
